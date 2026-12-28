import type {
  FramedStream,
  TransportCandidate,
  TransportSession,
} from '@sovereign-apps/module-kernel';
import type { PairingGrant } from '@sovereign-apps/protocol';
import type { IrohTcpForwarder } from './iroh-bridge.js';
import type { ReactNativeIrohEndpoint } from './transport-adapter.js';

export type PeerState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  /** Automatic attempts ran out; call `reconnect()` when the app or network returns. */
  | 'disconnected'
  /** The desktop refused this device; it has to be paired again. */
  | 'rejected';

export type PeerClientOptions = {
  endpoint: ReactNativeIrohEndpoint;
  onState?: (state: PeerState, detail?: string) => void;
  onMessage?: (data: Uint8Array) => void;
  replyTimeoutMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** Bounded because the bridge blocks the JavaScript thread during a dial. */
  maxAttempts?: number;
};

export type ForwarderOptions = {
  /** Must reach the desktop service, not only the local port. */
  probe: (port: number) => Promise<boolean>;
};

export class PeerRejectedError extends Error {}

/** One paired desktop: control stream, automatic reconnect and TCP forwarder. */
export class SovereignPeerClient {
  state: PeerState = 'idle';
  private candidate?: TransportCandidate;
  private session?: TransportSession;
  private abort = new AbortController();
  private reconnecting?: Promise<void>;
  private wake?: () => void;
  private forwarder?: IrohTcpForwarder;
  private forwarderOptions?: ForwarderOptions;
  private forwarderPort?: number;

  constructor(private readonly options: PeerClientOptions) {}

  /** Pair with a one-use reference, or resume a grant when none is given. */
  async connect(
    candidate: TransportCandidate,
    options: { sessionRef?: string; signal?: AbortSignal } = {},
  ): Promise<PairingGrant | null> {
    await this.stop();
    this.abort = new AbortController();
    this.candidate = candidate;
    this.setState('connecting');
    try {
      return await this.open(candidate, this.abort.signal, options);
    } catch (error) {
      if (!this.abort.signal.aborted)
        this.setState(error instanceof PeerRejectedError ? 'rejected' : 'idle', message(error));
      throw error;
    }
  }

  /** Retry now, for example when the app returns to the foreground. */
  reconnect(): Promise<void> {
    if (this.reconnecting) {
      this.wake?.();
      return this.reconnecting;
    }
    if (!this.candidate || this.state !== 'disconnected') return Promise.resolve();
    return this.startReconnecting();
  }

  /**
   * Return the local port of a forwarder that answers, reusing the port so URLs
   * already handed out keep working. It is checked again after each reconnect.
   */
  async ensureForwarder(options: ForwarderOptions): Promise<number> {
    if (!this.candidate) throw new Error('Connect to a desktop before forwarding');
    this.forwarderOptions = options;
    const current = this.forwarder;
    if (current && !current.isStopped() && (await options.probe(current.port).catch(() => false)))
      return current.port;
    await this.stopForwarder();
    const forwarder = await this.startForwarder(this.candidate);
    this.forwarder = forwarder;
    this.forwarderPort = forwarder.port;
    if (await options.probe(forwarder.port).catch(() => false)) return forwarder.port;
    await this.stopForwarder();
    throw new Error('The forwarded desktop service did not answer');
  }

  async stop(): Promise<void> {
    this.abort.abort();
    this.wake?.();
    this.candidate = undefined;
    this.forwarderOptions = undefined;
    const session = this.session;
    this.session = undefined;
    await this.stopForwarder();
    await session?.close('stopped').catch(() => undefined);
    this.setState('idle');
  }

  private async open(
    candidate: TransportCandidate,
    signal: AbortSignal,
    options: { sessionRef?: string; signal?: AbortSignal } = {},
  ): Promise<PairingGrant | null> {
    const { endpoint } = this.options;
    const session = await endpoint.connect(candidate, { signal: options.signal ?? signal });
    try {
      const stream = await openControlStream(session, options.signal ?? signal);
      const { nodeId } = await endpoint.diagnostics();
      if (!nodeId) throw new Error('Native Iroh bridge did not return this device node id');
      const { sessionRef } = options;
      await stream.write(
        encode(
          sessionRef
            ? { type: 'sovereign.pair.request', sessionRef, mobileNodeId: nodeId }
            : { type: 'sovereign.peer.hello', mobileNodeId: nodeId },
        ),
      );
      const grant = readReply(await this.readFirst(stream, options.signal), nodeId, sessionRef);
      if (signal.aborted) throw new Error('Connection was stopped');
      this.session = session;
      this.setState('connected');
      void this.drain(stream, session, signal);
      return grant;
    } catch (error) {
      await session.close('failed').catch(() => undefined);
      throw error;
    }
  }

