// Provider side of the agentsettle-escrow x402 scheme: a Connect/Express-style middleware.
//
//   app.use(agentSettleX402({ client, relay, arbiters, routes, delegate: paymentMiddleware(...) }))
//
// - Unpaid request to a configured route → 402 whose PAYMENT-REQUIRED lists the escrow option. With `delegate`
//   (e.g. Coinbase's @x402/express middleware for "exact"), the delegate's own 402 is passed through with the escrow
//   option added to its accepts[], so one endpoint offers both instant payment and escrow.
// - Request paying with another scheme → handed to the delegate unchanged.
// - Request paying with agentsettle-escrow → job verified on-chain, route runs, its response body's hash is recorded
//   on-chain as the delivery, then the response is sent. If the route fails (status >= 400), the job is refunded.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { getAddress, recoverMessageAddress, type Address, type Hex } from 'viem';
import type { AgentSettleClient } from './client.ts';
import { DEFAULT_JOB_OPTIONS } from './client.ts';
import type { RelayClient } from './relay.ts';
import { canonicalTerms, formatUsdcUnits, hashEvidence, hashTerms, parseUsdcUnits, type TaskTermsV1 } from './terms.ts';
import {
  AUTH_WINDOW_SECONDS, ESCROW_EXTRA_VERSION, ESCROW_SCHEME, HEADER_JOB, HEADER_REQUIRED, HEADER_RESPONSE, HEADER_SIGNATURE,
  X402_VERSION, caip2, decodeHeader, encodeHeader, escrowAuthMessage, requestHash,
  type EscrowExtra, type EscrowPayload, type JobHeader, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettlementResponse,
} from './x402.ts';

type Next = (err?: unknown) => void;
export type Middleware = (req: IncomingMessage, res: ServerResponse, next: Next) => unknown;

export interface EscrowRoute {
  /** Price in USDC, as a decimal string ("0.50"). */
  price: string;
  description: string;
  acceptanceCriteria: string[];
  /** Time the provider has to deliver after the job is funded; becomes the job's deadline. Default 600 s. */
  maxTimeoutSeconds?: number;
  /** A job with less than this much time left before its deadline is refused. Default 60 s. */
  minWorkSeconds?: number;
  mimeType?: string;
}

export interface AgentSettleX402Options {
  /** AgentSettleClient connected with the PROVIDER's wallet (it records deliveries and refunds). */
  client: AgentSettleClient;
  /** Stores deliverables so the buyer, the arbiter and the dashboard can read them. Strongly recommended. */
  relay?: RelayClient;
  /** Arbiters you accept for disputes on these jobs (at least one). */
  arbiters: Address[];
  /** "METHOD /path" → route config. The query string is not part of the match (it is part of the paid request). */
  routes: Record<string, EscrowRoute>;
  /** Middleware for other schemes, typically Coinbase's @x402/express paymentMiddleware for "exact". */
  delegate?: Middleware;
  /** Refund the job when the route answers with an error status. Default true. */
  refundOnError?: boolean;
  /** Base URL used in the 402's resource.url (default: derived from the Host header). */
  publicBaseUrl?: string;
  log?: (msg: string) => void;
  /** Clock override for tests (unix seconds). */
  now?: () => number;
}

export interface EscrowPaidRequest { jobId: bigint; buyer: Address; agent: Address | null; amountUnits: bigint }

class Reject extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) { super(message); this.reason = reason; }
}

function pathOf(req: IncomingMessage): string {
  return (req as { originalUrl?: string }).originalUrl ?? req.url ?? '/';
}

async function readBody(req: IncomingMessage): Promise<void> {
  const r = req as IncomingMessage & { body?: unknown };
  if (r.body !== undefined || req.method === 'GET' || req.method === 'HEAD' || req.readableEnded) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1024 * 1024) throw new Reject('invalid_payload', 'Request body larger than 1 MB');
    chunks.push(c as Buffer);
  }
  r.body = Buffer.concat(chunks).toString('utf8');
}

