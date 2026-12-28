import { createNode } from '@momics/iroh-http-node';
import { nodeIdToNative } from './node-id.js';
import type { IrohDialOptions } from '@sovereign-apps/protocol';
import {
  ElectronIrohNode,
  IrohRuntimeError,
  type CandidateWaitOptions,
  type CreateIrohNodeOptions,
  type EndpointState,
  type IrohCandidate,
  type IrohDialSession,
  type IrohDuplexConnection,
  type IrohNode,
} from './iroh-node.js';

/** `unknown`: the probe could not reach a relay itself, so it proves nothing. */
export type RelayProbeResult = 'reachable' | 'unreachable' | 'unknown';

type ManagedNode = IrohNode & { readonly activeSessions: number };

export type SupervisedIrohNodeOptions = Omit<CreateIrohNodeOptions, 'onTerminated'> & {
  candidateWait?: CandidateWaitOptions;
  healthIntervalMs?: number;
  healthRetryMs?: number;
  /** Failed probes in a row before an endpoint without sessions is replaced. */
  failureThreshold?: number;
  /** With sessions open, replace it only after failing for this long. */
  activeSessionGraceMs?: number;
  restartBaseDelayMs?: number;
  restartMaxDelayMs?: number;
  onCandidatesChanged?: (candidates: readonly IrohCandidate[]) => void;
  onLog?: (message: string) => void;
  /** Injectable for tests. */
  createNode?: (options: CreateIrohNodeOptions) => Promise<ManagedNode>;
  probeRelay?: (nodeId: string, relayUrl: string) => Promise<RelayProbeResult>;
};

/**
 * An endpoint can keep reporting its relay after the relay stopped routing to
 * it: open sessions work and nobody new gets in. This wrapper dials itself
 * through the relay from time to time and replaces the native node when that, or
 * the accept loop, fails. The key stays the same, so the node ID and existing
 * grants do too.
 */
export class SupervisedIrohNode implements IrohNode {
  readonly nodeId: string;
  private node: ManagedNode | null;
  private handler?: (connection: IrohDuplexConnection) => void | Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private hadRelay = false;
  private failures = 0;
  private failingSince?: number;
  private restartAttempt = 0;
  private published = '';
  private restartError?: string;

  private constructor(
    first: ManagedNode,
    private readonly options: SupervisedIrohNodeOptions,
  ) {
    this.nodeId = first.nodeId;
    this.node = first;
  }

  /** Rejects when the native runtime is missing; later failures are retried. */
  static async start(options: SupervisedIrohNodeOptions): Promise<SupervisedIrohNode> {
    // The accept loop, the only source of this callback, starts after adopt().
    const first = await SupervisedIrohNode.build(options, (error) =>
      supervisor.replace(first, error.message),
    );
    const supervisor = new SupervisedIrohNode(first, options);
    await first.waitForCandidates(options.candidateWait);
    supervisor.adopt();
    return supervisor;
  }

  private static build(
    options: SupervisedIrohNodeOptions,
    onTerminated: (error: Error) => void,
  ): Promise<ManagedNode> {
    const create = options.createNode ?? ((config) => ElectronIrohNode.create(config));
    return create({ ...options, onTerminated });
  }

  get ticket(): string | null {
    return this.node?.ticket ?? null;
  }
  get state(): EndpointState {
    if (this.stopped) return 'closed';
    return this.node?.state ?? 'starting';
  }
  get lastError(): string | undefined {
    return this.node?.lastError ?? this.restartError;
  }
  get candidates(): readonly IrohCandidate[] {
    return this.node?.candidates ?? [];
  }
  get activeSessions(): number {
    return this.node?.activeSessions ?? 0;
  }

  /** Resolves once serving; the handler survives endpoint replacements. */
  async serveSessions(
    handler: (connection: IrohDuplexConnection) => void | Promise<void>,
  ): Promise<void> {
    if (this.handler) throw new Error('Sessions are already being served');
    this.handler = handler;
    void this.node?.serveSessions(handler);
  }

  dial(
    nodeId: string,
    options?: IrohDialOptions & { timeoutMs?: number },
  ): Promise<IrohDialSession> {
    return this.current().dial(nodeId, options);
  }

  async refreshAddressInfo(): Promise<readonly IrohCandidate[]> {
    const candidates = await this.current().refreshAddressInfo();
    this.publish();
    return candidates;
  }

  waitForCandidates(options?: CandidateWaitOptions): Promise<readonly IrohCandidate[]> {
    return this.current().waitForCandidates(options);
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    const node = this.node;
    this.node = null;
    await node?.close();
  }

  private current(): ManagedNode {
    if (!this.node)
      throw new IrohRuntimeError(this.stopped ? 'closed' : 'error', 'Iroh endpoint is not running');
    return this.node;
  }