  private async readFirst(stream: FramedStream, signal?: AbortSignal): Promise<Uint8Array> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const frame = await Promise.race([
        stream.read({ signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Desktop did not reply in time')),
            this.options.replyTimeoutMs ?? 15_000,
          );
        }),
      ]);
      if (!frame) throw new Error('Desktop closed the Iroh stream before replying');
      return frame;
    } finally {
      clearTimeout(timer);
    }
  }

  private async drain(
    stream: FramedStream,
    session: TransportSession,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      for (let frame = await stream.read(); frame; frame = await stream.read())
        this.options.onMessage?.(frame);
    } catch {
      // Treated like a closed stream.
    }
    await session.close('stream ended').catch(() => undefined);
    if (signal.aborted || this.session !== session) return;
    this.session = undefined;
    void this.startReconnecting();
  }

  private startReconnecting(): Promise<void> {
    this.reconnecting ??= this.runReconnect(this.abort.signal).finally(() => {
      this.reconnecting = undefined;
    });
    return this.reconnecting;
  }

  private async runReconnect(signal: AbortSignal): Promise<void> {
    const candidate = this.candidate;
    if (!candidate) return;
    let detail: string | undefined;
    for (let attempt = 0; attempt < (this.options.maxAttempts ?? 8); attempt += 1) {
      this.setState('reconnecting', detail);
      const delayMs = Math.min(
        (this.options.retryBaseDelayMs ?? 1_000) * 2 ** attempt,
        this.options.retryMaxDelayMs ?? 30_000,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
      if (signal.aborted) return;
      try {
        await this.open(candidate, signal);
        if (this.forwarderOptions)
          await this.ensureForwarder(this.forwarderOptions).catch(() => undefined);
        return;
      } catch (error) {
        if (signal.aborted) return;
        detail = message(error);
        if (error instanceof PeerRejectedError) {
          this.setState('rejected', detail);
          return;
        }
      }
    }
    this.setState('disconnected', detail);
  }

  private async startForwarder(candidate: TransportCandidate): Promise<IrohTcpForwarder> {
    const { endpoint } = this.options;
    // A stopped listener releases its port a moment later, so try it twice.
    for (let attempt = 0; this.forwarderPort && attempt < 2; attempt += 1) {
      try {
        return await endpoint.startTcpForwarder(candidate, { listenPort: this.forwarderPort });
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    return endpoint.startTcpForwarder(candidate);
  }

  private async stopForwarder(): Promise<void> {
    const forwarder = this.forwarder;
    this.forwarder = undefined;
    if (forwarder && !forwarder.isStopped()) await forwarder.stop().catch(() => undefined);
  }

  private setState(state: PeerState, detail?: string): void {
    if (this.state === state && detail === undefined) return;
    this.state = state;
    this.options.onState?.(state, detail);
  }
}

/**
 * The bridge reuses its QUIC session for a peer. Right after a disconnect that
 * session can be closing already, so a stream refused at once is opened again, on
 * a new session. Slow failures are real dial timeouts and are not repeated here.
 */
async function openControlStream(
  session: TransportSession,
  signal: AbortSignal,
): Promise<FramedStream> {
  const startedAt = Date.now();
  try {
    return await session.openStream({ signal });
  } catch (error) {
    if (signal.aborted || Date.now() - startedAt > 1_000) throw error;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return session.openStream({ signal });
  }
}

function readReply(
  frame: Uint8Array,
  nodeId: string,
  sessionRef: string | undefined,
): PairingGrant | null {
  const reply = JSON.parse(new TextDecoder().decode(frame)) as {
    type?: string;
    reason?: string;
    grant?: PairingGrant;
  };
  if (reply.type === 'sovereign.pair.reject')
    throw new PeerRejectedError(reply.reason ?? 'Desktop rejected this device');
  if (!sessionRef) {
    if (reply.type !== 'sovereign.peer.ready') throw new Error('Desktop returned an invalid reply');
    return null;
  }
  if (reply.type !== 'sovereign.pair.grant' || !reply.grant)
    throw new Error('Desktop returned an invalid pairing grant');
  if (reply.grant.peerKey !== nodeId || reply.grant.nodeId !== nodeId)
    throw new Error('Desktop grant is not bound to this mobile Iroh identity');
  return reply.grant;
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
