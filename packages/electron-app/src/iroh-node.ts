import type { IrohNode as NativeIrohNode } from '@momics/iroh-http-node';
import { createNode } from '@momics/iroh-http-node';
import { nodeIdFromNative, nodeIdToNative } from './node-id.js';
import {
  DEFAULT_ALPN,
  MAX_FRAME_BYTES,
  encodeStreamHello,
  negotiateStreamHello,
  type IrohDialOptions,
} from '@sovereign-apps/protocol';
import { runAcceptLoop } from './accept-loop.js';
import {
  FramedIrohConnection,
  PeerLeftError,
  type IrohDuplexConnection,
  type NativeSession,
} from './framed-connection.js';
import {
  isRelayUrl,
  selectDirectAddresses,
  type AddressPolicy,
  type IrohCandidate,
} from './iroh-addresses.js';

export type { IrohDuplexConnection, IrohExtraStream } from './framed-connection.js';
export type { AddressPolicy, IrohCandidate } from './iroh-addresses.js';

export type EndpointState = 'starting' | 'ready' | 'unavailable' | 'error' | 'closed';

export interface IrohDialSession {
  readonly remoteId: string;
  createBidirectionalStream(): Promise<{
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  }>;
  close(closeInfo?: { closeCode: number; reason: string }): void;
}

export interface IrohNode {
  readonly nodeId: string;
  readonly ticket: string | null;
  readonly state: EndpointState;
  readonly lastError?: string;
  readonly candidates: readonly IrohCandidate[];
  serveSessions(handler: (connection: IrohDuplexConnection) => void | Promise<void>): Promise<void>;
  dial(
    nodeId: string,
    options?: IrohDialOptions & { timeoutMs?: number },
  ): Promise<IrohDialSession>;
  refreshAddressInfo(): Promise<readonly IrohCandidate[]>;
  /** Wait until the node can be invited: see {@link CandidateWaitOptions}. */
  waitForCandidates(options?: CandidateWaitOptions): Promise<readonly IrohCandidate[]>;
  close(): Promise<void>;
}

export type CandidateWaitOptions = {
  /** Give up waiting for any address after this time. */
  timeoutMs?: number;
  /** Once a direct address exists, wait this much longer for the relay. */
  relayGraceMs?: number;
  pollMs?: number;
};

export type CreateIrohNodeOptions = {
  key: Uint8Array;
  alpn?: string;
  relayMode?: 'default' | 'staging' | 'disabled' | string;
  maxSessions?: number;
  maxFrameBytes?: number;
  dialTimeoutMs?: number;
  /** Close a QUIC connection after this long without traffic. */
  idleTimeoutMs?: number;
  /** Local UDP socket, for example `0.0.0.0:42424` behind a published port. */
  bindAddr?: string;
  /** Which direct addresses are published to peers. */
  addresses?: AddressPolicy;
  /** How long an accepted peer may take to open its control stream. */
  controlTimeoutMs?: number;
  /** The endpoint stopped accepting sessions and has to be replaced. */
  onTerminated?: (error: Error) => void;
  nativeFactory?: (options: NativeNodeOptions) => Promise<NativeIrohNode>;
};

export type NativeNodeOptions = {
  key: Uint8Array;
  relay: { mode: string };
  connections: { idleTimeoutMs: number };
  bindAddr?: string;
};

const MAX_SESSIONS = 50;
const DIAL_TIMEOUT_MS = 10_000;
/**
 * The native default closes a quiet connection after 30 seconds, too soon for a
 * paired app that is simply idle. Avoid 0: the native module then fails to
 * accept relayed sessions.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

/**
 * Neutral Electron adapter over the actual high-level @momics API.
 * It owns one endpoint, frames every raw stream with SA-002, and never
 * silently replaces a missing native runtime with a fake production node.
 */
export class ElectronIrohNode implements IrohNode {
  readonly nodeId: string;
  ticket: string | null = null;
  state: EndpointState = 'starting';
  lastError?: string;
  private candidatesValue: IrohCandidate[] = [];
  private readonly abortController = new AbortController();
  private readonly sessions = new Set<IrohDuplexConnection>();
  private accepting?: Promise<void>;
  private closed = false;
  /** Accepted sessions that have not opened their control stream yet. */
  private negotiating = 0;
  private readonly maxSessions: number;
  private readonly maxFrameBytes: number;
  private readonly dialTimeoutMs: number;

  private constructor(
    private readonly native: NativeIrohNode,
    private readonly alpn: string,
    private readonly options: CreateIrohNodeOptions,
  ) {
    this.nodeId = nodeIdFromNative(native.publicKey);
    this.maxSessions = options.maxSessions ?? MAX_SESSIONS;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.dialTimeoutMs = options.dialTimeoutMs ?? DIAL_TIMEOUT_MS;
  }

  static async create(options: CreateIrohNodeOptions): Promise<ElectronIrohNode> {
    if (options.key.byteLength !== 32) throw new Error('Iroh secret key must be exactly 32 bytes');
    const alpn = options.alpn ?? DEFAULT_ALPN;
    // @momics/iroh-http-node has no configurable ALPN. Validate the
    // application domain now; the same value is negotiated on every stream.
    encodeStreamHello(alpn);
    try {
      const factory = options.nativeFactory ?? ((config) => createNode(config));
      const native = await factory({
        key: options.key.slice(),
        relay: { mode: options.relayMode ?? 'default' },
        connections: { idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS },
        ...(options.bindAddr ? { bindAddr: options.bindAddr } : {}),
      });
      const adapter = new ElectronIrohNode(native, alpn, options);
      await adapter.refreshAddressInfo();
      adapter.state = 'ready';
      return adapter;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new IrohRuntimeError('unavailable', `Iroh native runtime unavailable: ${message}`);
    }
  }

