import { setDefaultResultOrder } from 'node:dns';
import { setDefaultAutoSelectFamily } from 'node:net';

/**
 * Some networks hand out IPv6 addresses that don't actually route. Node then tries IPv6 first, times out, and fetch
 * fails with a bare "fetch failed" (seen on a tester's Mac: the relay and sepolia.base.org both timed out over IPv6
 * and worked over IPv4). Prefer IPv4 and let connections race both address families.
 */
export function preferWorkingIpFamily(): void {
  setDefaultResultOrder('ipv4first');
  try { setDefaultAutoSelectFamily(true); } catch { /* older Node: ordering alone still helps */ }
}

const NET_CODES = /^(E[A-Z]+|UND_ERR_[A-Z_]+)$/;

/** Turns Node's bare "fetch failed" into which host could not be reached and why, or null if it isn't a network error. */
export function describeNetworkError(e: unknown, url?: string): string | null {
  let code: string | undefined;
  let detail: string | undefined;
  let host: string | undefined;
  let sawFetchFailed = false;
  for (let cur: any = e, depth = 0; cur && depth < 8; cur = cur.cause, depth++) {
    if (typeof cur.message === 'string' && /fetch failed/i.test(cur.message)) sawFetchFailed = true;
    if (!code && typeof cur.code === 'string' && NET_CODES.test(cur.code)) { code = cur.code; detail = cur.message; }
    // With address-family racing, Node reports an AggregateError holding one error per attempted address.
    if (!code && Array.isArray(cur.errors)) {
      const inner = cur.errors.find((x: any) => typeof x?.code === 'string' && NET_CODES.test(x.code));
      if (inner) { code = inner.code; detail = cur.errors.map((x: any) => x?.message).filter(Boolean).join('; '); }
    }
    if (!host && typeof cur.url === 'string') host = safeHost(cur.url);
    if (!host && typeof cur.hostname === 'string') host = cur.hostname;
  }
  if (!code && !sawFetchFailed) return null;
  host ??= url ? safeHost(url) : undefined;
  const why = [code, detail && detail !== code ? detail : undefined].filter(Boolean).join(': ');
  return `Could not reach ${host ?? 'a network service'}${why ? ` (${why})` : ''}. Check the internet connection, VPN or firewall; nothing on-chain changed unless a transaction hash was returned.`;
}

function safeHost(u: string): string | undefined {
  try { return new URL(u).host; } catch { return undefined; }
}
