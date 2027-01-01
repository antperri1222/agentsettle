import { decodeEventLog, erc20Abi, getAddress, keccak256, toBytes, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import { agentEscrowAbi } from './artifacts.ts';
import { escrowEventsAbi } from './legacy.ts';
import { JOB_STATUS, type JobStatus } from './client.ts';
import type { NetworkConfig } from './networks.ts';
import { canonical, formatUsdcUnits } from './terms.ts';

/**
 * Settlement receipts: one machine-readable record of where a job's money went, that anyone can check.
 *
 * A receipt is rebuilt from transaction receipts read straight from the chain, never from an index or a server. An
 * index is only a hint about which transactions to read: a wrong, missing or invented hash makes the build fail, it
 * cannot change an amount. Every payout is checked twice, in the escrow's event and in the USDC transfer that moved
 * the money, and the whole history is checked against the job's current on-chain state.
 *
 * A finished job's receipt never changes, so rebuilding it gives the same bytes and the same receiptHash.
 */
export const RECEIPT_SCHEMA = 'agentsettle.receipt.v1';

export type ReceiptRole = 'provider' | 'marketplace' | 'treasury' | 'arbiter' | 'buyer';
export interface ReceiptPayment {
  role: ReceiptRole;
  to: Address;
  amount: string;
  /** true: the transfer failed (e.g. the issuer blocked the address), so the escrow recorded it as owed to `to`. */
  deferred: boolean;
}
export interface ReceiptEntry {
  type: 'funded' | 'delivered' | 'milestone_released' | 'released' | 'dispute_opened' | 'dispute_settled' | 'milestone_settled' | 'refunded';
  at: string;
  block: string;
  tx: Hex;
  logIndex: number;
  /** 1-based milestone this entry is about, where that applies. */
  milestone?: number;
  /** funded: the amount locked. */
  amount?: string;
  evidenceHash?: Hex;
  by?: Address;
  /** true when a release happened because the review period ended without an answer. */
  afterReviewPeriod?: boolean;
  /**
   * dispute_settled (the job ended) and milestone_settled (v8: it went on): the provider's share after the arbiter's fee,
   * and whether the arbiter never ruled. From contract v8 the share is of `milestone` only, and a refund on
   * dispute_settled includes any later milestones. Before v8 it was of everything still held.
   */
  ruling?: { providerSharePercent: string; timedOut: boolean };
  payments?: ReceiptPayment[];
}
export interface SettlementReceipt {
  schema: typeof RECEIPT_SCHEMA;
  network: string;
  chainId: number;
  escrow: Address;
  token: Address;
  currency: 'USDC';
  jobId: string;
  status: JobStatus;
  /** true once the job is finished: this receipt can no longer change. */
  final: boolean;
  /** The buyer's order reference (hash of its idempotency key) and the hash of the agreed terms. */
  clientRef: Hex;
  termsHash: Hex;
  parties: { buyer: Address; buyerAgent: Address | null; provider: Address; arbiter: Address; marketplace: Address | null; treasury: Address; /** v8: only present if the job names one. */ approver?: Address };
  amount: string;
  milestones: string[];
  commissionPercent: string;
  entries: ReceiptEntry[];
  totals: {
    providerNet: string;
    marketplaceCommission: string;
    protocolFee: string;
    arbiterFee: string;
    buyerRefund: string;
    stillInEscrow: string;
    /** Part of the amounts above that could not be sent and is held for its recipient. */
    deferred: string;
  };
  receiptHash: Hex;
}

export class ReceiptError extends Error {
  constructor(message: string) { super(message); this.name = 'ReceiptError'; }
}

export interface ReceiptSource {
  publicClient: PublicClient;
  network: NetworkConfig;
  /** The escrow contract YOU trust. Never take this from a receipt someone sent you: a fake contract can emit anything. */
  escrow: Address;
  /** Expected USDC address; defaults to the network's verified one. */
  token?: Address;
}

const pct = (bps: number) => String(bps / 100);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Builds a job's receipt from the transactions in `txHashes` (order and duplicates don't matter). Throws ReceiptError if anything doesn't add up. */
export async function buildReceipt(src: ReceiptSource, jobId: bigint, txHashes: Hex[]): Promise<SettlementReceipt> {
  const { publicClient: pub, network } = src;
  const escrow = getAddress(src.escrow);
  const read = <T>(functionName: string, args: unknown[] = []) => pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName, args } as any) as Promise<T>;
  if (await pub.getChainId() !== network.chainId) throw new ReceiptError(`The RPC is not on ${network.label}`);
  const token = getAddress(await read<Address>('usdc'));
  const expected = src.token ?? network.usdcAddress;
  if (expected && !same(expected, token)) throw new ReceiptError(`Escrow ${escrow} does not pay in the verified USDC`);
  const treasury = getAddress(await read<Address>('treasury'));
  const version = Number(await read<number>('VERSION'));

  // 1. Read each transaction from the chain and keep only this escrow's events for this job.
  const hashes = [...new Set(txHashes.map((h) => h.toLowerCase() as Hex))];
  if (!hashes.length) throw new ReceiptError(`No transactions given for job ${jobId}`);
  const head = await pub.getBlockNumber({ cacheTime: 0 }); // viem caches this for seconds, which would hide a payment just made
  type Ev = { name: string; args: any; tx: Hex; block: bigint; logIndex: number };
  const events: Ev[] = [];
  const transfers = new Map<Hex, { from: Address; to: Address; value: bigint }[]>();
  for (const hash of hashes) {
    const r = await pub.getTransactionReceipt({ hash }).catch(() => { throw new ReceiptError(`Transaction ${hash} was not found on ${network.label}`); });
    if (r.status !== 'success') throw new ReceiptError(`Transaction ${hash} failed on-chain`);
    if (head - r.blockNumber + 1n < BigInt(network.confirmations)) throw new ReceiptError(`Transaction ${hash} is not confirmed yet; try again in a few seconds`);
    const moved: { from: Address; to: Address; value: bigint }[] = [];
    let mine = 0;
    for (const log of r.logs) {
      if (same(log.address, token)) {
        try {
          const t = decodeEventLog({ abi: erc20Abi, data: log.data, topics: log.topics });
          if (t.eventName === 'Transfer') moved.push(t.args);
        } catch { /* some other token event */ }
      } else if (same(log.address, escrow)) {
        let ev;
        try { ev = decodeEventLog({ abi: escrowEventsAbi, data: log.data, topics: log.topics }); } catch { continue; }
        if ((ev.args as any)?.id !== jobId) continue;
        events.push({ name: ev.eventName, args: ev.args, tx: hash, block: r.blockNumber, logIndex: log.logIndex! });
        mine++;
      }
    }
    if (!mine) throw new ReceiptError(`Transaction ${hash} has nothing to do with job ${jobId} on this escrow`);
    transfers.set(hash, moved);
  }
  events.sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));

  // 2. Every payment must be backed by a real USDC transfer, or by the contract's own record that it is owed.
  const take = (tx: Hex, from: Address, to: Address, value: bigint) => {
    const list = transfers.get(tx)!;
    const i = list.findIndex((t) => same(t.from, from) && same(t.to, to) && t.value === value);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  };
  const deferrals = events.filter((e) => e.name === 'PaymentDeferred');
  let deferred = 0n;
  const pay = (tx: Hex, role: ReceiptRole, to: Address, value: bigint): ReceiptPayment[] => {
    if (value === 0n) return [];
    const d = deferrals.findIndex((e) => e.tx === tx && same(e.args.recipient, to) && e.args.amount === value);
    if (d >= 0) { deferrals.splice(d, 1); deferred += value; }
    else if (!take(tx, escrow, to, value)) throw new ReceiptError(`No USDC transfer of ${formatUsdcUnits(value)} to the ${role} in ${tx}`);
    return [{ role, to: getAddress(to), amount: formatUsdcUnits(value), deferred: d >= 0 }];
  };

  // 3. Replay the job. A step that isn't possible from the state before it means a transaction is missing.
  const times = new Map<bigint, string>();
  const timeOf = async (block: bigint) => {
    if (!times.has(block)) times.set(block, new Date(Number((await pub.getBlock({ blockNumber: block })).timestamp) * 1000).toISOString());
    return times.get(block)!;
  };
  let status = 'None' as JobStatus;
  let created: any = null;
  let milestones: bigint[] = [];
  let released = 0;
  let lastEvidence: Hex | null = null;
  let commissionBps = 0;
  let marketplace: Address | null = null;
  let approver: Address | null = null;
  const total = { provider: 0n, marketplace: 0n, treasury: 0n, arbiter: 0n, buyer: 0n };
  const entries: ReceiptEntry[] = [];
  const need = (e: Ev, ...from: JobStatus[]) => {
    if (!from.includes(status)) throw new ReceiptError(`History is incomplete: ${e.name} in ${e.tx} cannot follow a job that is ${status}. A transaction is missing.`);
  };
  const commissionIn = (e: Ev): bigint => {
    // Emitted in the same transaction, after the payout it belongs to and before the next payout of this job.
    const i = events.indexOf(e);
    for (const x of events.slice(i + 1)) {
      if (x.tx !== e.tx || ['MilestoneReleased', 'PaymentReleased', 'DisputeResolved', 'MilestoneResolved'].includes(x.name)) return 0n;
      if (x.name === 'CommissionPaid') {
        if (!marketplace || !same(x.args.marketplace, marketplace)) throw new ReceiptError(`Commission in ${e.tx} went to an address that is not the job's marketplace`);
        return x.args.amount;
      }
    }
    return 0n;
  };
  let afterReview: string | null = null;
  for (const e of events) {
    const a = e.args;
    const base = { at: await timeOf(e.block), block: String(e.block), tx: e.tx, logIndex: e.logIndex };
    switch (e.name) {
      case 'JobCreated':
        need(e, 'None');
        created = a; milestones = [a.amount]; status = 'Funded';
        if (!take(e.tx, a.buyer, escrow, a.amount)) throw new ReceiptError(`No USDC transfer into escrow for job ${jobId} in ${e.tx}`);
        entries.push({ type: 'funded', ...base, amount: formatUsdcUnits(a.amount), by: getAddress(a.agent === zeroAddress ? a.buyer : a.agent) });
        break;
      case 'MilestonesSet': milestones = [...a.amounts]; break;
      case 'JobOptionsSet': commissionBps = Number(a.commissionBps); marketplace = a.marketplace === zeroAddress ? null : getAddress(a.marketplace); approver = !a.approver || a.approver === zeroAddress ? null : getAddress(a.approver); break;
      case 'EvidenceSubmitted':
        need(e, 'Funded');
        status = 'Delivered'; lastEvidence = a.evidenceHash;
        entries.push({ type: 'delivered', ...base, milestone: Number(a.milestone) + 1, evidenceHash: a.evidenceHash });
        break;
      case 'ReleasedAfterReview': afterReview = e.tx; break;
      case 'MilestoneReleased':
      case 'PaymentReleased': {
        need(e, 'Delivered');
        const last = e.name === 'PaymentReleased';
        const commission = commissionIn(e);
        released++;
        if (last !== (released === milestones.length)) throw new ReceiptError(`Unexpected ${e.name} for milestone ${released} of ${milestones.length}`);
        if (a.providerPayout + a.protocolFee + commission !== milestones[released - 1]) throw new ReceiptError(`Milestone ${released} does not add up in ${e.tx}`);
        status = last ? 'Paid' : 'Funded';
        total.provider += a.providerPayout; total.treasury += a.protocolFee; total.marketplace += commission;
        entries.push({
          type: last ? 'released' : 'milestone_released', ...base, milestone: released, by: getAddress(a.by),
          ...(afterReview === e.tx ? { afterReviewPeriod: true } : {}),
          payments: [...pay(e.tx, 'provider', created.provider, a.providerPayout), ...pay(e.tx, 'treasury', treasury, a.protocolFee), ...(commission ? pay(e.tx, 'marketplace', marketplace!, commission) : [])],
        });
        afterReview = null;
        break;
      }
      case 'DisputeOpened':
        need(e, 'Funded', 'Delivered');
        status = 'Disputed';
        entries.push({ type: 'dispute_opened', ...base, milestone: released + 1, by: getAddress(a.by) });
        break;
      case 'DisputeResolved':
      case 'MilestoneResolved': {
        need(e, 'Disputed');
        const goesOn = e.name === 'MilestoneResolved';
        const share = Number(a.providerShareBps);
        const commission = commissionIn(e);
        // v8: paying the disputed milestone in full while returning later ones is a split too.
        status = goesOn ? 'Funded' : share === 10_000 && a.buyerRefund === 0n ? 'Paid' : share === 0 ? 'Refunded' : 'Split';
        total.provider += a.providerPayout; total.treasury += a.protocolFee; total.marketplace += commission; total.buyer += a.buyerRefund; total.arbiter += a.arbiterFee;
        entries.push({
          type: goesOn ? 'milestone_settled' : 'dispute_settled', ...base, ...(version >= 8 ? { milestone: released + 1 } : {}),
          by: getAddress(goesOn ? created.arbiter : a.by), ruling: { providerSharePercent: pct(share), timedOut: Boolean(a.timedOut) },
          payments: [
            ...pay(e.tx, 'provider', created.provider, a.providerPayout), ...pay(e.tx, 'treasury', treasury, a.protocolFee),
            ...(commission ? pay(e.tx, 'marketplace', marketplace!, commission) : []),
            ...pay(e.tx, 'buyer', created.buyer, a.buyerRefund), ...pay(e.tx, 'arbiter', created.arbiter, a.arbiterFee),
          ],
        });
        if (goesOn) {
          if (Number(a.milestone) !== released || a.providerPayout + a.protocolFee + commission + a.buyerRefund + a.arbiterFee !== milestones[released]) throw new ReceiptError(`The ruling on milestone ${released + 1} does not add up in ${e.tx}`);
          released++;
        }
        break;
      }
      case 'JobRefunded':
        need(e, 'Funded', 'Delivered');
        status = 'Refunded'; total.buyer += a.amount;
        entries.push({ type: 'refunded', ...base, by: getAddress(a.by), payments: pay(e.tx, 'buyer', created.buyer, a.amount) });
        break;
      case 'CommissionPaid': case 'PaymentDeferred': break; // counted with the payout they belong to
      default: throw new ReceiptError(`Unknown event ${e.name} in ${e.tx}`);
    }
  }
  if (!created) throw new ReceiptError(`History is incomplete: the transaction that funded job ${jobId} is missing`);
  if (deferrals.length) throw new ReceiptError(`An owed payout in ${deferrals[0].tx} does not match any payment`);

  // 4. The replay must land exactly where the contract says the job is now.
  const job = await read<any>('getJob', [jobId]);
  const onchain = JOB_STATUS[job.status];
  if (onchain !== status) throw new ReceiptError(`History is incomplete: the job is ${onchain} on-chain, but these transactions end at ${status}`);
  if (job.amount !== created.amount || !same(job.provider, created.provider) || !same(job.buyer, created.buyer)) throw new ReceiptError('The job on-chain does not match its funding transaction');
  if (lastEvidence !== null ? !same(job.evidenceHash, lastEvidence) : !/^0x0+$/.test(job.evidenceHash)) throw new ReceiptError('History is incomplete: a delivery is missing');
  if (milestones.reduce((x, y) => x + y, 0n) !== created.amount) throw new ReceiptError('Milestones do not add up to the job amount');
  const final = status === 'Paid' || status === 'Refunded' || status === 'Split';
  const held = created.amount - total.provider - total.marketplace - total.treasury - total.arbiter - total.buyer;
  if (final ? held !== 0n : held !== BigInt(job.amount) - BigInt(job.released)) throw new ReceiptError('The payments do not add up to the job amount');

  const body = {
    schema: RECEIPT_SCHEMA as typeof RECEIPT_SCHEMA, network: network.name, chainId: network.chainId, escrow, token, currency: 'USDC' as const,
    jobId: String(jobId), status, final, clientRef: created.clientRef as Hex, termsHash: created.termsHash as Hex,
    parties: {
      buyer: getAddress(created.buyer), buyerAgent: created.agent === zeroAddress ? null : getAddress(created.agent),
      provider: getAddress(created.provider), arbiter: getAddress(created.arbiter), marketplace, treasury, ...(approver ? { approver } : {}),
    },
    amount: formatUsdcUnits(created.amount), milestones: milestones.map(formatUsdcUnits), commissionPercent: pct(commissionBps), entries,
    totals: {
      providerNet: formatUsdcUnits(total.provider), marketplaceCommission: formatUsdcUnits(total.marketplace), protocolFee: formatUsdcUnits(total.treasury),
      arbiterFee: formatUsdcUnits(total.arbiter), buyerRefund: formatUsdcUnits(total.buyer), stillInEscrow: formatUsdcUnits(held), deferred: formatUsdcUnits(deferred),
    },
  };
  return { ...body, receiptHash: hashReceipt(body) };
}

