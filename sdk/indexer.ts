import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { decodeEventLog, getAddress, type Address, type Hex, type PublicClient } from 'viem';
import { agentEscrowAbi } from './artifacts.ts';
import { escrowEventsAbi } from './legacy.ts';
import { explorerTx, type NetworkConfig } from './networks.ts';
import { formatUsdcUnits, parseUsdcUnits } from './terms.ts';
import type { JobStatus } from './client.ts';

/**
 * Event-sourced view of the escrow. Ownership and job state are derived ONLY from chain logs, never from
 * request bodies. Logs deeper than `network.confirmations` are committed; shallower logs are re-fetched on every
 * poll so a shallow reorg replaces them. Committed logs can be checkpointed to a JSON file so restarts resume
 * instead of rescanning; a proper database is the next step.
 */

export type EventFinality = 'included' | 'confirmed';

export interface IndexedEvent {
  type: string;
  jobId: string;
  blockNumber: string;
  txHash: Hex;
  logIndex: number;
  from: Address | null;
  gasUsed: string | null;
  gasCostWei: string | null;
  finality: EventFinality;
  confirmations: number;
  explorerUrl: string | null;
  detail: Record<string, string>;
}

export interface IndexedJob {
  id: string;
  buyer: Address;
  provider: Address;
  agent: Address | null;
  arbiter: Address;
  amount: string;
  amountUnits: string;
  deadline: string;
  termsHash: Hex;
  clientRef: Hex;
  evidenceHash: Hex | null;
  status: JobStatus;
  /** True once the terminal (Paid/Refunded/Split) event has reached the confirmation threshold. */
  settled: boolean;
  /** Total paid to the provider so far (all released milestones), or null if nothing was released. */
  payout: string | null;
  fee: string | null;
  totalGasCostWei: string;
  /** Milestone amounts in order (one entry for a single payment) and how far the job has progressed. */
  milestones: { amount: string; evidenceHash: Hex | null; /** Settled: approved, or ruled on. */ released: boolean; /** v8: the arbiter's ruling on this milestone, if the job went on after it. */ rulingProviderShareBps?: number }[];
  milestonesPaid: number;
  /** Amount still held in escrow. */
  remaining: string;
  /** Returned to the buyer (refund or the buyer's part of a ruling), or null. */
  refunded: string | null;
  /** Paid to the arbiter for a ruling (v4), or null. */
  arbiterFee: string | null;
  /** How a dispute ended (v4): the provider's share in basis points, and whether it timed out without a ruling. */
  ruling: { providerShareBps: number; timedOut: boolean } | null;
  /** v6: payouts that could not be delivered (e.g. a blocklisted recipient) and are held as owed to that address. */
  deferred: { recipient: Address; amount: string }[];
  /** v7: non-default job options, or null for a standard job. */
  options: { marketplace: Address | null; commissionBps: number; requireApproval: boolean; arbiterTimeoutDays: number; timeoutProviderShareBps: number; approver: Address | null } | null;
  /** v7: paid to the marketplace so far, or null. */
  commission: string | null;
  events: IndexedEvent[];
}

interface RawLog { eventName: string; args: any; blockNumber: bigint; txHash: Hex; logIndex: number }
interface ReceiptInfo { from: Address; gasUsed: bigint; gasCostWei: bigint }

export interface IndexerOptions {
  /** Initial eth_getLogs block range. Steps down automatically (→100 →10) if the RPC refuses it. */
  blockRange?: bigint;
  /** Parallel eth_getLogs requests while catching up. */
  concurrency?: number;
  /** Max blocks scanned per poll(), so a long catch-up happens in visible, checkpointed steps. */
  maxBlocksPerPoll?: bigint;
  /** JSON file for persisting committed logs between restarts (optional). */
  checkpointFile?: string;
  /** Pace eth_getLogs to at most this many requests per second (hosted free tiers rate-limit). Unlimited if omitted. */
  requestsPerSecond?: number;
  /** Retries per request when the RPC says it is rate-limited (HTTP 429), with exponential backoff. */
  rateLimitRetries?: number;
  /** Base backoff delay in ms for rate-limit retries (doubles each attempt). */
  backoffMs?: number;
}

