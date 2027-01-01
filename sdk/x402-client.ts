// Buyer side of the agentsettle-escrow x402 scheme.
//
// fetchWithEscrow() makes a request; on a 402 that offers agentsettle-escrow it checks the offer (right escrow,
// network, token, price within your cap, terms bound to THIS request), funds a job for it within the owner's on-chain
// caps, and retries with proof that the job's buyer side is paying. The response comes back with the job id and is
// checked against the evidence hash the provider recorded on-chain. Payment is released only when you approve.
//
// agentSettleEscrowScheme() adapts the same thing to Coinbase's @x402/core x402Client, so a buyer using @x402/fetch
// can register escrow next to "exact".

import { getAddress, type Address, type Hex } from 'viem';
import type { AgentSettleClient } from './client.ts';
import type { RelayClient } from './relay.ts';
import { canonicalTerms, formatUsdcUnits, hashEvidence, hashTerms, parseUsdcUnits, type TaskTermsV1 } from './terms.ts';
import {
  ESCROW_SCHEME, HEADER_JOB, HEADER_REQUIRED, HEADER_RESPONSE, HEADER_SIGNATURE, X402_VERSION, caip2, canonicalBody,
  decodeHeader, encodeHeader, escrowAuthMessage, isEscrowRequirement, requestHash,
  type EscrowExtra, type EscrowPayload, type JobHeader, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettlementResponse,
} from './x402.ts';

export class X402Error extends Error {
  readonly code: string;
  readonly offers: PaymentRequirements[];
  constructor(code: string, message: string, offers: PaymentRequirements[] = []) { super(message); this.code = code; this.offers = offers; }
}