/** keccak256 of the receipt's canonical JSON without its own hash. Identifies a receipt; it does not prove it. */
export function hashReceipt(receipt: Omit<SettlementReceipt, 'receiptHash'> | SettlementReceipt): Hex {
  const { receiptHash: _, ...body } = receipt as SettlementReceipt;
  return keccak256(toBytes(canonical(body)));
}

/**
 * Checks a receipt someone gave you by rebuilding it from the chain. `src.escrow` must be the escrow you trust.
 * Returns the freshly built receipt; throws ReceiptError if the given one differs in any way.
 */
export async function verifyReceipt(src: ReceiptSource, given: SettlementReceipt): Promise<SettlementReceipt> {
  if (given?.schema !== RECEIPT_SCHEMA) throw new ReceiptError(`Not an ${RECEIPT_SCHEMA} receipt`);
  if (given.chainId !== src.network.chainId) throw new ReceiptError(`This receipt is for chain ${given.chainId}, not ${src.network.label}`);
  if (!same(String(given.escrow), src.escrow)) throw new ReceiptError(`This receipt is from contract ${given.escrow}, not the AgentSettle escrow ${src.escrow}`);
  if (!/^\d{1,30}$/.test(String(given.jobId)) || !Array.isArray(given.entries) || given.entries.length > 200) throw new ReceiptError('Malformed receipt');
  const hashes = given.entries.map((e) => e?.tx);
  if (!hashes.every((h) => /^0x[0-9a-fA-F]{64}$/.test(String(h)))) throw new ReceiptError('Malformed receipt');
  const fresh = await buildReceipt(src, BigInt(given.jobId), hashes).catch((e) => {
    if (e instanceof ReceiptError && given.final !== true) throw new ReceiptError(`${e.message} This receipt was made while the job was still open, so it may just be out of date; ask for a new one.`);
    throw e;
  });
  let text: string;
  try { text = canonical(given); } catch { throw new ReceiptError('Malformed receipt'); }
  if (text === canonical(fresh)) return fresh;
  const changed = Object.keys({ ...fresh, ...given }).filter((k) => canonical((fresh as any)[k] ?? null) !== canonical((given as any)[k] ?? null));
  throw new ReceiptError(`The receipt does not match the chain (different: ${changed.filter((k) => k !== 'receiptHash').join(', ') || 'receiptHash'})`);
}