  private adopt(): void {
    this.failures = 0;
    this.failingSince = undefined;
    this.hadRelay = this.relayUrl() !== undefined;
    this.publish();
    if (this.handler) void this.node?.serveSessions(this.handler);
    // Without a relay yet, look again soon: the invitation is LAN-only.
    this.schedule(this.hadRelay ? this.healthInterval() : this.healthRetry());
  }

  private publish(): void {
    const next = JSON.stringify(this.candidates);
    if (next === this.published) return;
    this.published = next;
    this.options.onCandidatesChanged?.(this.candidates);
  }

  private relayUrl(): string | undefined {
    return this.candidates.find((candidate) => candidate.kind === 'relay')?.address;
  }
  private healthInterval(): number {
    return this.options.healthIntervalMs ?? 45_000;
  }
  private healthRetry(): number {
    return this.options.healthRetryMs ?? 5_000;
  }

  private schedule(delayMs: number): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.checkHealth(), delayMs);
    this.timer.unref?.();
  }

  private async checkHealth(): Promise<void> {
    const node = this.node;
    if (!node || this.stopped) return;
    let failure: string | undefined;
    try {
      await node.refreshAddressInfo();
      if (this.node !== node) return;
      this.publish();
      const relayUrl = this.relayUrl();
      if (relayUrl) {
        this.hadRelay = true;
        const probe = this.options.probeRelay ?? this.selfDial;
        if ((await probe(node.nodeId, relayUrl)) === 'unreachable')
          failure = 'endpoint is not reachable through its relay';
      } else if (this.hadRelay) {
        failure = 'endpoint lost its relay';
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (this.stopped || this.node !== node) return;
    if (!failure) {
      this.failures = 0;
      this.failingSince = undefined;
      this.restartAttempt = 0;
      this.schedule(this.healthInterval());
      return;
    }
    this.failures += 1;
    this.failingSince ??= Date.now();
    this.options.onLog?.(`Iroh health check failed: ${failure}`);
    const due =
      node.activeSessions > 0
        ? Date.now() - this.failingSince >= (this.options.activeSessionGraceMs ?? 60_000)
        : this.failures >= (this.options.failureThreshold ?? 2);
    if (due) this.replace(node, failure);
    else this.schedule(this.healthRetry());
  }

  private replace(node: ManagedNode, reason: string): void {
    if (this.stopped || this.node !== node) return;
    this.node = null;
    clearTimeout(this.timer);
    this.restartError = reason;
    this.options.onLog?.(`Replacing the Iroh endpoint: ${reason}`);
    void node
      .close()
      .catch(() => undefined)
      .then(() => this.scheduleRestart());
  }

  private scheduleRestart(): void {
    if (this.stopped) return;
    const delayMs = Math.min(
      (this.options.restartBaseDelayMs ?? 1_000) * 2 ** this.restartAttempt,
      this.options.restartMaxDelayMs ?? 30_000,
    );
    this.restartAttempt += 1;
    this.timer = setTimeout(() => void this.restart(), delayMs);
  }

  private async restart(): Promise<void> {
    let node: ManagedNode | undefined;
    try {
      const created = await SupervisedIrohNode.build(this.options, (error) =>
        this.replace(created, error.message),
      );
      node = created;
      await node.waitForCandidates(this.options.candidateWait);
      if (this.stopped) {
        await node.close();
        return;
      }
      this.node = node;
      this.restartError = undefined;
      this.adopt();
    } catch (error) {
      this.restartError = error instanceof Error ? error.message : String(error);
      this.options.onLog?.(`Iroh endpoint restart failed: ${this.restartError}`);
      await node?.close().catch(() => undefined);
      this.scheduleRestart();
    }
  }

  /** Dial this node through its relay only, from a throwaway identity. */
  private readonly selfDial = async (
    nodeId: string,
    relayUrl: string,
  ): Promise<RelayProbeResult> => {
    const probe = await createNode({ relay: { mode: this.options.relayMode ?? 'default' } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = Date.now() + 10_000;
      while (!(await probe.discoveryInfo()).relayUrl) {
        if (Date.now() >= deadline) return 'unknown';
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const dial = probe.dial(nodeIdToNative(nodeId), { relayUrl }).then(
        (session) => {
          session.close({ closeCode: 0, reason: 'health probe' });
          return 'reachable' as const;
        },
        () => 'unreachable' as const,
      );
      const timeout = new Promise<RelayProbeResult>((resolve) => {
        timer = setTimeout(() => resolve('unreachable'), 10_000);
      });
      return await Promise.race([dial, timeout]);
    } finally {
      clearTimeout(timer);
      await probe.close({ force: true }).catch(() => undefined);
    }
  };
}
