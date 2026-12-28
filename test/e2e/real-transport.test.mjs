import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildBootstrap } from '../../packages/electron-app/dist/iroh-addresses.js';
import { ElectronIrohNode } from '../../packages/electron-app/dist/iroh-node.js';
import { nodeIdToNative } from '../../packages/electron-app/dist/node-id.js';
import { servePairingSession } from '../../packages/electron-app/dist/pairing-session.js';
import { DesktopPairingAuthority } from '../../packages/electron-app/dist/secure-pairing.js';
import { DEFAULT_ALPN } from '../../packages/protocol/dist/index.js';
import { SovereignPeerClient } from '../../packages/react-native-app/dist/peer-client.js';
import { ReactNativeIrohEndpoint } from '../../packages/react-native-app/dist/transport-adapter.js';
import { createBridgeEmulator, createNode } from './native-bridge-emulator.mjs';

/**
 * Real QUIC on this machine, without relays. The desktop code and the mobile
 * adapter are the shipped ones; only the phone's native bridge is emulated.
 */
const LOCAL = { relayMode: 'disabled', addresses: { includeVirtualAddresses: true } };
const newKey = () => crypto.getRandomValues(new Uint8Array(32));

async function until(check, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function startDesktop(t, { key = newKey(), authority = new DesktopPairingAuthority() } = {}) {
  const service = createServer((_request, response) => response.end('{"status":"ok"}'));
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  const node = await ElectronIrohNode.create({ key, ...LOCAL, controlTimeoutMs: 1_500 });
  await node.waitForCandidates();
  const connections = [];
  void node.serveSessions((connection) => {
    connections.push(connection);
    servePairingSession(connection, { authority, servicePort: service.address().port });
  });
  const close = async () => {
    await node.close();
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
  };
  t.after(close);
  const bootstrap = buildBootstrap(node.nodeId, node.candidates);
  assert.ok(bootstrap, 'this machine has no usable local address');
  return {
    node,
    key,
    authority,
    connections,
    close,
    candidate: { id: node.nodeId, kind: 'iroh', address: bootstrap },
    invite: () =>
      authority.createQr({
        hubId: 'test',
        nodeId: node.nodeId,
        desktopPublicKey: node.nodeId,
        alpn: DEFAULT_ALPN,
        bootstrap,
      }).envelope.sessionRef,
  };
}

async function startPhone(t, options = {}) {
  const bridge = createBridgeEmulator();
  const endpoint = new ReactNativeIrohEndpoint({ bridge });
  await endpoint.start({ signal: new AbortController().signal });
  const states = [];
  const client = new SovereignPeerClient({
    endpoint,
    retryBaseDelayMs: 25,
    onState: (state) => states.push(state),
    ...options,
  });
  t.after(async () => {
    await client.stop();
    await endpoint.stop();
  });
  return { bridge, client, states };
}

const probe = async (port) => {
  const response = await fetch(`http://127.0.0.1:${port}/health`, {
    signal: AbortSignal.timeout(3_000),
  });
  return (await response.json()).status === 'ok';
};

test('phone pairs, reaches the desktop service and recovers a lost connection', async (t) => {
  const desktop = await startDesktop(t);
  const phone = await startPhone(t);
  const sessionRef = desktop.invite();
  const grant = await phone.client.connect(desktop.candidate, { sessionRef });
  assert.equal(grant.nodeId, phone.bridge.nodeId());
  assert.equal(phone.client.state, 'connected');

  const port = await phone.client.ensureForwarder({ probe });
  assert.equal(await phone.client.ensureForwarder({ probe }), port);
  assert.equal(phone.bridge.dialed.length, 1, 'both streams share one QUIC session');

  await desktop.connections[0].close();
  await until(() => phone.states.includes('reconnecting'), 'the phone notices');
  await until(() => phone.client.state === 'connected', 'the phone reconnects');
  assert.equal(await phone.client.ensureForwarder({ probe }), port, 'the port is stable');
});

test('invitations are single use and unknown devices reach nothing', async (t) => {
  const desktop = await startDesktop(t);
  const first = await startPhone(t);
  const second = await startPhone(t);
  const sessionRef = desktop.invite();
  await first.client.connect(desktop.candidate, { sessionRef });
  await assert.rejects(
    second.client.connect(desktop.candidate, { sessionRef }),
    /already consumed/,
  );
  assert.equal(second.client.state, 'rejected');
  await assert.rejects(second.client.connect(desktop.candidate), /no active grant/);
  await assert.rejects(second.client.ensureForwarder({ probe }), /did not answer/);
});

test('phone survives a desktop endpoint replacement, and stops when its grant is gone', async (t) => {
  const desktop = await startDesktop(t);
  const phone = await startPhone(t);
  await phone.client.connect(desktop.candidate, { sessionRef: desktop.invite() });
  await desktop.close();
  await until(() => phone.client.state === 'reconnecting', 'the phone notices');

  // Same identity, new endpoint. The new UDP port is what a new invitation or
  // discovery would tell the phone.
  const replacement = await startDesktop(t, desktop);
  await phone.client.connect(replacement.candidate);
  assert.equal(phone.client.state, 'connected');

  for (const grant of desktop.authority.grants.list()) desktop.authority.grants.revoke(grant.id);
  await replacement.connections[0].close();
  await until(() => phone.client.state === 'rejected', 'the desktop refuses the phone');
});

test('silent and incompatible callers do not block the next phone', async (t) => {
  const desktop = await startDesktop(t);
  const stranger = await createNode({ relay: { mode: 'disabled' } });
  t.after(() => stranger.close({ force: true }));
  const { addrs } = JSON.parse(desktop.candidate.address);
  const dial = () => stranger.dial(nodeIdToNative(desktop.node.nodeId), { directAddrs: addrs });
  await dial();
  const talking = await dial();
  const stream = await talking.createBidirectionalStream();
  await stream.writable.getWriter().write(new TextEncoder().encode('GET / HTTP/1.1\r\n\r\n'));

  const phone = await startPhone(t);
  await phone.client.connect(desktop.candidate, { sessionRef: desktop.invite() });
  assert.equal(phone.client.state, 'connected');
  assert.equal(desktop.connections.length, 1);
});

test('two desktop nodes can use the same control stream', async (t) => {
  const responder = await ElectronIrohNode.create({ key: newKey(), ...LOCAL });
  const dialer = await ElectronIrohNode.create({ key: newKey(), ...LOCAL });
  t.after(() => Promise.all([responder.close(), dialer.close()]));
  await responder.waitForCandidates();
  const accepted = new Promise((resolve) => void responder.serveSessions(resolve));
  const { addrs } = JSON.parse(responder.candidates[0].address);
  const session = await dialer.dial(responder.nodeId, { directAddrs: addrs });
  await session.createBidirectionalStream();
  assert.equal((await accepted).peerId, dialer.nodeId);
  session.close();
});
