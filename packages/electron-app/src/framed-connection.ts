import type { IrohNode as NativeIrohNode } from '@momics/iroh-http-node';
import { nodeIdFromNative } from './node-id.js';
import {
  encodeFrame,
  FrameDecoder,
  NATIVE_TCP_STREAM_PREAMBLE,
  negotiateStreamHello,
} from '@sovereign-apps/protocol';

export type IrohExtraStream = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
};

export interface IrohDuplexConnection {
  readonly peerId: string;
  send(data: Uint8Array): Promise<void>;
  onMessage(handler: (data: Uint8Array) => void): () => void;
  /**
   * Receive the TCP-forwarded streams of this peer. Register it only after the
   * peer is authorized; streams that arrive earlier wait for a short time.
   */
  onExtraStream(handler: (stream: IrohExtraStream) => void | Promise<void>): () => void;
  onClose(handler: (error?: Error) => void): () => void;
  close(): Promise<void>;
}

export type NativeSession = Awaited<ReturnType<NativeIrohNode['dial']>>;

export type FramedConnectionOptions = {
  alpn: string;
  maxFrameBytes: number;
  /** How long a peer may take to open its control stream. */
  controlTimeoutMs?: number;
  /** How long a forwarded stream may wait for authorization. */
  pendingStreamMs?: number;
};

const CONTROL_TIMEOUT_MS = 10_000;
const PENDING_STREAM_MS = 10_000;
const MAX_PENDING_STREAMS = 16;
const MAX_EARLY_FRAMES = 16;

/** The peer left without opening a control stream, as a reachability probe does. */
export class PeerLeftError extends Error {}

/**
 * Responder side of one QUIC session. The dialer opens every stream: exactly one
 * framed control stream, plus any number of TCP-forwarded streams.
 *
 * Streams are told apart by their first bytes, not by arrival order, because
 * after a reconnect a forwarded stream can arrive before the control stream. The
 * preamble can never be a valid frame: read as a length it exceeds the limit.
 */
