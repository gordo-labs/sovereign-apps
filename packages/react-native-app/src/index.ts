import type { TransportCandidate } from '@sovereign-apps/module-kernel';
import type { PairingGrant } from '@sovereign-apps/protocol';
import { SovereignPeerClient, type ForwarderOptions, type PeerState } from './peer-client.js';
import { ReactNativeIrohEndpoint } from './transport-adapter.js';

const MAX_LOGGED_MESSAGES = 200;

let endpoint: ReactNativeIrohEndpoint | null = null;
let client: SovereignPeerClient | null = null;
let messageLog: string[] = [];
const stateListeners = new Set<(state: PeerState, detail?: string) => void>();

export async function startSovereignPeer(
  candidate: TransportCandidate,
  options: { sessionRef?: string } = {},
  signal?: AbortSignal,
): Promise<PairingGrant | null> {
  endpoint ??= new ReactNativeIrohEndpoint();
  await endpoint.start({ signal: signal ?? new AbortController().signal });
  client ??= new SovereignPeerClient({
    endpoint,
    onState: (state, detail) => {
      for (const listener of stateListeners) listener(state, detail);
    },
    onMessage: (data) => {
      messageLog = [...messageLog, new TextDecoder().decode(data)].slice(-MAX_LOGGED_MESSAGES);
    },
  });
  return client.connect(candidate, { ...options, signal });
}

export function onSovereignPeerState(
  listener: (state: PeerState, detail?: string) => void,
): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

/** Retry a lost connection now, for example when the app becomes active. */
export async function reconnectSovereignPeer(): Promise<void> {
  await client?.reconnect();
}

/** Local port that reaches the desktop service; survives reconnects. */
export async function forwardSovereignService(options: ForwarderOptions): Promise<number> {
  if (!client) throw new Error('Connect to a desktop before forwarding');
  return client.ensureForwarder(options);
}

export async function stopSovereignPeer(): Promise<void> {
  await client?.stop();
  client = null;
  await endpoint?.stop();
  endpoint = null;
}

export function getMessageLog(): string[] {
  return [...messageLog];
}
export function clearMessageLog(): void {
  messageLog = [];
}
export async function getNodeId(): Promise<string | null> {
  if (!endpoint) return null;
  try {
    return (await endpoint.diagnostics()).nodeId || null;
  } catch {
    return null;
  }
}
export function getTransportEndpoint(): ReactNativeIrohEndpoint | null {
  return endpoint;
}
export * from './peer-client.js';
export * from './secure-store.js';
export * from './lan-discovery.js';
