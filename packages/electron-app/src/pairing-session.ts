import type { PairingGrant } from '@sovereign-apps/protocol';
import type { IrohDuplexConnection } from './framed-connection.js';
import { forwardNativeTcpStream } from './native-tcp-forwarder.js';
import type { DesktopPairingAuthority } from './secure-pairing.js';

export type PairingSessionOptions = {
  authority: DesktopPairingAuthority;
  /** Loopback service that an authorized peer may reach. */
  servicePort: number;
  onPaired?: (peerId: string, grant: PairingGrant) => void;
  onResumed?: (peerId: string) => void;
  onRejected?: (reason: string) => void;
  /** How long a peer may stay connected without identifying itself. */
  requestTimeoutMs?: number;
};

/**
 * Authorize one connection from its first message: a one-use QR reference for a
 * new phone, or a hello from a peer that already holds a grant. Forwarded streams
 * are accepted only afterwards.
 */
export function servePairingSession(
  connection: IrohDuplexConnection,
  options: PairingSessionOptions,
): void {
  let handled = false;
  const reply = (message: unknown) =>
    connection.send(new TextEncoder().encode(JSON.stringify(message)));
  const timer = setTimeout(
    () => void connection.close().catch(() => undefined),
    options.requestTimeoutMs ?? 15_000,
  );
  connection.onClose(() => clearTimeout(timer));

  const authorize = async (data: Uint8Array): Promise<void> => {
    const message = JSON.parse(new TextDecoder().decode(data)) as {
      type?: unknown;
      sessionRef?: unknown;
      mobileNodeId?: unknown;
    };
    if (message.mobileNodeId !== connection.peerId)
      throw new Error('Request does not match the authenticated Iroh peer');
    if (message.type === 'sovereign.peer.hello') {
      if (!options.authority.grants.hasActivePeer(connection.peerId))
        throw new Error('This device has no active grant; pair it again');
      await reply({ type: 'sovereign.peer.ready' });
      options.onResumed?.(connection.peerId);
    } else if (
      message.type === 'sovereign.pair.request' &&
      typeof message.sessionRef === 'string'
    ) {
      const grant = options.authority.completeScannedPairing(message.sessionRef, connection.peerId);
      await reply({ type: 'sovereign.pair.grant', grant });
      options.onPaired?.(connection.peerId, grant);
    } else {
      throw new Error('Unknown pairing request');
    }
    connection.onExtraStream((stream) =>
      forwardNativeTcpStream(stream, { port: options.servicePort }),
    );
  };

  connection.onMessage((data) => {
    if (handled) return;
    handled = true;
    clearTimeout(timer);
    void authorize(data).catch(async (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      options.onRejected?.(reason);
      await reply({ type: 'sovereign.pair.reject', reason }).catch(() => undefined);
      // Leave time for the reason to arrive, then free the session slot.
      setTimeout(() => void connection.close().catch(() => undefined), 1_000);
    });
  });
}
