// AgentSettle as an x402 payment option ("agentsettle-escrow"), offered next to x402's instant "exact" scheme.
//
// Wire format follows the x402 v2 HTTP transport: base64 JSON in the PAYMENT-REQUIRED (402 response),
// PAYMENT-SIGNATURE (paid retry) and PAYMENT-RESPONSE (result) headers, CAIP-2 network ids ("eip155:84532").
// x402 clients that do not implement this scheme skip the entry and pay with "exact" as usual.
//
// Flow: the 402 carries complete AgentSettle terms bound to the exact request (method, path, body hash).
// The buyer's agent funds an escrow job with those terms (within its owner's on-chain caps), then retries the same
// request with { jobId, signed authorization }. The provider verifies the job on-chain, runs the request, records
// the response's hash on-chain as the delivery, and returns it. Funds move to the provider only when the buyer
// approves (or the job's arbiter rules); a failed request is refunded automatically.

import { getAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import type { TaskTermsV1 } from './terms.ts';

export const X402_VERSION = 2;
export const ESCROW_SCHEME = 'agentsettle-escrow';
export const ESCROW_EXTRA_VERSION = 'agentsettle.x402.v1';
export const HEADER_REQUIRED = 'payment-required';
export const HEADER_SIGNATURE = 'payment-signature';
export const HEADER_RESPONSE = 'payment-response';
/** AgentSettle-specific result header: job id, status and evidence hash, so the buyer can review and approve. */
export const HEADER_JOB = 'x-agentsettle-job';
/** How fresh the buyer's authorization signature must be. */
export const AUTH_WINDOW_SECONDS = 300;

export interface ResourceInfo { url: string; description?: string; mimeType?: string; serviceName?: string }

export interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
  extensions?: Record<string, unknown>;
}

export interface PaymentPayload {
  x402Version: number;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  payload: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

export interface SettlementResponse {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
  amount?: string;
  errorReason?: string;
  errorMessage?: string;
}

/** What `extra` holds for an agentsettle-escrow entry. */
export interface EscrowExtra {
  agentsettle: typeof ESCROW_EXTRA_VERSION;
  escrow: Address;
  /** Arbiters the provider accepts; the buyer names one its owner has also allowed. */
  arbiters: Address[];
  terms: TaskTermsV1;
  termsHash: Hex;
  /** Relay that stores terms and deliverables so the job's parties and arbiter can read them. */
  relay?: string;
}

/** The scheme payload: which job pays, and proof that the job's buyer side sent this request. */
export interface EscrowPayload {
  jobId: string;
  signer: Address;
  issuedAt: number;
  signature: Hex;
}

/** Contents of the X-AgentSettle-Job header. */
export interface JobHeader {
  jobId: string;
  escrow: Address;
  network: string;
  status: 'Delivered' | 'Funded' | 'Refunded';
  evidenceHash?: Hex;
  deliveryTransaction?: Hex;
  relayStored?: boolean;
  message?: string;
}

export const caip2 = (chainId: number) => `eip155:${chainId}`;

/** Unicode-safe base64 JSON, as the x402 HTTP transport uses. */
export function encodeHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

export function decodeHeader<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try { return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as T; } catch { return null; }
}

/**
 * Canonical body text for hashing: a string body as-is; a parsed JSON body (e.g. from express.json()) with keys sorted
 * recursively, so the hash does not depend on how a framework re-serialises it.
 */
export function canonicalBody(body: unknown): string {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
    : v;
  return JSON.stringify(sort(body));
}

/** Binds a payment to one request: method, path with query, and body. The host is excluded (proxies rewrite it). */
export function requestHash(method: string, pathWithQuery: string, body: unknown): Hex {
  return keccak256(toBytes(`${method.toUpperCase()} ${pathWithQuery}\n${canonicalBody(body)}`)).toLowerCase() as Hex;
}

/** The message the buyer side signs to prove it, not someone who saw the job on-chain, is spending the job. */
export function escrowAuthMessage(chainId: number, escrow: Address, jobId: bigint | string, reqHash: Hex, issuedAt: number): string {
  return [
    'AgentSettle x402 escrow payment v1',
    `chain:${chainId}`,
    `escrow:${getAddress(escrow)}`,
    `job:${String(jobId)}`,
    `request:${reqHash.toLowerCase()}`,
    `issued:${issuedAt}`,
  ].join('\n');
}

export function isEscrowRequirement(r: PaymentRequirements): r is PaymentRequirements & { extra: EscrowExtra & Record<string, unknown> } {
  const x = r.extra as Partial<EscrowExtra> | undefined;
  return r.scheme === ESCROW_SCHEME && x?.agentsettle === ESCROW_EXTRA_VERSION && !!x.terms && !!x.termsHash && !!x.escrow;
}