  get candidates(): readonly IrohCandidate[] {
    return this.candidatesValue;
  }

  get activeSessions(): number {
    return this.sessions.size;
  }

  /**
   * A LAN address is known at once, the home relay some seconds later. An
   * invitation published in between cannot be used from another network.
   */
  async waitForCandidates(options: CandidateWaitOptions = {}): Promise<readonly IrohCandidate[]> {
    const relayExpected = this.options.relayMode !== 'disabled';
    const graceMs = relayExpected ? (options.relayGraceMs ?? 5_000) : 0;
    const deadline = Date.now() + (options.timeoutMs ?? 10_000);
    let directSince: number | undefined;
    for (;;) {
      const candidates = await this.refreshAddressInfo();
      if (candidates.some((candidate) => candidate.kind === 'relay')) return candidates;
      if (candidates.length > 0) directSince ??= Date.now();
      const now = Date.now();
      if (directSince !== undefined && now - directSince >= graceMs) return candidates;
      if (now >= deadline) return candidates;
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 250));
    }
  }

  async refreshAddressInfo(): Promise<readonly IrohCandidate[]> {
    this.ensureOpen();
    const info = await this.native.discoveryInfo();
    this.ticket = await this.native.ticket();
    const direct = selectDirectAddresses(info.directAddresses ?? [], this.options.addresses);
    const candidates: IrohCandidate[] = [];
    if (direct.length > 0)
      candidates.push({
        kind: 'direct',
        address: JSON.stringify({ id: this.nodeId, addrs: direct }),
      });
    if (info.relayUrl && isRelayUrl(info.relayUrl))
      candidates.push({ kind: 'relay', address: info.relayUrl });
    this.candidatesValue = candidates;
    return candidates;
  }

  async serveSessions(
    handler: (connection: IrohDuplexConnection) => void | Promise<void>,
  ): Promise<void> {
    if (this.accepting) return this.accepting;
    this.ensureOpen();
    this.accepting = runAcceptLoop(
      () => this.native.incoming({ signal: this.abortController.signal }),
      (session) => void this.acceptSession(session, handler),
      {
        isStopped: () => this.closed,
        onError: (error) => this.recordError(error),
        onTerminated: (error) => {
          this.state = 'error';
          this.recordError(error);
          this.options.onTerminated?.(error);
        },
      },
    );
    return this.accepting;
  }

  /** Runs once per session, so a silent peer never delays the others. */
  private async acceptSession(
    session: NativeSession,
    handler: (connection: IrohDuplexConnection) => void | Promise<void>,
  ): Promise<void> {
    if (this.closed || this.sessions.size + this.negotiating >= this.maxSessions) {
      session.close({ closeCode: 429, reason: 'session limit reached' });
      return;
    }
    let connection: FramedIrohConnection;
    this.negotiating += 1;
    try {
      connection = await FramedIrohConnection.open(session, {
        alpn: this.alpn,
        maxFrameBytes: this.maxFrameBytes,
        controlTimeoutMs: this.options.controlTimeoutMs,
      });
    } catch (error) {
      if (!(error instanceof PeerLeftError)) this.recordError(error);
      return;
    } finally {
      this.negotiating -= 1;
    }
    this.sessions.add(connection);
    connection.onClose(() => this.sessions.delete(connection));
    try {
      if (this.closed) await connection.close();
      else await handler(connection);
    } catch (error) {
      this.recordError(error);
      await connection.close().catch(() => undefined);
    }
  }

  private recordError(error: unknown): void {
    this.lastError = error instanceof Error ? error.message : String(error);
  }

  async dial(
    nodeId: string,
    options: IrohDialOptions & { timeoutMs?: number } = {},
  ): Promise<IrohDialSession> {
    this.ensureOpen();
    const timeoutMs = options.timeoutMs ?? this.dialTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const pending = this.native.dial(nodeIdToNative(nodeId), {
        directAddrs: options.directAddrs,
        relayUrl: options.relayUrl,
      });
      const session = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new IrohRuntimeError('error', `Iroh dial timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
      if (timedOut) {
        session.close({ closeCode: 408, reason: 'dial timeout' });
        throw new IrohRuntimeError('error', 'Iroh dial completed after timeout');
      }
      return {
        remoteId: nodeIdFromNative(session.remoteId),
        createBidirectionalStream: async () => {
          const stream = await session.createBidirectionalStream();
          await negotiateWebStream(stream, this.alpn);
          return stream;
        },
        close: (info?: { closeCode: number; reason: string }) => session.close(info),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.state = 'closed';
    this.abortController.abort();
    await Promise.all(
      [...this.sessions].map((connection) => connection.close().catch(() => undefined)),
    );
    await this.native.close({ force: true });
    this.sessions.clear();
  }

  private ensureOpen(): void {
    if (this.closed || this.state === 'closed')
      throw new IrohRuntimeError('closed', 'Iroh endpoint is closed');
  }
}

async function negotiateWebStream(
  stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
  alpn: string,
): Promise<void> {
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  try {
    await negotiateStreamHello(
      {
        read: async () => {
          const result = await reader.read();
          return result.done ? null : result.value;
        },
        write: (data) => writer.write(data),
      },
      { alpn },
    );
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

export class IrohRuntimeError extends Error {
  constructor(
    readonly state: Exclude<EndpointState, 'starting' | 'ready'>,
    message: string,
  ) {
    super(message);
    this.name = 'IrohRuntimeError';
  }
}

export async function createIrohNode(options: CreateIrohNodeOptions): Promise<IrohNode> {
  return ElectronIrohNode.create(options);
}
