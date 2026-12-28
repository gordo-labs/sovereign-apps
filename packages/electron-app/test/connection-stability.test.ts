import test from 'node:test';
import assert from 'node:assert/strict';
import { runAcceptLoop } from '../dist/accept-loop.js';
import { buildBootstrap, selectDirectAddresses } from '../dist/iroh-addresses.js';
import { DEFAULT_IDLE_TIMEOUT_MS, ElectronIrohNode } from '../dist/iroh-node.js';
import { nodeIdFromNative, nodeIdToNative } from '../dist/node-id.js';
import { DesktopPairingAuthority } from '../dist/secure-pairing.js';
import { SupervisedIrohNode } from '../dist/supervised-node.js';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await tick();
  assert.ok(check(), 'condition was not reached');
}

test('a failed handshake does not stop the accept loop', async () => {
  const accepted: string[] = [];
  const errors: unknown[] = [];
  let terminated: Error | undefined;
  let opened = 0;
  await runAcceptLoop<string>(
    () => {
      opened += 1;
      const round = opened;
      return (async function* () {
        if (round === 1) throw new Error('accept session: aborted by peer: connection closed');
        if (round === 2) throw new Error('temporary failure');
        yield 'phone';
        throw new Error('endpoint is closed');
      })();
    },
    (session) => accepted.push(session),
    {
      isStopped: () => false,
      onError: (error) => errors.push(error),
      onTerminated: (error) => (terminated = error),
      retryDelayMs: 1,
    },
  );
  assert.deepEqual(accepted, ['phone']);
  assert.equal(errors.length, 2);
  assert.match(String(terminated), /endpoint is closed/);
});

test('invitations leave out VPN and container addresses unless asked', () => {
  const detected = [
    '192.168.1.10:4242',
    '100.99.1.2:4242',
    '172.17.0.1:4242',
    '[fd7a:115c:a1e0::1]:4242',
    '[2001:db8::1]:4242',
    '203.0.113.9:4242',
  ];
  const interfaces = {
    en0: [{ address: '192.168.1.10' }],
    docker0: [{ address: '172.17.0.1' }],
  };
  assert.deepEqual(selectDirectAddresses(detected, { interfaces }), [
    '192.168.1.10:4242',
    '[2001:db8::1]:4242',
    '203.0.113.9:4242',
  ]);
  assert.equal(
    selectDirectAddresses(detected, { interfaces, includeVirtualAddresses: true }).length,
    6,
  );
  assert.deepEqual(selectDirectAddresses(detected, { advertisedAddresses: ['192.0.2.1:42424'] }), [
    '192.0.2.1:42424',
  ]);
  assert.throws(() => selectDirectAddresses([], { advertisedAddresses: ['nope'] }), /Invalid/);
  assert.equal(buildBootstrap('node', []), undefined);
});

test('waits for the relay before publishing addresses and sets an idle timeout', async () => {
  let reads = 0;
  let config: { connections?: { idleTimeoutMs?: number } } = {};
  const node = await ElectronIrohNode.create({
    key: new Uint8Array(32).fill(7),
    nativeFactory: async (options) => {
      config = options;
      return {
        publicKey: { toString: () => 'desktop' },
        ticket: async () => 'ticket',
        discoveryInfo: async () => ({
          directAddresses: ['203.0.113.9:4242'],
          relayUrl: ++reads > 3 ? 'https://relay.example' : null,
        }),
        close: async () => undefined,
      } as never;
    },
  });
  assert.equal(node.candidates.length, 1);
  const lanOnly = await node.waitForCandidates({ relayGraceMs: 1, pollMs: 2 });
  assert.equal(lanOnly.length, 1);
  const complete = await node.waitForCandidates({ pollMs: 1 });
  assert.equal(complete[1]?.address, 'https://relay.example');
  assert.equal(config.connections?.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
  await node.close();
});

function supervised(probe: () => 'reachable' | 'unreachable' | 'unknown', activeSessions = 0) {
  const created: Array<{ served: number; closed: boolean; terminate: (error: Error) => void }> = [];
  const start = SupervisedIrohNode.start({
    key: new Uint8Array(32),
    healthIntervalMs: 2,
    healthRetryMs: 2,
    restartBaseDelayMs: 1,
    activeSessionGraceMs: 40,
    probeRelay: async () => probe(),
    createNode: async (options) => {
      const record = {
        served: 0,
        closed: false,
        terminate: (error: Error) => options.onTerminated?.(error),
      };
      created.push(record);
      const candidates = [{ kind: 'relay', address: 'https://relay.example' }];
      return {
        nodeId: 'desktop',
        ticket: null,
        state: 'ready',
        candidates,
        activeSessions,
        serveSessions: async () => void (record.served += 1),
        refreshAddressInfo: async () => candidates,
        waitForCandidates: async () => candidates,
        dial: async () => assert.fail('not used'),
        close: async () => void (record.closed = true),
      } as never;
    },
  });
  return { created, start };
}

test('replaces an endpoint its relay cannot reach and keeps serving', async () => {
  let result: 'reachable' | 'unreachable' = 'unreachable';
  const { created, start } = supervised(() => result);
  const node = await start;
  await node.serveSessions(() => undefined);
  await until(() => created.length === 2);
  result = 'reachable';
  await until(() => created[1]!.served === 1);
  assert.equal(created[0]!.closed, true);
  await tick(30);
  assert.equal(created.length, 2);
  created[1]!.terminate(new Error('endpoint is closed'));
  await until(() => created.length === 3 && created[2]!.served === 1);
  await node.close();
  assert.equal(node.state, 'closed');
  await tick(20);
  assert.equal(created.length, 3);
});

test('keeps the endpoint when the probe itself is offline, and is patient with sessions', async () => {
  const offline = supervised(() => 'unknown');
  const offlineNode = await offline.start;
  const busy = supervised(() => 'unreachable', 1);
  const startedAt = Date.now();
  const busyNode = await busy.start;
  await until(() => busy.created.length === 2);
  assert.ok(Date.now() - startedAt >= 40);
  assert.equal(offline.created.length, 1);
  await Promise.all([offlineNode.close(), busyNode.close()]);
});

test('a desktop can renew its QR indefinitely', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const authority = new DesktopPairingAuthority();
  const input = { hubId: 'h', nodeId: 'n', desktopPublicKey: 'n', alpn: 'sovereign-apps/1' };
  for (let i = 0; i < 50; i += 1) {
    authority.createQr(input);
    t.mock.timers.tick(100_000);
  }
});

test('writes node ids in the alphabet the mobile bridge uses', () => {
  // The same Ed25519 public key as printed by each native library.
  const bytes = Buffer.from(
    'ae58ff8833241ac82d6ff7610046ed67b5072d142c588d0063e942d9a75502b6',
    'hex',
  );
  const encode = (alphabet: string) =>
    (bytes.reduce((bits, byte) => bits + byte.toString(2).padStart(8, '0'), '') + '0000')
      .match(/.{5}/g)!
      .map((group) => alphabet[parseInt(group, 2)])
      .join('');
  const desktop = encode('abcdefghijklmnopqrstuvwxyz234567');
  const mobile = encode('ybndrfg8ejkmcpqxot1uwisza345h769');
  assert.equal(nodeIdFromNative(desktop), mobile);
  assert.equal(nodeIdToNative(mobile), desktop);
});