export class FramedIrohConnection implements IrohDuplexConnection {
  readonly peerId: string;
  private readonly handlers = new Set<(data: Uint8Array) => void>();
  private readonly extraStreamHandlers = new Set<
    (stream: IrohExtraStream) => void | Promise<void>
  >();
  private readonly closeHandlers = new Set<(error?: Error) => void>();
  private readonly pendingStreams = new Map<IrohExtraStream, ReturnType<typeof setTimeout>>();
  private readonly early: Uint8Array[] = [];
  private readonly decoder: FrameDecoder;
  private incoming?: ReadableStreamDefaultReader<IrohExtraStream>;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  private writer?: WritableStreamDefaultWriter<Uint8Array>;
  private control?: {
    resolve: (stream: IrohExtraStream) => void;
    reject: (error: Error) => void;
  };
  private writeChain = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly session: NativeSession,
    private readonly options: FramedConnectionOptions,
  ) {
    this.peerId = nodeIdFromNative(session.remoteId);
    this.decoder = new FrameDecoder({ maxFrameBytes: options.maxFrameBytes });
  }

  static async open(
    session: NativeSession,
    options: FramedConnectionOptions,
  ): Promise<FramedIrohConnection> {
    const connection = new FramedIrohConnection(session, options);
    try {
      await connection.negotiate();
      return connection;
    } catch (error) {
      connection.markClosed(asError(error));
      session.close({ closeCode: 400, reason: 'control stream not negotiated' });
      throw error;
    }
  }

  private async negotiate(): Promise<void> {
    const timeoutMs = this.options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const control = new Promise<IrohExtraStream>((resolve, reject) => {
      this.control = { resolve, reject };
      timer = setTimeout(
        () => reject(new Error('Peer did not open a control stream in time')),
        timeoutMs,
      );
    });
    // A session can fail while `ready` is still pending.
    control.catch(() => undefined);
    void this.session.closed.then(
      () => this.markClosed(),
      (error) => this.markClosed(asError(error)),
    );
    try {
      await Promise.race([this.session.ready, control]);
      this.incoming = (
        this.session.incomingBidirectionalStreams as ReadableStream<IrohExtraStream>
      ).getReader();
      void this.acceptStreams(this.incoming);
      const stream = await control;
      const reader = stream.readable.getReader();
      const writer = stream.writable.getWriter();
      this.reader = reader;
      this.writer = writer;
      await negotiateStreamHello(
        {
          read: async () => {
            const result = await reader.read();
            return result.done ? null : result.value;
          },
          write: (data) => writer.write(data),
        },
        { alpn: this.options.alpn },
      );
      if (this.closed) throw new PeerLeftError('Peer closed during negotiation');
      void this.readLoop(reader);
    } finally {
      clearTimeout(timer);
    }
  }

  send(data: Uint8Array): Promise<void> {
    if (this.closed || !this.writer) return Promise.reject(new Error('Iroh connection is closed'));
    const writer = this.writer;
    const frame = encodeFrame(data, this.options.maxFrameBytes);
    const write = this.writeChain.then(() => writer.write(frame));
    this.writeChain = write.catch(() => undefined);
    return write;
  }

  onMessage(handler: (data: Uint8Array) => void): () => void {
    this.handlers.add(handler);
    for (const frame of this.early.splice(0)) handler(frame);
    return () => this.handlers.delete(handler);
  }

  onExtraStream(handler: (stream: IrohExtraStream) => void | Promise<void>): () => void {
    this.extraStreamHandlers.add(handler);
    for (const [stream, timer] of this.pendingStreams) {
      clearTimeout(timer);
      this.deliverStream(handler, stream);
    }
    this.pendingStreams.clear();
    return () => this.extraStreamHandlers.delete(handler);
  }

  onClose(handler: (error?: Error) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => handler());
      return () => undefined;
    }
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.markClosed();
    await this.writeChain;
    await this.writer?.close().catch(() => undefined);
    this.release();
  }

  /** Close the QUIC session too, so the peer dials again instead of reusing it. */
  private release(): void {
    void this.reader?.cancel().catch(() => undefined);
    void this.incoming?.cancel().catch(() => undefined);
    this.session.close({ closeCode: 0, reason: 'closed' });
  }

  private async readLoop(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    let failure: Error | undefined;
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const frame of this.decoder.push(value)) {
          if (this.handlers.size === 0 && this.early.push(frame) > MAX_EARLY_FRAMES)
            throw new Error('Peer sent too many frames before they could be handled');
          for (const handler of this.handlers) handler(frame);
        }
      }
      if (!this.closed) this.decoder.finish();
    } catch (error) {
      failure = asError(error);
    }
    if (this.closed) return;
    this.markClosed(failure);
    this.release();
  }

  private async acceptStreams(
    incoming: ReadableStreamDefaultReader<IrohExtraStream>,
  ): Promise<void> {
    try {
      while (!this.closed) {
        const { value, done } = await incoming.read();
        if (done) break;
        void this.routeStream(value);
      }
    } catch (error) {
      this.markClosed(asError(error));
    }
  }

  private async routeStream(stream: IrohExtraStream): Promise<void> {
    let classified: { forwarded: boolean; stream: IrohExtraStream };
    try {
      classified = await classifyStream(
        stream,
        this.options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS,
      );
    } catch {
      discardStream(stream);
      return;
    }
    if (this.closed) return discardStream(classified.stream);
    if (classified.forwarded) {
      const [handler] = this.extraStreamHandlers;
      if (handler) this.deliverStream(handler, classified.stream);
      else this.holdStream(classified.stream);
      return;
    }
    if (!this.control) return discardStream(classified.stream);
    const { resolve } = this.control;
    this.control = undefined;
    resolve(classified.stream);
  }

  private holdStream(stream: IrohExtraStream): void {
    if (this.pendingStreams.size >= MAX_PENDING_STREAMS) return discardStream(stream);
    this.pendingStreams.set(
      stream,
      setTimeout(() => {
        this.pendingStreams.delete(stream);
        discardStream(stream);
      }, this.options.pendingStreamMs ?? PENDING_STREAM_MS),
    );
  }

  private deliverStream(
    handler: (stream: IrohExtraStream) => void | Promise<void>,
    stream: IrohExtraStream,
  ): void {
    void (async () => handler(stream))().catch(() => discardStream(stream));
  }

  private markClosed(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.control?.reject(error ?? new PeerLeftError('Peer closed before its control stream'));
    this.control = undefined;
    for (const [stream, timer] of this.pendingStreams) {
      clearTimeout(timer);
      discardStream(stream);
    }
    this.pendingStreams.clear();
    for (const handler of this.closeHandlers) handler(error);
    this.handlers.clear();
    this.extraStreamHandlers.clear();
    this.closeHandlers.clear();
  }
}

/** Read just enough to recognize the forwarder preamble, then give the bytes back. */
async function classifyStream(
  stream: IrohExtraStream,
  timeoutMs: number,
): Promise<{ forwarded: boolean; stream: IrohExtraStream }> {
  const preamble = NATIVE_TCP_STREAM_PREAMBLE;
  const reader = stream.readable.getReader();
  let head: Uint8Array = new Uint8Array();
  const matches = () =>
    head.subarray(0, preamble.byteLength).every((byte, index) => byte === preamble[index]);
  const timer = setTimeout(
    () => void reader.cancel(new Error('Stream sent nothing')).catch(() => undefined),
    timeoutMs,
  );
  try {
    while (head.byteLength < preamble.byteLength && matches()) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Stream ended before it could be identified');
      const next = new Uint8Array(head.byteLength + value.byteLength);
      next.set(head);
      next.set(value, head.byteLength);
      head = next;
    }
  } catch (error) {
    reader.releaseLock();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  const readable = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(head),
    pull: async (controller) => {
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { forwarded: matches(), stream: { readable, writable: stream.writable } };
}

function discardStream(stream: IrohExtraStream): void {
  // A handler may already hold the locks; it owns the cleanup then.
  void stream.writable.abort().catch(() => undefined);
  void stream.readable.cancel().catch(() => undefined);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