export function agentSettleX402(o: AgentSettleX402Options): Middleware {
  if (!o.arbiters.length) throw new Error('agentSettleX402: name at least one arbiter you accept');
  const provider = o.client.account;
  const chainId = o.client.network.chainId;
  const network = caip2(chainId);
  const arbiters = o.arbiters.map((a) => getAddress(a));
  const arbiterSet = new Set(arbiters);
  const refundOnError = o.refundOnError ?? true;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? (() => {});
  const inFlight = new Set<string>();
  const routes = new Map(Object.entries(o.routes).map(([k, r]) => {
    const [method, path] = k.trim().split(/\s+/);
    if (!method || !path?.startsWith('/')) throw new Error(`agentSettleX402: route key must look like "POST /path", got "${k}"`);
    return [`${method.toUpperCase()} ${path}`, { ...r, units: parseUsdcUnits(r.price) }] as const;
  }));

  const termsFor = (route: EscrowRoute & { units: bigint }, method: string, path: string, reqHash: Hex, deadline: number): TaskTermsV1 => ({
    version: 'agentsettle.terms.v1', chainId, escrow: o.client.escrow, provider, amountUnits: String(route.units), deadline,
    description: route.description, acceptanceCriteria: route.acceptanceCriteria, x402: { method, path, requestHash: reqHash },
  });

  const requirement = (route: EscrowRoute & { units: bigint }, method: string, path: string, reqHash: Hex): PaymentRequirements => {
    const maxTimeoutSeconds = route.maxTimeoutSeconds ?? 600;
    const terms = termsFor(route, method, path, reqHash, now() + maxTimeoutSeconds);
    const extra: EscrowExtra = {
      agentsettle: ESCROW_EXTRA_VERSION, escrow: o.client.escrow, arbiters, terms, termsHash: hashTerms(terms),
      ...(o.relay ? { relay: o.relay.url } : {}),
    };
    return { scheme: ESCROW_SCHEME, network, amount: String(route.units), asset: o.client.token, payTo: provider, maxTimeoutSeconds, extra: extra as unknown as Record<string, unknown> };
  };

  const resourceInfo = (req: IncomingMessage, route: EscrowRoute) => ({
    url: `${o.publicBaseUrl?.replace(/\/+$/, '') ?? `http://${req.headers.host ?? 'localhost'}`}${pathOf(req)}`,
    description: route.description, mimeType: route.mimeType ?? 'application/json',
  });

  const send402 = (res: ServerResponse, body: PaymentRequired) => {
    res.statusCode = 402;
    res.setHeader('content-type', 'application/json');
    res.setHeader(HEADER_REQUIRED, encodeHeader(body));
    res.end(JSON.stringify(body));
  };

  /** Adds the escrow option to a 402 written by the delegate (whatever writes it). */
  const mergeInto402 = (res: ServerResponse, entry: PaymentRequirements) => {
    const orig = res.writeHead.bind(res) as (...a: unknown[]) => ServerResponse;
    (res as { writeHead: unknown }).writeHead = (status: number, ...rest: unknown[]) => {
      if (status === 402) {
        const hdrObj = rest.find((x) => x && typeof x === 'object' && !Array.isArray(x)) as Record<string, string> | undefined;
        const key = hdrObj && Object.keys(hdrObj).find((k) => k.toLowerCase() === HEADER_REQUIRED);
        const current = key ? hdrObj![key] : res.getHeader(HEADER_REQUIRED);
        const pr = decodeHeader<PaymentRequired>(typeof current === 'string' ? current : undefined);
        if (pr && Array.isArray(pr.accepts) && !pr.accepts.some((a) => a.scheme === ESCROW_SCHEME)) {
          pr.accepts.push(entry);
          if (key) hdrObj![key] = encodeHeader(pr); else res.setHeader(HEADER_REQUIRED, encodeHeader(pr));
        }
      }
      return orig(status, ...rest);
    };
  };

  async function verify(req: IncomingMessage, route: EscrowRoute & { units: bigint }, method: string, path: string, reqHash: Hex, pp: PaymentPayload): Promise<EscrowPaidRequest> {
    if (pp.x402Version !== X402_VERSION) throw new Reject('invalid_x402_version', `x402Version must be ${X402_VERSION}`);
    const acc = pp.accepted;
    if (acc?.network !== network) throw new Reject('invalid_network', `This endpoint takes escrow on ${network}`);
    const extra = acc.extra as Partial<EscrowExtra> | undefined;
    const terms = extra?.terms;
    if (!terms || typeof terms.deadline !== 'number') throw new Reject('invalid_payment_requirements', 'accepted.extra.terms is missing');
    // The accepted terms must be exactly what this route charges for THIS request, apart from the deadline we issued.
    const expected = termsFor(route, method, path, reqHash, terms.deadline);
    let given: string;
    try { given = canonicalTerms(terms); } catch (e) { throw new Reject('invalid_payment_requirements', `Terms invalid: ${(e as Error).message}`); }
    if (given !== canonicalTerms(expected)) throw new Reject('invalid_payment_requirements', 'The terms do not match this route\'s price and description for this exact request (method, path and body)');
    const t = now();
    if (terms.deadline > t + (route.maxTimeoutSeconds ?? 600) + 120) throw new Reject('invalid_payment_requirements', 'Deadline is later than this endpoint offers');

    const p = pp.payload as Partial<EscrowPayload>;
    if (!p || typeof p.jobId !== 'string' || !/^\d{1,30}$/.test(p.jobId) || typeof p.signature !== 'string' || typeof p.issuedAt !== 'number' || typeof p.signer !== 'string') {
      throw new Reject('invalid_payload', 'payload must be { jobId, signer, issuedAt, signature }');
    }
    const jobId = BigInt(p.jobId);
    const job = await o.client.getJob(jobId);
    if (job.status !== 'Funded') throw new Reject('invalid_transaction_state', `Job #${jobId} is ${job.status}, not Funded (each job pays for one request)`);
    if (job.provider !== provider) throw new Reject('invalid_payment_requirements', `Job #${jobId} pays ${job.provider}, not this provider`);
    if (job.amount !== route.units) throw new Reject('invalid_payment_requirements', `Job #${jobId} holds ${formatUsdcUnits(job.amount)} USDC; this request costs ${route.price}`);
    if (job.termsHash.toLowerCase() !== hashTerms(terms).toLowerCase()) throw new Reject('invalid_payment_requirements', `Job #${jobId} was funded for different terms`);
    if (job.milestoneCount !== 1) throw new Reject('invalid_payment_requirements', 'x402 escrow jobs are single-payment');
    if (Number(job.deadline) !== terms.deadline) throw new Reject('invalid_payment_requirements', 'Job deadline differs from the terms');
    if (!arbiterSet.has(getAddress(job.arbiter))) throw new Reject('invalid_payment_requirements', `Arbiter ${job.arbiter} is not one this provider accepts`);
    // v7 job options are the buyer's choice, so a provider that serves requests automatically must check them: a
    // commission would pay it less than the price, and the others would leave it worse off than the standard terms.
    const opt = job.options;
    if (opt.commissionBps !== 0 || opt.requireApproval || opt.timeoutProviderShareBps < DEFAULT_JOB_OPTIONS.timeoutProviderShareBps || opt.arbiterTimeout > DEFAULT_JOB_OPTIONS.arbiterTimeout) {
      throw new Reject('invalid_payment_requirements', `Job #${jobId} has custom options (commission, explicit approval or timeout terms); this endpoint accepts standard jobs only`);
    }
    if (terms.deadline - t < (route.minWorkSeconds ?? 60)) throw new Reject('invalid_payment_requirements', 'Too little time left before the job deadline');

    if (Math.abs(t - p.issuedAt) > AUTH_WINDOW_SECONDS) throw new Reject('invalid_payload', 'Authorization expired; sign again');
    let signer: Address;
    try {
      signer = await recoverMessageAddress({ message: escrowAuthMessage(chainId, o.client.escrow, jobId, reqHash, p.issuedAt), signature: p.signature as Hex });
    } catch { throw new Reject('invalid_payload', 'Bad authorization signature'); }
    const buyerSide = [job.buyer, job.agent].filter(Boolean).map((a) => getAddress(a!));
    if (signer !== getAddress(p.signer) || !buyerSide.includes(signer)) {
      throw new Reject('invalid_payload', `Authorization must be signed by job #${jobId}'s buyer or buyer agent`);
    }
    return { jobId, buyer: job.buyer, agent: job.agent, amountUnits: job.amount };
  }

  /** Holds the route's response, records the delivery on-chain, then sends it with the result headers. */
  function captureAndSettle(res: ServerResponse, paid: EscrowPaidRequest, done: () => void) {
    const chunks: Buffer[] = [];
    let held: { status?: number; headers?: Record<string, unknown> } = {};
    const origWriteHead = res.writeHead.bind(res) as (...a: unknown[]) => ServerResponse;
    const origWrite = res.write.bind(res) as (...a: unknown[]) => boolean;
    const origEnd = res.end.bind(res) as (...a: unknown[]) => ServerResponse;
    const toBuf = (c: unknown, enc?: unknown) => (Buffer.isBuffer(c) ? c : Buffer.from(c as string, typeof enc === 'string' ? (enc as BufferEncoding) : 'utf8'));
    (res as { writeHead: unknown }).writeHead = (status: number, ...rest: unknown[]) => {
      held.status = status;
      const h = rest.find((x) => x && typeof x === 'object');
      if (h) held.headers = Array.isArray(h) ? Object.fromEntries(h as [string, unknown][]) : (h as Record<string, unknown>);
      return res;
    };
    (res as { write: unknown }).write = (chunk: unknown, enc?: unknown, cb?: unknown) => {
      if (chunk != null) chunks.push(toBuf(chunk, enc));
      const f = typeof enc === 'function' ? enc : cb;
      if (typeof f === 'function') queueMicrotask(f as () => void);
      return true;
    };
    (res as { end: unknown }).end = (chunk?: unknown, enc?: unknown, cb?: unknown) => {
      if (chunk != null && typeof chunk !== 'function') chunks.push(toBuf(chunk, enc));
      const f = [chunk, enc, cb].find((x) => typeof x === 'function') as (() => void) | undefined;
      void finish().finally(() => { done(); f?.(); });
      return res;
    };

    async function finish() {
      res.writeHead = origWriteHead as typeof res.writeHead;
      res.write = origWrite as typeof res.write;
      const status = held.status ?? res.statusCode;
      for (const [k, v] of Object.entries(held.headers ?? {})) if (v !== undefined) res.setHeader(k, v as string);
      const body = Buffer.concat(chunks);
      const jobHeader: JobHeader = { jobId: String(paid.jobId), escrow: o.client.escrow, network, status: 'Funded' };
      const settle: SettlementResponse = { success: true, transaction: '', network, payer: paid.buyer, amount: String(paid.amountUnits) };
      let outStatus = status;
      let outBody: Buffer = body;
      try {
        if (status === 202) {
          jobHeader.message = 'Accepted; the provider will deliver later. Review and approve the job when it is delivered.';
        } else if (status >= 400) {
          if (refundOnError) {
            const r = await o.client.providerRefund(paid.jobId);
            jobHeader.status = 'Refunded';
            Object.assign(settle, { success: false, transaction: r.hash, errorReason: 'resource_failed_refunded', errorMessage: `The request failed (${status}); job #${paid.jobId} was refunded in full.` });
          } else {
            Object.assign(settle, { success: false, errorReason: 'resource_failed', errorMessage: `The request failed (${status}); job #${paid.jobId} is still funded.` });
          }
        } else {
          const evidenceHash = hashEvidence(new Uint8Array(body));
          let relayStored = false;
          if (o.relay) {
            const text = new TextDecoder('utf-8', { fatal: true });
            try { await o.relay.put(text.decode(body)); relayStored = true; } catch (e) { log(`x402: relay store failed for job #${paid.jobId}: ${(e as Error).message}`); }
          }
          const r = await o.client.deliver(paid.jobId, evidenceHash);
          Object.assign(jobHeader, { status: 'Delivered', evidenceHash, deliveryTransaction: r.hash, relayStored, message: 'Delivered. The buyer reviews this response and approves the job to release payment (or disputes it).' });
          settle.transaction = r.hash;
        }
      } catch (e) {
        log(`x402: recording job #${paid.jobId} failed: ${(e as Error).message}`);
        outStatus = 503;
        outBody = Buffer.from(JSON.stringify({ error: 'delivery_not_recorded', message: `The response could not be recorded on-chain for job #${paid.jobId} (${(e as Error).message}). The job is still funded; retry the same request, or reclaim the funds after the deadline.` }));
        res.setHeader('content-type', 'application/json');
        Object.assign(settle, { success: false, errorReason: 'unexpected_settle_error', errorMessage: (e as Error).message });
      }
      res.statusCode = outStatus;
      res.setHeader(HEADER_RESPONSE, encodeHeader(settle));
      res.setHeader(HEADER_JOB, JSON.stringify(jobHeader));
      res.setHeader('access-control-expose-headers', [HEADER_RESPONSE, HEADER_JOB, HEADER_REQUIRED].join(', '));
      res.removeHeader('content-length');
      origEnd(outBody);
    }
  }

  return async function agentSettleX402Middleware(req, res, next) {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = pathOf(req);
    const route = routes.get(`${method} ${path.split('?')[0]}`);
    if (!route) return o.delegate ? o.delegate(req, res, next) : next();
    try {
      const header = req.headers[HEADER_SIGNATURE] ?? req.headers['x-payment'];
      const pp = decodeHeader<PaymentPayload>(Array.isArray(header) ? header[0] : header);
      if (pp && pp.accepted?.scheme !== ESCROW_SCHEME) {
        // Another scheme (e.g. "exact"): not ours to judge.
        if (o.delegate) return o.delegate(req, res, next);
        throw new Reject('unsupported_scheme', `This endpoint accepts ${ESCROW_SCHEME} only`);
      }
      await readBody(req);
      const reqHash = requestHash(method, path, (req as { body?: unknown }).body);
      const entry = () => requirement(route, method, path, reqHash);
      if (!pp) {
        if (o.delegate) {
          mergeInto402(res, entry());
          // If the delegate lets the request through unpaid, it does not protect this route: escrow still applies.
          return o.delegate(req, res, (err?: unknown) => err ? next(err) : send402(res, { x402Version: X402_VERSION, error: 'Payment required', resource: resourceInfo(req, route), accepts: [entry()] }));
        }
        return send402(res, { x402Version: X402_VERSION, error: 'Payment required', resource: resourceInfo(req, route), accepts: [entry()] });
      }
      const p = pp.payload as Partial<EscrowPayload> | undefined;
      const lockKey = String(p?.jobId ?? '');
      if (lockKey && inFlight.has(lockKey)) throw new Reject('invalid_transaction_state', `Job #${lockKey} is already being used by another request`);
      if (lockKey) inFlight.add(lockKey);
      let paid: EscrowPaidRequest;
      try { paid = await verify(req, route, method, path, reqHash, pp); } catch (e) { inFlight.delete(lockKey); throw e; }
      delete req.headers[HEADER_SIGNATURE];
      delete req.headers['x-payment'];
      (req as { agentsettle?: EscrowPaidRequest }).agentsettle = paid;
      log(`x402: job #${paid.jobId} verified for ${method} ${path}`);
      captureAndSettle(res, paid, () => inFlight.delete(lockKey));
      return next();
    } catch (e) {
      if (!(e instanceof Reject)) return next(e);
      const pr: PaymentRequired = { x402Version: X402_VERSION, error: `${e.reason}: ${e.message}`, resource: resourceInfo(req, route), accepts: [] };
      try {
        const reqHash = requestHash(method, path, (req as { body?: unknown }).body);
        pr.accepts.push(requirement(route, method, path, reqHash));
      } catch { /* body unreadable: no fresh offer */ }
      return send402(res, pr);
    }
  };
}