/** True when an RPC error means "slow down" rather than "this request is invalid". */
export function isRateLimited(e: unknown): boolean {
  for (let cur: any = e; cur; cur = cur.cause) {
    if (cur.status === 429 || cur.code === 429) return true;
    const text = `${cur.shortMessage ?? ''} ${cur.details ?? ''} ${cur.message ?? ''}`;
    if (/\b429\b|exceeded its compute units|rate limit|too many requests/i.test(text)) return true;
  }
  return false;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SyncStatus { syncing: boolean; startBlock: string; scannedThrough: string; head: string; percent: number; blockRange: string }

const STEP_DOWN = [500n, 100n, 10n]; // Alchemy's free tier allows only 10-block eth_getLogs ranges

const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? { $big: x.toString() } : x));
const fromJson = (s: string) => JSON.parse(s, (_k, x) => (x && typeof x === 'object' && '$big' in x ? BigInt(x.$big) : x));

export class EscrowIndexer {
  private committed: RawLog[] = [];
  private tentative: RawLog[] = [];
  private committedThrough: bigint;
  private readonly startBlock: bigint;
  private receipts = new Map<Hex, ReceiptInfo>();
  head = 0n;
  /** Number of eth_getLogs requests made (useful for tests and diagnostics). */
  logRequests = 0;
  /** Whether the most recent poll scanned all the way to the chain head (i.e. we are live, not catching up). */
  private reachedHead = false;
  private blockRange: bigint;
  private readonly concurrency: number;
  private readonly maxBlocksPerPoll: bigint;
  private readonly checkpointFile?: string;
  private readonly minIntervalMs: number;
  private readonly rateLimitRetries: number;
  private readonly backoffMs: number;
  private nextSlot = 0;
  /** Number of rate-limit (429) responses absorbed by backoff. */
  rateLimitHits = 0;
  private readonly publicClient: PublicClient;
  private readonly network: NetworkConfig;
  readonly escrow: Address;

  constructor(publicClient: PublicClient, network: NetworkConfig, escrow: Address, fromBlock: bigint, opts: IndexerOptions = {}) {
    this.publicClient = publicClient;
    this.network = network;
    this.escrow = escrow;
    this.startBlock = fromBlock;
    this.committedThrough = fromBlock - 1n;
    this.blockRange = opts.blockRange ?? STEP_DOWN[0];
    this.concurrency = Math.max(1, opts.concurrency ?? 4);
    this.maxBlocksPerPoll = opts.maxBlocksPerPoll ?? 5_000n;
    this.checkpointFile = opts.checkpointFile;
    this.minIntervalMs = opts.requestsPerSecond && opts.requestsPerSecond > 0 ? 1000 / opts.requestsPerSecond : 0;
    this.rateLimitRetries = opts.rateLimitRetries ?? 6;
    this.backoffMs = opts.backoffMs ?? 500;
    this.loadCheckpoint();
  }

  /** Waits for this request's turn so starts are spaced at least minIntervalMs apart across all workers. */
  private async pace() {
    if (!this.minIntervalMs) return;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.minIntervalMs;
    if (slot > now) await sleep(slot - now);
  }

  private loadCheckpoint() {
    if (!this.checkpointFile || !existsSync(this.checkpointFile)) return;
    try {
      const c = fromJson(readFileSync(this.checkpointFile, 'utf8'));
      // Only trust a checkpoint written for this exact chain + contract + start block.
      if (c.chainId !== this.network.chainId || getAddress(c.escrow) !== getAddress(this.escrow) || c.startBlock !== this.startBlock) return;
      this.committed = c.committed;
      this.committedThrough = c.committedThrough;
      this.blockRange = c.blockRange ?? this.blockRange;
      for (const [h, r] of c.receipts) this.receipts.set(h, r);
    } catch { /* corrupt checkpoint: rebuild from chain */ }
  }

  private saveCheckpoint() {
    if (!this.checkpointFile) return;
    mkdirSync(dirname(this.checkpointFile), { recursive: true });
    const tmp = `${this.checkpointFile}.tmp`;
    writeFileSync(tmp, toJson({
      version: 1, chainId: this.network.chainId, escrow: this.escrow, startBlock: this.startBlock,
      committedThrough: this.committedThrough, blockRange: this.blockRange, committed: this.committed,
      receipts: [...this.receipts].filter(([h]) => this.committed.some((l) => l.txHash === h)),
    }));
    renameSync(tmp, this.checkpointFile); // atomic replace
  }

