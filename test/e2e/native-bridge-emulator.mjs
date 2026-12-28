import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { nodeIdFromNative, nodeIdToNative } from '../../packages/electron-app/dist/node-id.js';
import { FrameDecoder, encodeFrame } from '../../packages/protocol/dist/index.js';

const require = createRequire(new URL('../../packages/electron-app/package.json', import.meta.url));
export const { createNode } = await import(
  pathToFileURL(require.resolve('@momics/iroh-http-node')).href
);

const NATIVE_ALPN = 'iroh-http/2-duplex';

/**
 * The React Native bridge API over a real Iroh node, so the mobile adapter can be
 * tested without a phone. It copies the properties of the bridge that matter on
 * the wire: dials happen when a stream opens, the dialer opens every stream, each
 * message gets one length prefix, one QUIC session per peer is reused, and node
 * ids are z-base-32.
 */
export function createBridgeEmulator() {
  let node = null;
  let sessions = new Map();
  const forwarders = new Set();
  const dialed = [];

  const requireNativeAlpn = (alpn) => {
    // The desktop module refuses every other QUIC ALPN during the handshake.
    if (alpn !== NATIVE_ALPN) throw new Error("peer doesn't support any known protocol");
  };
  const quicSession = async (target) => {
    const cached = sessions.get(target.nodeId);
    if (cached && !cached.ended) return cached.session;
    const session = await node.dial(nodeIdToNative(target.nodeId), {
      directAddrs: target.directAddresses,
      relayUrl: target.relayUrl ?? undefined,
    });
    const entry = { session, ended: false };
    const end = () => (entry.ended = true);
    session.closed.then(end, end);
    sessions.set(target.nodeId, entry);
    dialed.push(target.nodeId);
    return session;
  };

  const framedStream = async (target) => {
    const stream = await (await quicSession(target)).createBidirectionalStream();
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const decoder = new FrameDecoder();
    const handlers = { message: new Set(), close: new Set() };
    const inbox = [];
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      for (const handler of handlers.close) handler();
    };
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const frame of decoder.push(value)) {
            if (handlers.message.size === 0) inbox.push(frame);
            for (const handler of handlers.message) handler(frame);
          }
        }
      } catch {
        // Reported as a close, like the native bridge does.
      }
      finish();
    })();
    return {
      send: async (data) => {
        if (closed) throw new Error('Iroh stream is closed');
        await writer.write(encodeFrame(data));
      },
      onMessage: (handler) => {
        handlers.message.add(handler);
        for (const frame of inbox.splice(0)) handler(frame);
        return () => handlers.message.delete(handler);
      },
      onClose: (handler) => {
        if (closed) queueMicrotask(handler);
        handlers.close.add(handler);
        return () => handlers.close.delete(handler);
      },
      onError: () => () => undefined,
      isClosed: () => closed,
      close: async () => {
        finish();
        await writer.close().catch(() => undefined);
        await reader.cancel().catch(() => undefined);
      },
    };
  };

  const openTargetSession = async ({ target, alpn }) => {
    const streams = new Set();
    return {
      openStream: async () => {
        requireNativeAlpn(alpn);
        const stream = await framedStream(target);
        streams.add(stream);
        return stream;
      },
      isClosed: () => false,
      close: async () => {
        await Promise.all([...streams].map((stream) => stream.close()));
      },
    };
  };

  const startTcpForwarder = async ({ target, alpn, listenPort = 0, preamble }) => {
    requireNativeAlpn(alpn);
    const sockets = new Set();
    const server = createServer(async (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
      try {
        const stream = await (await quicSession(target)).createBidirectionalStream();
        const writer = stream.writable.getWriter();
        await writer.write(preamble);
        writer.releaseLock();
        await Promise.all([
          pipeline(socket, Writable.fromWeb(stream.writable)),
          pipeline(Readable.fromWeb(stream.readable), socket),
        ]);
      } catch {
        socket.destroy();
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, '127.0.0.1', resolve);
    });
    let stopped = false;
    const forwarder = {
      id: `forwarder-${server.address().port}`,
      port: server.address().port,
      stats: () => ({}),
      isStopped: () => stopped,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
      },
    };
    forwarders.add(forwarder);
    return forwarder;
  };

  return {
    dialed,
    bridgeVersion: () => 'emulated',
    nodeId: () => (node ? nodeIdFromNative(node.publicKey) : ''),
    isRunning: () => node !== null,
    start: async () => {
      node ??= await createNode({ relay: { mode: 'disabled' } });
    },
    stop: async () => {
      await Promise.all([...forwarders].map((forwarder) => forwarder.stop()));
      forwarders.clear();
      const stopping = node;
      node = null;
      sessions = new Map();
      await stopping?.close({ force: true });
    },
    openTargetSession,
    startTcpForwarder,
  };
}