export interface EscrowBuyerOptions {
  /** Client with the paying wallet: the buyer agent's key (with `owner`) or the buyer's own key. */
  client: AgentSettleClient;
  /** The human owner whose on-chain policy and allowance fund the job (agent spending). Omit when the wallet pays itself. */
  owner?: Address;
  /** Stores the terms before funding (so the provider, arbiter and dashboard can read them) and a copy of the response. */
  relay?: RelayClient;
  /** Hard cap for this request, in USDC. The on-chain per-job and daily caps still apply on top. */
  maxAmountUsdc: string;
  /** Arbiter to name. Default: the first one the provider advertises that the owner has allowed. */
  arbiter?: Address;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface EscrowFetchResult {
  response: Response;
  /** Response body as text (untrusted content from the provider). */
  body: string;
  /** True when this call funded a job. */
  paid: boolean;
  /** What the 402 offered, if there was one. */
  offers: PaymentRequirements[];
  jobId?: bigint;
  job?: JobHeader;
  settlement?: SettlementResponse;
  /** The body's hash equals the delivery hash recorded on-chain for the job. */
  evidenceVerified?: boolean;
  amountUnits?: bigint;
  arbiter?: Address;
  fundTransaction?: Hex | null;
  /** The terms the job was funded under (their hash is on-chain). */
  terms?: TaskTermsV1;
}

export function readPaymentRequired(res: Response, bodyText?: string): PaymentRequired | null {
  const fromHeader = decodeHeader<PaymentRequired>(res.headers.get(HEADER_REQUIRED));
  if (fromHeader) return fromHeader;
  if (!bodyText) return null;
  try { const b = JSON.parse(bodyText); return b && Array.isArray(b.accepts) ? b : null; } catch { return null; }
}

function headersOf(init?: RequestInit): Record<string, string> {
  const h = new Headers(init?.headers);
  return Object.fromEntries(h.entries());
}

/** Candidate request hashes for our own request: the raw body, and its canonical JSON form (servers that parse JSON). */
function ourRequestHashes(method: string, url: URL, body: unknown): string[] {
  const path = `${url.pathname}${url.search}`;
  const out = new Set<string>([requestHash(method, path, body ?? '')]);
  if (typeof body === 'string' && body) {
    try { out.add(requestHash(method, path, JSON.parse(body))); } catch { /* not JSON */ }
  }
  if (!body) out.add(requestHash(method, path, {}));
  return [...out];
}

/** Checks an escrow offer against what we are willing to pay and returns its validated terms. */
export async function checkEscrowOffer(o: EscrowBuyerOptions, req: PaymentRequirements, request?: { method: string; url: URL; body: unknown }) {
  const { client } = o;
  if (!isEscrowRequirement(req)) throw new X402Error('InvalidOffer', 'Not an agentsettle-escrow offer');
  const x = req.extra as EscrowExtra;
  const t = x.terms;
  const now = (o.now ?? (() => Math.floor(Date.now() / 1000)))();
  const max = parseUsdcUnits(o.maxAmountUsdc);
  const amount = BigInt(req.amount);
  const problems: string[] = [];
  if (req.network !== caip2(client.network.chainId)) problems.push(`network ${req.network} is not ${caip2(client.network.chainId)}`);
  if (getAddress(x.escrow) !== client.escrow) problems.push(`escrow ${x.escrow} is not the AgentSettle escrow this wallet uses (${client.escrow})`);
  if (getAddress(req.asset) !== client.token) problems.push(`asset ${req.asset} is not the escrow's USDC`);
  if (t.chainId !== client.network.chainId || getAddress(t.escrow) !== client.escrow) problems.push('terms name a different chain or escrow');
  if (getAddress(t.provider) !== getAddress(req.payTo)) problems.push('terms provider differs from payTo');
  if (t.amountUnits !== req.amount) problems.push('terms amount differs from the offer');
  if (hashTerms(t) !== x.termsHash) problems.push('termsHash does not match the terms');
  if (t.milestones) problems.push('x402 escrow offers must be single-payment');
  if (!t.x402) problems.push('terms are not bound to a request');
  if (t.deadline < now + 60) problems.push('deadline is less than a minute away');
  if (t.deadline > now + req.maxTimeoutSeconds + 300) problems.push('deadline is later than maxTimeoutSeconds allows');
  if (request && t.x402) {
    if (t.x402.method !== request.method.toUpperCase() || t.x402.path !== `${request.url.pathname}${request.url.search}`) problems.push('terms are bound to a different method or path');
    else if (!ourRequestHashes(request.method, request.url, request.body).includes(t.x402.requestHash)) problems.push('terms are bound to a different request body');
  }
  if (problems.length) throw new X402Error('InvalidOffer', `Refusing this escrow offer: ${problems.join('; ')}`);
  if (amount > max) throw new X402Error('OverCap', `The request costs ${formatUsdcUnits(amount)} USDC, more than your cap of ${o.maxAmountUsdc} USDC`);

  const agent = client.account;
  const owner = o.owner ? getAddress(o.owner) : null;
  const provider = getAddress(req.payTo);
  if (owner && owner !== agent && !(await client.isProviderAllowed(owner, agent, provider))) {
    throw new X402Error('ProviderNotAllowed', `The owner (${owner}) has not allowed this agent to pay provider ${provider}. The owner can allow it with: npm run owner -- onboard ${provider}`);
  }
  const approver = owner && owner !== agent ? await client.agentApprover(owner, agent) : null;
  if (approver) {
    throw new X402Error('ApproverRequired', `The owner requires ${approver} to approve everything this agent buys. Providers' x402 endpoints only accept standard jobs, so they would refuse it. Nothing was paid. Use agentsettle_create_job instead, or ask the owner.`);
  }
  const offered = (x.arbiters ?? []).map((a) => getAddress(a));
  let arbiter: Address | undefined;
  if (o.arbiter) {
    arbiter = getAddress(o.arbiter);
    if (!offered.includes(arbiter)) throw new X402Error('ArbiterNotOffered', `The provider does not accept arbiter ${arbiter}; it accepts ${offered.join(', ') || 'none'}`);
  } else if (owner && owner !== agent) {
    for (const a of offered) if (await client.isArbiterAllowed(owner, agent, a)) { arbiter = a; break; }
  } else arbiter = offered[0];
  if (!arbiter) throw new X402Error('NoAllowedArbiter', `None of the provider's arbiters (${offered.join(', ') || 'none'}) is allowed by the owner. The owner can allow one with: npm run owner -- allow-arbiter <address>`);
  return { terms: t, termsHash: x.termsHash as Hex, amount, provider, arbiter, owner };
}

/** Funds the job for a checked offer and builds the PAYMENT-SIGNATURE payload. */
async function fundAndAuthorize(o: EscrowBuyerOptions, req: PaymentRequirements, checked: Awaited<ReturnType<typeof checkEscrowOffer>>) {
  const { client } = o;
  const { terms, termsHash } = checked;
  if (o.relay) {
    await o.relay.assertNewJobsOpen();
    const stored = await o.relay.put(canonicalTerms(terms));
    if (stored.toLowerCase() !== termsHash.toLowerCase()) throw new X402Error('RelayMismatch', 'Relay stored the terms under a different hash');
  }
  const res = await client.createJob({
    owner: checked.owner ?? undefined, provider: checked.provider, arbiter: checked.arbiter, amount: checked.amount,
    deadline: BigInt(terms.deadline), termsHash, idempotencyKey: `x402-${termsHash.slice(2, 42)}`,
  });
  const issuedAt = (o.now ?? (() => Math.floor(Date.now() / 1000)))();
  const signature = await client.signMessage(escrowAuthMessage(client.network.chainId, client.escrow, res.jobId, terms.x402!.requestHash as Hex, issuedAt));
  const payload: EscrowPayload = { jobId: String(res.jobId), signer: client.account, issuedAt, signature };
  return { jobId: res.jobId, payload, fundTransaction: res.receipt?.hash ?? null };
}

export async function fetchWithEscrow(url: string | URL, init: RequestInit | undefined, o: EscrowBuyerOptions): Promise<EscrowFetchResult> {
  const f = o.fetch ?? fetch;
  const u = new URL(url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const first = await f(u, init);
  if (first.status !== 402) return { response: first, body: await first.text(), paid: false, offers: [] };
  const firstBody = await first.text();
  const pr = readPaymentRequired(first, firstBody);
  if (!pr || pr.x402Version !== X402_VERSION) throw new X402Error('NotX402', `Got 402 without an x402 v${X402_VERSION} PAYMENT-REQUIRED header`);
  const offers = pr.accepts ?? [];
  const mine = offers.filter((a) => a.scheme === ESCROW_SCHEME && a.network === caip2(o.client.network.chainId));
  if (!mine.length) {
    const kinds = offers.map((a) => `${a.scheme} on ${a.network}`).join(', ') || 'nothing';
    throw new X402Error('NoEscrowOption', `This endpoint does not offer AgentSettle escrow on ${caip2(o.client.network.chainId)}; it offers ${kinds}`, offers);
  }
  const req = mine[0];
  const checked = await checkEscrowOffer(o, req, { method, url: u, body: init?.body ?? undefined });
  const { jobId, payload, fundTransaction } = await fundAndAuthorize(o, req, checked);
  const pp: PaymentPayload = { x402Version: X402_VERSION, resource: pr.resource, accepted: req, payload: payload as unknown as Record<string, unknown> };
  const second = await f(u, { ...init, headers: { ...headersOf(init), [HEADER_SIGNATURE]: encodeHeader(pp) } });
  const bytes = new Uint8Array(await second.arrayBuffer());
  const body = new TextDecoder().decode(bytes);
  const settlement = decodeHeader<SettlementResponse>(second.headers.get(HEADER_RESPONSE)) ?? undefined;
  let job: JobHeader | undefined;
  try { job = JSON.parse(second.headers.get(HEADER_JOB) ?? 'null') ?? undefined; } catch { job = undefined; }
  let evidenceVerified: boolean | undefined;
  if (job?.status === 'Delivered') {
    const onChain = await o.client.getJob(jobId);
    evidenceVerified = onChain.status === 'Delivered' && onChain.evidenceHash?.toLowerCase() === hashEvidence(bytes).toLowerCase();
    // Keep a copy where the arbiter can read it, in case the provider's upload failed.
    if (evidenceVerified && o.relay && job.relayStored === false) await o.relay.put(body).catch(() => {});
  }
  if (second.status === 402) {
    const again = readPaymentRequired(second, body);
    throw new X402Error('PaymentRejected', `Provider rejected the escrow payment for job #${jobId}: ${again?.error ?? 'no reason given'}. The job is still funded; reclaim it after its deadline if the provider does not deliver.`, again?.accepts ?? []);
  }
  return { response: second, body, paid: true, offers, jobId, job, settlement, evidenceVerified, amountUnits: checked.amount, arbiter: checked.arbiter, fundTransaction, terms: checked.terms };
}

/**
 * The escrow scheme as a plug-in for Coinbase's x402Client (@x402/core/client), next to ExactEvmScheme:
 *   new x402Client(selector).register('eip155:84532', new ExactEvmScheme(account)).register('eip155:84532', agentSettleEscrowScheme({...}))
 * The client does not see the request here, so the request binding is enforced by the provider only.
 */
export function agentSettleEscrowScheme(o: EscrowBuyerOptions) {
  return {
    scheme: ESCROW_SCHEME,
    /** Declares the escrow's USDC (6 decimals) so the x402Client's spend controls and USD caps apply to escrow too. */
    findDefaultAsset(asset: string, network: string) {
      return network === caip2(o.client.network.chainId) && getAddress(asset) === o.client.token ? { asset, decimals: 6, symbol: 'USDC' } : undefined;
    },
    async createPaymentPayload(x402Version: number, requirements: PaymentRequirements, context?: { maxAmountPerPayment?: string }) {
      if (x402Version !== X402_VERSION) throw new X402Error('Version', `agentsettle-escrow supports x402 v${X402_VERSION}`);
      if (context?.maxAmountPerPayment && BigInt(requirements.amount) > BigInt(context.maxAmountPerPayment)) {
        throw new X402Error('OverCap', 'Amount exceeds the x402Client spend cap');
      }
      const checked = await checkEscrowOffer(o, requirements);
      const { payload } = await fundAndAuthorize(o, requirements, checked);
      return { x402Version, payload: payload as unknown as Record<string, unknown> };
    },
  };
}

export { canonicalBody };
