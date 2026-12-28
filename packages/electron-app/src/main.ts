import { app, BrowserWindow } from 'electron';
import { createServer } from 'node:http';
import { createPairingWindow, type PairingUiHandle } from './pairing-ui.js';
import type { IrohNode } from './iroh-node.js';
import { buildBootstrap } from './iroh-addresses.js';
import { SupervisedIrohNode } from './supervised-node.js';
import { servePairingSession } from './pairing-session.js';
import { loadOrCreateIdentities } from './node-key.js';
import { DesktopPairingAuthority } from './secure-pairing.js';
import { DEFAULT_ALPN, HubPairing } from '@sovereign-apps/protocol';

export type ElectronRuntime = {
  node: IrohNode;
  window: BrowserWindow;
  pairing: PairingUiHandle;
  stop(): Promise<void>;
};

/** Shorter than the two minutes a pairing reference lives. */
const QR_RENEW_MS = 100_000;

let runtime: ElectronRuntime | null = null;

let starting: Promise<ElectronRuntime> | null = null;

/** Start once: macOS can send `activate` while the first start is running. */
export function startElectronRuntime(): Promise<ElectronRuntime> {
  if (runtime) return Promise.resolve(runtime);
  starting ??= createElectronRuntime().finally(() => {
    starting = null;
  });
  return starting;
}

async function createElectronRuntime(): Promise<ElectronRuntime> {
  await app.whenReady();
  const identities = loadOrCreateIdentities({ dataDir: app.getPath('userData') });
  const localService = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', service: 'sovereign-app-example' }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise<void>((resolve, reject) => {
    localService.once('error', reject);
    localService.listen(0, '127.0.0.1', () => {
      localService.off('error', reject);
      resolve();
    });
  });
  const localServiceAddress = localService.address();
  if (!localServiceAddress || typeof localServiceAddress === 'string')
    throw new Error('Could not bind the local example service');
  const pairingAuthority = new DesktopPairingAuthority();
  let pairing: PairingUiHandle | undefined;
  let refreshQr: () => void = () => undefined;
  const node = await SupervisedIrohNode.start({
    key: identities.iroh.bytes,
    onCandidatesChanged: () => refreshQr(),
    onLog: (message) => pairing?.appendLog(message),
  });
  const createQr = () =>
    pairingAuthority.createQr({
      hubId: 'sovereign-app',
      nodeId: node.nodeId,
      desktopPublicKey: node.nodeId,
      alpn: DEFAULT_ALPN,
      bootstrap: buildBootstrap(node.nodeId, node.candidates),
    }).envelope;
  pairing = await createPairingWindow({
    nodeId: node.nodeId,
    peerId: 'Sovereign App',
    qrPayload: createQr(),
    fingerprint: HubPairing.fingerprint(node.nodeId),
    advertisePort: 0,
  });
  const ui = pairing;
  // A QR carries one short-lived reference and the addresses known when it was
  // made, so renew it before it expires and whenever the addresses change.
  let qrTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleQr = () => {
    clearTimeout(qrTimer);
    qrTimer = setTimeout(() => refreshQr(), QR_RENEW_MS);
  };
  refreshQr = () => {
    scheduleQr();
    void ui
      .updateQr(createQr())
      .catch((error: unknown) => console.error('[sovereign-app] QR refresh failed:', error));
  };
  scheduleQr();
  await node.serveSessions((connection) =>
    servePairingSession(connection, {
      authority: pairingAuthority,
      servicePort: localServiceAddress.port,
      onPaired: (peerId, grant) => {
        ui.appendLog(`Paired mobile peer ${peerId.slice(0, 16)}…`);
        ui.onPaired(peerId, grant.capabilities);
        refreshQr();
      },
      onResumed: (peerId) => ui.appendLog(`Mobile peer ${peerId.slice(0, 16)}… reconnected`),
      onRejected: (reason) => ui.appendLog(`Pairing rejected: ${reason}`),
    }),
  );
  const window = ui.window;
  const stop = async () => {
    if (!runtime) return;
    runtime = null;
    refreshQr = () => undefined;
    clearTimeout(qrTimer);
    if (!window.isDestroyed()) window.close();
    await new Promise<void>((resolve) => localService.close(() => resolve()));
    await node.close();
  };
  runtime = { node, window, pairing: ui, stop };
  return runtime;
}

export async function stopElectronRuntime(): Promise<void> {
  await runtime?.stop();
}

if (process.versions.electron) {
  app
    .whenReady()
    .then(() => startElectronRuntime())
    .catch((error) => {
      console.error('[sovereign-app] startup failed:', error);
      app.quit();
    });
  app.on('activate', () => {
    void startElectronRuntime();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', () => {
    void stopElectronRuntime();
  });
}
