import { networkInterfaces } from 'node:os';

export type IrohCandidate =
  { kind: 'direct'; address: string } | { kind: 'relay'; address: string };

export type InterfaceMap = Readonly<Record<string, readonly { address: string }[] | undefined>>;

export type AddressPolicy = {
  /**
   * Exact `host:port` values to publish instead of the detected ones. Use it in a
   * container, together with a fixed `bindAddr` and a published UDP port.
   */
  advertisedAddresses?: readonly string[];
  /** Also publish VPN, container and VM addresses. Default: false. */
  includeVirtualAddresses?: boolean;
  /** Injectable for tests. */
  interfaces?: InterfaceMap;
};

/** Interfaces that a phone on the same network normally cannot reach. */
const VIRTUAL_INTERFACE =
  /^(docker|br-|veth|virbr|vmnet|vboxnet|cni|flannel|utun|tun|tap|wg|zt|tailscale)/i;

export function isDirectAddress(value: string): boolean {
  return /^\[[0-9a-f:.]+\]:\d+$|^[A-Za-z0-9.-]+:\d+$/i.test(value.trim());
}

export function isRelayUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function hostOf(address: string): string {
  return address
    .trim()
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
}

/** 100.64.0.0/10 and fd7a:115c:a1e0::/48, used by overlay networks. */
function isOverlayHost(host: string): boolean {
  const [first, second] = host.split('.').map(Number);
  if (first === 100 && second !== undefined && second >= 64 && second <= 127) return true;
  return host.startsWith('fd7a:115c:a1e0:');
}

/** Direct addresses worth putting in an invitation. */
export function selectDirectAddresses(
  detected: readonly string[],
  policy: AddressPolicy = {},
): string[] {
  if (policy.advertisedAddresses) {
    const invalid = policy.advertisedAddresses.find((address) => !isDirectAddress(address));
    if (invalid !== undefined) throw new Error(`Invalid advertised address: ${invalid}`);
    return [...new Set(policy.advertisedAddresses)];
  }
  const usable = [...new Set(detected)].filter(isDirectAddress);
  if (policy.includeVirtualAddresses) return usable;
  const virtualHosts = new Set(
    Object.entries(policy.interfaces ?? (networkInterfaces() as InterfaceMap))
      .filter(([name]) => VIRTUAL_INTERFACE.test(name))
      .flatMap(([, addresses]) => (addresses ?? []).map((item) => item.address.toLowerCase())),
  );
  return usable.filter((address) => {
    const host = hostOf(address);
    return !isOverlayHost(host) && !virtualHosts.has(host);
  });
}

/** Every usable address in one dial hint, or undefined when there is none. */
export function buildBootstrap(
  nodeId: string,
  candidates: readonly IrohCandidate[],
): string | undefined {
  const addrs = candidates.flatMap((candidate) =>
    candidate.kind === 'relay'
      ? [candidate.address]
      : (JSON.parse(candidate.address) as { addrs: string[] }).addrs,
  );
  return addrs.length > 0 ? JSON.stringify({ id: nodeId, addrs }) : undefined;
}