const CSV_COLUMNS = ['job_id', 'date', 'type', 'milestone', 'direction', 'role', 'address', 'amount_usdc', 'deferred', 'tx', 'escrow', 'chain_id', 'client_ref'] as const;

/** One row per movement of money, for bookkeeping. */
export function receiptCsv(r: SettlementReceipt): string {
  const rows: (string | number)[][] = [];
  for (const e of r.entries) {
    const tail = [e.tx, r.escrow, r.chainId, r.clientRef];
    if (e.type === 'funded') rows.push([r.jobId, e.at, e.type, '', 'in', 'buyer', r.parties.buyer, e.amount!, 'no', ...tail]);
    for (const p of e.payments ?? []) rows.push([r.jobId, e.at, e.type, e.milestone ?? '', 'out', p.role, p.to, p.amount, p.deferred ? 'yes' : 'no', ...tail]);
  }
  return [CSV_COLUMNS.join(','), ...rows.map((x) => x.join(','))].join('\n') + '\n';
}

/** Asks a relay which transactions belong to a job. The answer is only a hint: buildReceipt checks each one on-chain. */
export async function txHashesFromRelay(relayUrl: string, escrow: Address, jobId: bigint): Promise<Hex[]> {
  const res = await fetch(`${relayUrl.replace(/\/+$/, '')}/v1/index`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new ReceiptError(`The relay's job index is not available (${res.status})`);
  const idx = await res.json() as { escrow: string; sync?: { syncing: boolean }; jobs: { id: string; events: { txHash: Hex }[] }[] };
  if (!same(idx.escrow, escrow)) throw new ReceiptError(`The relay indexes ${idx.escrow}, not ${escrow}`);
  const job = idx.jobs.find((j) => j.id === String(jobId));
  if (!job) throw new ReceiptError(`Job ${jobId} is not in the relay's index${idx.sync?.syncing ? ', which is still catching up' : ''}`);
  return job.events.map((e) => e.txHash);
}