  private async getLogsRange(start: bigint, end: bigint): Promise<RawLog[]> {
    let logs;
    for (let attempt = 0; ; attempt++) {
      await this.pace();
      this.logRequests++;
      try {
        logs = await this.publicClient.getLogs({ address: this.escrow, fromBlock: start, toBlock: end });
        break;
      } catch (e) {
        if (!isRateLimited(e) || attempt >= this.rateLimitRetries) throw e;
        this.rateLimitHits++;
        // Back off this request and push every worker's next slot out too, so the whole indexer slows down.
        const wait = this.backoffMs * 2 ** attempt;
        this.nextSlot = Math.max(this.nextSlot, Date.now() + wait);
        await sleep(wait);
      }
    }
    const out: RawLog[] = [];
    for (const log of logs) {
      try {
        const ev = decodeEventLog({ abi: escrowEventsAbi, data: log.data, topics: log.topics });
        if (!ev.args || !('id' in (ev.args as object))) continue; // policy/allowlist events are not job history
        out.push({ eventName: ev.eventName, args: ev.args, blockNumber: log.blockNumber!, txHash: log.transactionHash!, logIndex: log.logIndex! });
      } catch { /* unknown event: ignore */ }
    }
    return out;
  }

  /** Fetches [from, to] in chunks with bounded concurrency; steps the range down if the RPC refuses it. */
  private async fetch(from: bigint, to: bigint): Promise<RawLog[]> {
    for (;;) {
      const chunks: [bigint, bigint][] = [];
      for (let s = from; s <= to; s += this.blockRange) chunks.push([s, s + this.blockRange - 1n > to ? to : s + this.blockRange - 1n]);
      const results: RawLog[][] = new Array(chunks.length);
      let next = 0;
      let failure: unknown = null;
      const worker = async () => {
        while (failure === null && next < chunks.length) {
          const i = next++;
          try { results[i] = await this.getLogsRange(chunks[i][0], chunks[i][1]); } catch (e) { failure ??= e; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.concurrency, chunks.length) }, worker));
      if (failure === null) return results.flat().sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
      if (isRateLimited(failure)) throw failure; // persistent rate limiting is not a range problem
      const smaller = STEP_DOWN.find((r) => r < this.blockRange);
      if (smaller === undefined) throw failure; // already at the smallest range: a real error
      this.blockRange = smaller; // provider refused the range (e.g. Alchemy free tier): retry smaller
    }
  }

  async poll(): Promise<void> {
    const head = await this.publicClient.getBlockNumber({ cacheTime: 0 });
    this.head = head;
    const safe = head - BigInt(this.network.confirmations - 1); // block with exactly `confirmations` confs
    const from = this.committedThrough + 1n;
    if (from > head) { this.tentative = []; this.reachedHead = true; return; }
    const windowEnd = from + this.maxBlocksPerPoll - 1n;
    const to = windowEnd < head ? windowEnd : head;
    const logs = await this.fetch(from, to);
    const commitTo = safe < to ? safe : to;
    const nowCommitted = logs.filter((l) => l.blockNumber <= commitTo);
    // Unconfirmed logs only exist near the head; while catching up there are none.
    this.tentative = to === head ? logs.filter((l) => l.blockNumber > commitTo) : [];
    await Promise.all([...nowCommitted, ...this.tentative].map((l) => this.receipt(l.txHash)));
    this.committed.push(...nowCommitted);
    if (commitTo > this.committedThrough) this.committedThrough = commitTo;
    this.reachedHead = to === head;
    this.saveCheckpoint();
  }

  /** Polls repeatedly until caught up with the head (useful for scripts and tests). */
  async sync(maxPolls = 1_000): Promise<void> {
    for (let i = 0; i < maxPolls; i++) { await this.poll(); if (!this.status().syncing) return; }
  }

  status(): SyncStatus {
    // "Syncing" means the last scan stopped short of the head (catching up on history). Being a few blocks behind
    // between polls, or holding the newest blocks back until they are confirmed, is normal live operation.
    const total = this.head - this.startBlock + 1n;
    const done = this.committedThrough - this.startBlock + 1n;
    const syncing = !this.reachedHead;
    return {
      syncing, startBlock: String(this.startBlock), scannedThrough: String(this.committedThrough), head: String(this.head),
      percent: !syncing ? 100 : total > 0n ? Math.min(99, Number((done * 100n) / total)) : 0, blockRange: String(this.blockRange),
    };
  }

  private async receipt(hash: Hex) {
    const cached = this.receipts.get(hash);
    if (cached) return cached;
    let r;
    for (let attempt = 0; ; attempt++) {
      await this.pace();
      try { r = await this.publicClient.getTransactionReceipt({ hash }); break; }
      catch (e) {
        if (!isRateLimited(e) || attempt >= this.rateLimitRetries) throw e;
        this.rateLimitHits++;
        const wait = this.backoffMs * 2 ** attempt;
        this.nextSlot = Math.max(this.nextSlot, Date.now() + wait);
        await sleep(wait);
      }
    }
    const v = { from: getAddress(r.from), gasUsed: r.gasUsed, gasCostWei: r.gasUsed * r.effectiveGasPrice };
    this.receipts.set(hash, v);
    return v;
  }

  jobs(): IndexedJob[] {
    const map = new Map<string, IndexedJob>();
    // Payout/fee are running totals across released milestones; remaining = amount - released.
    const units = (v: string | null) => (v === null ? 0n : parseUsdcUnits(v));
    const addRelease = (job: IndexedJob, payout: bigint, fee: bigint) => {
      job.payout = formatUsdcUnits(units(job.payout) + payout);
      job.fee = formatUsdcUnits(units(job.fee) + fee);
      job.remaining = formatUsdcUnits(BigInt(job.amountUnits) - parseUsdcUnits(job.payout) - parseUsdcUnits(job.fee) - units(job.commission));
    };
    const addRefund = (job: IndexedJob, amount: bigint) => { if (amount > 0n || job.refunded !== null || job.status === 'Refunded') job.refunded = formatUsdcUnits(units(job.refunded) + amount); };
    const addArbiterFee = (job: IndexedJob, amount: bigint) => { if (amount > 0n) job.arbiterFee = formatUsdcUnits(units(job.arbiterFee) + amount); };
    const all = [...this.committed.map((l) => [l, true] as const), ...this.tentative.map((l) => [l, false] as const)];
    for (const [log, isCommitted] of all) {
      const id = String(log.args.id);
      const rc = this.receipts.get(log.txHash);
      const confs = Number(this.head - log.blockNumber + 1n);
      const ev: IndexedEvent = {
        type: log.eventName, jobId: id, blockNumber: String(log.blockNumber), txHash: log.txHash, logIndex: log.logIndex,
        from: rc?.from ?? null, gasUsed: rc ? String(rc.gasUsed) : null, gasCostWei: rc ? String(rc.gasCostWei) : null,
        finality: isCommitted ? 'confirmed' : 'included', confirmations: confs,
        explorerUrl: explorerTx(this.network, log.txHash), detail: {},
      };
      let job = map.get(id);
      switch (log.eventName) {
        case 'JobCreated': {
          const a = log.args;
          job = {
            id, buyer: a.buyer, provider: a.provider, agent: /^0x0+$/.test(a.agent) ? null : a.agent, arbiter: a.arbiter,
            amount: formatUsdcUnits(a.amount), amountUnits: String(a.amount), deadline: String(a.deadline),
            termsHash: a.termsHash, clientRef: a.clientRef, evidenceHash: null, status: 'Funded', settled: false,
            payout: null, fee: null, totalGasCostWei: '0', events: [],
            milestones: [{ amount: formatUsdcUnits(a.amount), evidenceHash: null, released: false }], milestonesPaid: 0,
            remaining: formatUsdcUnits(a.amount), refunded: null, arbiterFee: null, ruling: null, deferred: [], options: null, commission: null,
          };
          ev.detail = { amount: formatUsdcUnits(a.amount), viaAgent: job.agent ? 'yes' : 'no' };
          map.set(id, job);
          break;
        }
        case 'MilestonesSet':
          if (job) {
            job.milestones = (log.args.amounts as bigint[]).map((m) => ({ amount: formatUsdcUnits(m), evidenceHash: null, released: false }));
            ev.detail = { milestones: job.milestones.map((m) => m.amount).join(' + ') };
            if (job.milestones.length < 2) continue; // a single payment needs no separate row
          }
          break;
        case 'JobOptionsSet': {
          if (!job) break;
          const a = log.args;
          const market = /^0x0+$/.test(a.marketplace) ? null : getAddress(a.marketplace);
          job.options = {
            marketplace: market, commissionBps: Number(a.commissionBps), requireApproval: Boolean(a.requireApproval),
            arbiterTimeoutDays: Number(a.arbiterTimeout) / 86_400, timeoutProviderShareBps: Number(a.timeoutProviderShareBps),
            approver: !a.approver || /^0x0+$/.test(a.approver) ? null : getAddress(a.approver),
          };
          ev.detail = {
            ...(market ? { marketplace: market, commission: `${Number(a.commissionBps) / 100}%` } : {}),
            ...(job.options.approver ? { approver: job.options.approver } : {}),
            approval: a.requireApproval ? 'explicit approval required' : 'released if the buyer does not respond',
            ifNoRuling: `${Number(a.timeoutProviderShareBps) / 100}% to the provider after ${Number(a.arbiterTimeout) / 86_400} days`,
          };
          break;
        }
        case 'CommissionPaid': {
          if (!job) break;
          const paid = BigInt(log.args.amount);
          job.commission = formatUsdcUnits((job.commission === null ? 0n : parseUsdcUnits(job.commission)) + paid);
          // Follows the release it belongs to; a terminal event has already set remaining to 0.
          if (job.remaining !== '0') job.remaining = formatUsdcUnits(parseUsdcUnits(job.remaining) - paid);
          ev.detail = { marketplace: getAddress(log.args.marketplace), amount: formatUsdcUnits(paid) };
          break;
        }
        case 'EvidenceSubmitted': {
          if (!job) break;
          const m = Number(log.args.milestone ?? 0);
          job.status = 'Delivered'; job.evidenceHash = log.args.evidenceHash;
          if (job.milestones[m]) job.milestones[m].evidenceHash = log.args.evidenceHash;
          ev.detail = { evidenceHash: log.args.evidenceHash, ...(job.milestones.length > 1 ? { milestone: `${m + 1} of ${job.milestones.length}` } : {}) };
          break;
        }
        case 'MilestoneReleased': {
          if (!job) break;
          const m = Number(log.args.milestone);
          job.status = 'Funded';
          if (job.milestones[m]) job.milestones[m].released = true;
          job.milestonesPaid = m + 1;
          addRelease(job, log.args.providerPayout, log.args.protocolFee);
          ev.detail = { milestone: `${m + 1} of ${job.milestones.length}`, providerPayout: formatUsdcUnits(log.args.providerPayout), protocolFee: formatUsdcUnits(log.args.protocolFee) };
          break;
        }
        case 'DisputeOpened':
          if (job) { job.status = 'Disputed'; ev.detail = { by: log.args.by }; }
          break;
        case 'PaymentReleased':
          if (job) {
            job.status = 'Paid'; job.settled = isCommitted;
            for (const m of job.milestones) m.released = true;
            job.milestonesPaid = job.milestones.length;
            addRelease(job, log.args.providerPayout, log.args.protocolFee);
            job.remaining = '0';
            ev.detail = { providerPayout: formatUsdcUnits(log.args.providerPayout), protocolFee: formatUsdcUnits(log.args.protocolFee) };
          }
          break;
        case 'JobRefunded':
          if (job) { job.status = 'Refunded'; job.settled = isCommitted; job.remaining = '0'; addRefund(job, log.args.amount); ev.detail = { amount: formatUsdcUnits(log.args.amount) }; }
          break;
        case 'PaymentDeferred':
          // v6: the job still settled; this part waits in the escrow until the recipient can receive it.
          if (job) job.deferred.push({ recipient: getAddress(log.args.recipient), amount: formatUsdcUnits(log.args.amount) });
          ev.detail = { recipient: getAddress(log.args.recipient), amount: formatUsdcUnits(log.args.amount), reason: 'transfer failed; held as owed' };
          break;
        case 'ReleasedAfterReview':
          // The amounts follow in MilestoneReleased / PaymentReleased; this records why the money moved.
          ev.detail = { reason: 'the buyer did not respond within the review period', milestone: String(Number(log.args.milestone) + 1) };
          break;
        case 'MilestoneResolved': {
          // v8: the arbiter ruled on one milestone and the job goes on with the next.
          if (!job) break;
          const a = log.args;
          const m = Number(a.milestone);
          const share = Number(a.providerShareBps);
          const left = parseUsdcUnits(job.remaining) - a.providerPayout - a.protocolFee - a.buyerRefund - a.arbiterFee; // CommissionPaid follows
          job.status = 'Funded'; job.milestonesPaid = m + 1; job.deadline = String(a.deadline);
          if (job.milestones[m]) { job.milestones[m].released = true; job.milestones[m].rulingProviderShareBps = share; }
          if (a.providerPayout > 0n || a.protocolFee > 0n) addRelease(job, a.providerPayout, a.protocolFee);
          addRefund(job, a.buyerRefund);
          addArbiterFee(job, a.arbiterFee);
          job.remaining = formatUsdcUnits(left);
          ev.detail = {
            milestone: `${m + 1} of ${job.milestones.length}`, ruling: `${share / 100}% of this milestone to the provider; the job goes on`,
            providerPayout: formatUsdcUnits(a.providerPayout), protocolFee: formatUsdcUnits(a.protocolFee),
            buyerRefund: formatUsdcUnits(a.buyerRefund), ...(a.arbiterFee > 0n ? { arbiterFee: formatUsdcUnits(a.arbiterFee) } : {}),
          };
          break;
        }
        case 'DisputeResolved': {
          if (!job) break;
          const a = log.args;
          const share = Number(a.providerShareBps);
          // v8: a full payment for the disputed milestone that returns later ones is a split too.
          const paidInFull = share === 10_000 && a.buyerRefund === 0n;
          job.status = paidInFull ? 'Paid' : share === 0 ? 'Refunded' : 'Split';
          job.settled = isCommitted;
          if (paidInFull) { for (const m of job.milestones) m.released = true; job.milestonesPaid = job.milestones.length; }
          if (a.providerPayout > 0n || a.protocolFee > 0n) addRelease(job, a.providerPayout, a.protocolFee);
          if (a.buyerRefund > 0n) addRefund(job, a.buyerRefund);
          addArbiterFee(job, a.arbiterFee);
          job.ruling = { providerShareBps: share, timedOut: Boolean(a.timedOut) };
          job.remaining = '0';
          ev.detail = {
            ruling: a.timedOut ? `the arbiter did not rule in time: ${share / 100}% to the provider` : `${share / 100}% to the provider`,
            providerPayout: formatUsdcUnits(a.providerPayout), protocolFee: formatUsdcUnits(a.protocolFee),
            buyerRefund: formatUsdcUnits(a.buyerRefund), ...(a.arbiterFee > 0n ? { arbiterFee: formatUsdcUnits(a.arbiterFee) } : {}),
          };
          break;
        }
        default:
          continue; // policy events are not job events
      }
      if (job) {
        job.events.push(ev);
        if (rc) job.totalGasCostWei = String(BigInt(job.totalGasCostWei) + rc.gasCostWei);
      }
    }
    return [...map.values()].sort((a, b) => Number(BigInt(b.id) - BigInt(a.id)));
  }

  /** Cross-checks event-derived status against contract storage. Returns mismatching job ids (should be empty). */
  async reconcile(): Promise<string[]> {
    const { JOB_STATUS } = await import('./client.ts');
    const bad: string[] = [];
    for (const j of this.jobs()) {
      const onchain = await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'getJob', args: [BigInt(j.id)] });
      if (JOB_STATUS[onchain.status] !== j.status || onchain.amount !== BigInt(j.amountUnits)) bad.push(j.id);
    }
    return bad;
  }
}
