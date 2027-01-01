import {
  BaseError,
  WaitForTransactionReceiptTimeoutError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeEventLog,
  getAddress,
  zeroAddress,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  formatEther,
} from 'viem';
import { agentEscrowAbi, mockUsdcAbi } from './artifacts.ts';
import { FORBIDDEN_CHAIN_IDS, explorerTx, type NetworkConfig } from './networks.ts';
import { escrowV7Abi } from './legacy.ts';
import { clientRefFromKey } from './terms.ts';
import { envBuilderCodeSuffix } from './builder-code.ts';

export const JOB_STATUS = ['None', 'Funded', 'Delivered', 'Disputed', 'Paid', 'Refunded', 'Split'] as const;
/** How long a disputed job waits for its arbiter by default before either party can close it (contract v4; v7 jobs can differ). */
export const ARBITER_TIMEOUT_SECONDS = 30n * 86_400n;
export type JobStatus = (typeof JOB_STATUS)[number];

/** v7: terms of one job beyond the basics, fixed when it is funded. */
export interface JobOptions {
  /** Receives the commission; null = none. */
  marketplace: Address | null;
  /** The marketplace's share (basis points, max 3000) of everything paid to the provider. Never taken on refunds. */
  commissionBps: number;
  /** true: a delivery is only paid after approval or a ruling, never because the review period ran out. */
  requireApproval: boolean;
  /** Seconds a dispute waits for the arbiter before either party can close it (7 to 90 days). */
  arbiterTimeout: bigint;
  /** The provider's share (basis points) of the disputed milestone when a dispute is closed that way. */
  timeoutProviderShareBps: number;
  /** v8: the only address that can approve a delivery; null = the buyer or its agent. Needs requireApproval. */
  approver: Address | null;
}
export const DEFAULT_JOB_OPTIONS: Readonly<JobOptions> = Object.freeze({
  marketplace: null, commissionBps: 0, requireApproval: false, arbiterTimeout: ARBITER_TIMEOUT_SECONDS, timeoutProviderShareBps: 5000, approver: null,
});
const sameOptions = (a: JobOptions, b: JobOptions) => a.marketplace === b.marketplace && a.commissionBps === b.commissionBps
  && a.requireApproval === b.requireApproval && a.arbiterTimeout === b.arbiterTimeout && a.timeoutProviderShareBps === b.timeoutProviderShareBps && a.approver === b.approver;

/**
 * Distinct lifecycle stages a write passes through. The dashboard must never collapse these:
 *   simulated  – eth_call succeeded; nothing broadcast
 *   broadcast  – signed tx accepted by the RPC; NOT yet on-chain
 *   confirmed  – mined with >= network.confirmations blocks on top
 *   reverted   – mined but failed (gas still spent)
 * "Settled" is a property of the job (status Paid/Refunded), not of a transaction.
 */
export type TxStage = 'simulated' | 'broadcast' | 'confirmed' | 'reverted';

export interface TxReceipt {
  action: string;
  hash: Hex;
  from: Address;
  stage: 'confirmed' | 'reverted';
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  gasCostWei: bigint;
  explorerUrl: string | null;
}

export interface Job {
  id: bigint;
  buyer: Address;
  provider: Address;
  agent: Address | null;
  /** The only address that can resolve a dispute on this job (fixed at creation). */
  arbiter: Address;
  /** The arbiter's fee for this job, in basis points of what's still held, taken only if it rules (v4; 0 before). */
  arbiterFeeBps: number;
  /** When the open dispute started (unix seconds), or null. */
  disputedAt: bigint | null;
  /** When the current milestone was delivered (unix seconds), or null (v5). */
  deliveredAt: bigint | null;
  /** Seconds the buyer has to review a delivery, locked in when the job was funded (v5; 0 on older contracts). */
  reviewPeriod: bigint;
  /** When the buyer's review of the current delivery ends, or null if nothing awaits review (v5). */
  reviewEndsAt: bigint | null;
  amount: bigint;
  deadline: bigint;
  status: JobStatus;
  termsHash: Hex;
  /** Evidence for the most recently delivered milestone. */
  evidenceHash: Hex | null;
  clientRef: Hex;
  /** Gross amount of the milestones already settled: approved, or ruled on (v8). */
  released: bigint;
  /** What the escrow still holds for this job. */
  remaining: bigint;
  milestoneCount: number;
  /** Milestones settled so far (approved, or ruled on since v8); while the job is open, also the index of the current one. */
  milestonesPaid: number;
  /** v7: marketplace commission, explicit approval and timeout outcome (the defaults on older contracts). */
  options: JobOptions;
}

export interface Milestone { index: number; amount: bigint; evidenceHash: Hex | null; /** Settled: approved, or ruled on (v8). */ released: boolean }

/** Generous gas limit for any AgentSettle call (createJob with milestones is ~285k). Used only for the funds check. */
const GAS_CHECK_LIMIT = 400_000n;
const FAUCET_URL = 'https://portal.cdp.coinbase.com/products/faucet';

/** Plain-language fix for a wallet that cannot pay the network fee. */
export function noGasMessage(address: Address, balance: bigint, needed: bigint, testnet: boolean): string {
  return `Wallet ${address} has ${formatEther(balance)} ETH, not enough to pay the network fee (about ${formatEther(needed)} ETH). ` +
    (testnet
      ? `Send it a little Base Sepolia test ETH: the Coinbase faucet (${FAUCET_URL}), or, for a provider agent, the buyer's owner can run: npm run owner -- onboard ${address}`
      : 'Fund it with ETH on this network.');
}

export class AgentSettleError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
    this.name = 'AgentSettleError';
  }
}

type Wallet = WalletClient<Transport, Chain | undefined, Account>;

export interface ConnectOptions {
  network: NetworkConfig;
  publicClient: PublicClient;
  escrowAddress: Address;
  /** Optional signer. Read-only when omitted. */
  wallet?: Wallet;
  /** Anvil only: token address deployed this session (Base Sepolia uses the verified registry address). */
  expectedTokenAddress?: Address;
  onStage?: (stage: TxStage, info: { action: string; hash?: Hex }) => void;
  /** How long to wait for confirmation before reporting the transaction as pending (default 120 s). */
  confirmTimeoutMs?: number;
  /**
   * ERC-8021 attribution suffix appended to every transaction's calldata (Base Builder Codes). Defaults to the code in
   * BASE_BUILDER_CODE, if set. Pass null to send without one.
   */
  dataSuffix?: Hex | null;
}

/** A transaction was broadcast but not confirmed in time. It may still confirm: never re-send blindly. */
export class TxPendingError extends AgentSettleError {
  hash: Hex;
  action: string;
  constructor(action: string, hash: Hex) {
    super('TxPending', `${action} was broadcast (${hash}) but is not confirmed yet. It may still confirm; check its status instead of retrying.`);
    this.hash = hash;
    this.action = action;
  }
}

export type TxStatus =
  | { status: 'confirmed' | 'reverted'; hash: Hex; blockNumber: bigint; confirmations: number; jobId: bigint | null; explorerUrl: string | null }
  | { status: 'pending' | 'not_found'; hash: Hex; explorerUrl: string | null };

/** Node rejected a transaction because another one from the same wallet already holds that nonce. */
export function isReplaceable(e: unknown): boolean {
  for (let cur: any = e; cur; cur = cur.cause) {
    const text = `${cur.details ?? ''} ${cur.shortMessage ?? ''}`;
    if (/replacement transaction underpriced|transaction underpriced|already known/i.test(text)) return true;
  }
  return false;
}

function decodeRevert(err: unknown): never {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? revert.reason ?? 'Reverted';
      throw new AgentSettleError(name, `Contract rejected the call: ${name}`);
    }
  }
  throw err;
}

export class AgentSettleClient {
  readonly network: NetworkConfig;
  readonly publicClient: PublicClient;
  readonly escrow: Address;
  readonly token: Address;
  /** The contract's VERSION (0 if it predates the constant). Job options need 7 or later; approvers and rulings on one milestone need 8. */
  readonly contractVersion: number;
  readonly wallet?: Wallet;
  private onStage?: ConnectOptions['onStage'];
  private readonly confirmTimeoutMs: number;
  private readonly dataSuffix: Hex | undefined;

  private constructor(o: ConnectOptions, token: Address, version: number) {
    this.contractVersion = version;
    this.network = o.network;
    this.publicClient = o.publicClient;
    this.escrow = getAddress(o.escrowAddress);
    this.token = token;
    this.wallet = o.wallet;
    this.onStage = o.onStage;
    this.confirmTimeoutMs = o.confirmTimeoutMs ?? 120_000;
    this.dataSuffix = o.dataSuffix === null ? undefined : o.dataSuffix ?? envBuilderCodeSuffix();
  }

  /**
   * Connects only after verifying: RPC chain id == configured network, chain is not a forbidden mainnet,
   * the escrow has code, escrow.usdc() equals the verified/expected token, and the token has 6 decimals.
   */
  static async connect(o: ConnectOptions): Promise<AgentSettleClient> {
    const chainId = await o.publicClient.getChainId();
    if (FORBIDDEN_CHAIN_IDS.has(chainId)) throw new AgentSettleError('MainnetForbidden', `Chain ${chainId} is a mainnet; refusing to connect`);
    if (chainId !== o.network.chainId) {
      throw new AgentSettleError('WrongNetwork', `RPC reports chain ${chainId}, expected ${o.network.chainId} (${o.network.label})`);
    }
    if (o.wallet) {
      const walletChain = await o.wallet.getChainId();
      if (walletChain !== chainId) throw new AgentSettleError('WrongNetwork', `Wallet is on chain ${walletChain}, expected ${chainId}`);
    }
    const code = await o.publicClient.getCode({ address: o.escrowAddress });
    if (!code || code === '0x') throw new AgentSettleError('NoContract', `No contract at ${o.escrowAddress}`);
    const token = getAddress(
      await o.publicClient.readContract({ address: o.escrowAddress, abi: agentEscrowAbi, functionName: 'usdc' }),
    );
    const expected = o.network.usdcAddress ?? o.expectedTokenAddress;
    if (!expected) throw new AgentSettleError('NoTokenConfigured', 'No expected token address for this network');
    if (token !== getAddress(expected)) {
      throw new AgentSettleError('AssetMismatch', `Escrow settles in ${token}, expected ${expected}`);
    }
    const decimals = await o.publicClient.readContract({ address: token, abi: mockUsdcAbi, functionName: 'decimals' });
    if (decimals !== 6) throw new AgentSettleError('AssetMismatch', `Token has ${decimals} decimals, expected 6`);
    // Only "this contract has no VERSION" counts as old. A network error must not: treating a v7 contract as older would
    // hide a job's commission from the provider.
    const version = await o.publicClient.readContract({ address: o.escrowAddress, abi: agentEscrowAbi, functionName: 'VERSION' })
      .then(Number, (e) => {
        if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionZeroDataError || x instanceof ContractFunctionRevertedError)) return 0;
        throw e;
      });
    return new AgentSettleClient(o, token, version);
  }

  get account(): Address {
    if (!this.wallet) throw new AgentSettleError('NoSigner', 'This client is read-only');
    return this.wallet.account.address;
  }

  /** The ABI for calls that changed in version 8. */
  private get changedAbi() { return (this.contractVersion >= 8 ? agentEscrowAbi : escrowV7Abi) as typeof agentEscrowAbi; }

  // ───────────── reads ─────────────

  async getJob(id: bigint): Promise<Job> {
    const [j, options] = await Promise.all([
      this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'getJob', args: [id] }),
      this.getJobOptions(id),
    ]);
    return {
      id,
      buyer: j.buyer,
      provider: j.provider,
      agent: j.agent === zeroAddress ? null : j.agent,
      arbiter: j.arbiter,
      arbiterFeeBps: Number((j as { arbiterFeeBps?: number }).arbiterFeeBps ?? 0),
      disputedAt: (j as { disputedAt?: bigint }).disputedAt ? BigInt((j as { disputedAt?: bigint }).disputedAt!) : null,
      deliveredAt: (j as { deliveredAt?: bigint }).deliveredAt ? BigInt((j as { deliveredAt?: bigint }).deliveredAt!) : null,
      reviewPeriod: BigInt((j as { reviewPeriod?: number }).reviewPeriod ?? 0),
      reviewEndsAt: JOB_STATUS[j.status] === 'Delivered' && !options.requireApproval && (j as { deliveredAt?: bigint }).deliveredAt && (j as { reviewPeriod?: number }).reviewPeriod
        ? BigInt((j as { deliveredAt?: bigint }).deliveredAt!) + BigInt((j as { reviewPeriod?: number }).reviewPeriod!) : null,
      amount: j.amount,
      deadline: j.deadline,
      status: JOB_STATUS[j.status],
      termsHash: j.termsHash,
      evidenceHash: /^0x0+$/.test(j.evidenceHash) ? null : j.evidenceHash,
      clientRef: j.clientRef,
      released: j.released,
      remaining: j.amount - j.released,
      milestoneCount: Number(j.milestoneCount),
      milestonesPaid: Number(j.milestonesPaid),
      options,
    };
  }

  /** v7: a job's options. On older contracts every job has the defaults. */
  async getJobOptions(id: bigint): Promise<JobOptions> {
    if (this.contractVersion < 7) return { ...DEFAULT_JOB_OPTIONS };
    const o = await this.publicClient.readContract({ address: this.escrow, abi: this.changedAbi, functionName: 'getJobOptions', args: [id] });
    const approver = (o as { approver?: Address }).approver;
    return {
      marketplace: o.marketplace === zeroAddress ? null : getAddress(o.marketplace), commissionBps: Number(o.commissionBps),
      requireApproval: o.requireApproval, arbiterTimeout: BigInt(o.arbiterTimeout), timeoutProviderShareBps: Number(o.timeoutProviderShareBps),
      approver: !approver || approver === zeroAddress ? null : getAddress(approver),
    };
  }

  /** How `amount` released on `job` (e.g. one milestone) divides, including any marketplace commission. */
  async quoteRelease(job: Job, amount: bigint): Promise<{ providerPayout: bigint; protocolFee: bigint; commission: bigint }> {
    if (this.contractVersion < 7) return { ...(await this.quote(amount)), commission: 0n };
    const [providerPayout, protocolFee, commission] = await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'quoteJobRelease', args: [job.id, amount] });
    return { providerPayout, protocolFee, commission };
  }

  /**
   * How a ruling on `job`'s dispute would divide the money. v8: the split applies to the disputed milestone only; later
   * milestones go back to the buyer whole if the job ends, or stay in escrow. Before v8 it applied to everything held.
   * `timedOut` = closed because the arbiter never ruled (always ends the job, no arbiter fee).
   */
  async quoteDispute(job: Job, providerShareBps: number, o: { timedOut?: boolean; endJob?: boolean } = {}) {
    const disputed = this.contractVersion >= 8 && job.milestoneCount > 1 ? (await this.getMilestones(job.id))[job.milestonesPaid]?.amount ?? job.remaining : job.remaining;
    const later = job.remaining - disputed;
    const ends = o.timedOut || later === 0n || (o.endJob ?? true);
    const arbiterFee = o.timedOut ? 0n : (disputed * BigInt(job.arbiterFeeBps)) / 10_000n;
    const rest = disputed - arbiterFee;
    const gross = (rest * BigInt(providerShareBps)) / 10_000n;
    return { ...(await this.quoteRelease(job, gross)), buyerRefund: rest - gross + (ends ? later : 0n), arbiterFee, disputed, later, ends };
  }

  /** Each milestone's amount, delivered evidence (if any) and whether it has been paid out. */
  async getMilestones(id: bigint): Promise<Milestone[]> {
    const [[amounts, evidence], job] = await Promise.all([
      this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'getMilestones', args: [id] }),
      this.getJob(id),
    ]);
    return amounts.map((amount, i) => ({
      index: i, amount, evidenceHash: /^0x0+$/.test(evidence[i]) ? null : evidence[i],
      released: job.status === 'Paid' ? true : i < job.milestonesPaid,
    }));
  }

  async quote(amount: bigint): Promise<{ providerPayout: bigint; protocolFee: bigint }> {
    const [providerPayout, protocolFee] = await this.publicClient.readContract({
      address: this.escrow, abi: agentEscrowAbi, functionName: 'quote', args: [amount],
    });
    return { providerPayout, protocolFee };
  }

  async tokenBalance(who: Address): Promise<bigint> {
    return this.publicClient.readContract({ address: this.token, abi: mockUsdcAbi, functionName: 'balanceOf', args: [who] });
  }

  async allowance(owner: Address): Promise<bigint> {
    return this.publicClient.readContract({ address: this.token, abi: mockUsdcAbi, functionName: 'allowance', args: [owner, this.escrow] });
  }

  /** An arbiter's fee for jobs funded now, plus any scheduled increase (basis points). */
  async arbiterFee(arbiter: Address): Promise<{ currentBps: number; pendingBps: number | null; pendingFrom: bigint | null }> {
    const [current, pending, at] = await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'arbiterFeeSchedule', args: [arbiter] }) as readonly [number, number, bigint];
    return { currentBps: Number(current), pendingBps: at ? Number(pending) : null, pendingFrom: at ? BigInt(at) : null };
  }

  /** How a ruling would divide `amount` (e.g. a job's remaining) given the job's arbiter fee. */
  async quoteRuling(amount: bigint, providerShareBps: number, arbiterFeeBps: number) {
    const [providerPayout, protocolFee, buyerRefund, arbiterFee] = await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'quoteRuling', args: [amount, providerShareBps, arbiterFeeBps] }) as readonly [bigint, bigint, bigint, bigint];
    return { providerPayout, protocolFee, buyerRefund, arbiterFee };
  }

  /** Whether `address` can pay for a typical AgentSettle transaction (e.g. a provider's deliver) at current fees. */
  async gasCheck(address: Address): Promise<{ balance: bigint; needed: bigint; enough: boolean; message: string | null }> {
    const est = await this.publicClient.estimateFeesPerGas();
    const tip = est.maxPriorityFeePerGas > 0n ? est.maxPriorityFeePerGas : 1_000_000n;
    const needed = (est.maxFeePerGas * 2n + tip) * GAS_CHECK_LIMIT;
    const balance = await this.publicClient.getBalance({ address });
    const enough = balance >= needed;
    return { balance, needed, enough, message: enough ? null : noGasMessage(address, balance, needed, this.network.chainId !== 8453) };
  }

  /** Has `owner` allowed `agent` to pay `provider` (createJobAsAgent)? */
  async isProviderAllowed(owner: Address, agent: Address, provider: Address): Promise<boolean> {
    return this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'providerAllowed', args: [owner, agent, provider] }) as Promise<boolean>;
  }

  /** Has `owner` allowed `agent` to name `arbiter` on its jobs? */
  async isArbiterAllowed(owner: Address, agent: Address, arbiter: Address): Promise<boolean> {
    return this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'arbiterAllowed', args: [owner, agent, arbiter] }) as Promise<boolean>;
  }

  /** EIP-191 signature by this client's wallet (used for off-chain authorizations such as x402 escrow payments). */
  async signMessage(message: string): Promise<Hex> {
    if (!this.wallet) throw new AgentSettleError('NoSigner', 'This client is read-only');
    return this.wallet.signMessage({ account: this.wallet.account, message });
  }

  async jobIdByRef(buyer: Address, clientRef: Hex): Promise<bigint> {
    return this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'jobIdByRef', args: [buyer, clientRef] });
  }

  // ───────────── writes ─────────────

  /** simulate -> sign+broadcast -> wait for confirmations. Reverts are decoded before anything is broadcast. */
  private async send(action: string, address: Address, abi: any, functionName: string, args: readonly unknown[]): Promise<TxReceipt> {
    const wallet = this.wallet;
    if (!wallet) throw new AgentSettleError('NoSigner', 'This client is read-only');
    let request;
    try {
      ({ request } = await this.publicClient.simulateContract({ address, abi, functionName, args, account: wallet.account, ...(this.dataSuffix ? { dataSuffix: this.dataSuffix } : {}) } as any));
    } catch (e) {
      decodeRevert(e);
    }
    this.onStage?.('simulated', { action });
    // If an earlier transaction from this wallet is stuck at the same nonce, the node rejects ours as underpriced.
    // Re-send with escalating fees (x2, x4, x8) so the new transaction replaces the stuck one.
    // Fee headroom: cap at 2x the current estimate so a base-fee rise doesn't strand the transaction. Only the actual
    // base fee + tip is charged, so the headroom costs nothing unless it is needed.
    const est = await this.publicClient.estimateFeesPerGas();
    const tip = est.maxPriorityFeePerGas > 0n ? est.maxPriorityFeePerGas : 1_000_000n;
    let fees = { maxFeePerGas: est.maxFeePerGas * 2n + tip, maxPriorityFeePerGas: tip };
    // A wallet without ETH fails deep inside fee estimation with an opaque error; say what is wrong and how to fix it.
    const needed = fees.maxFeePerGas * GAS_CHECK_LIMIT;
    const balance = await this.publicClient.getBalance({ address: wallet.account.address });
    if (balance < needed) throw new AgentSettleError('InsufficientGas', noGasMessage(wallet.account.address, balance, needed, this.network.chainId !== 8453));
    let hash: Hex | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        hash = await wallet.writeContract({ ...(request as any), ...(this.dataSuffix ? { dataSuffix: this.dataSuffix } : {}), ...fees });
        break;
      } catch (e) {
        if (/insufficient funds/i.test(String((e as any)?.shortMessage ?? (e as Error)?.message ?? e))) {
          const bal = await this.publicClient.getBalance({ address: wallet.account.address });
          throw new AgentSettleError('InsufficientGas', noGasMessage(wallet.account.address, bal, needed, this.network.chainId !== 8453));
        }
        // An earlier transaction from this wallet holds the same nonce: re-send with 2x/4x/8x fees to replace it.
        if (!isReplaceable(e) || attempt >= 3) throw e;
        const mult = 2n ** BigInt(attempt + 1);
        fees = { maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas * 2n };
        this.onStage?.('simulated', { action: `${action} (re-sending with ${mult}x fees to replace a stuck transaction)` });
      }
    }
    this.onStage?.('broadcast', { action, hash });
    let r;
    try {
      r = await this.publicClient.waitForTransactionReceipt({ hash, confirmations: this.network.confirmations, timeout: this.confirmTimeoutMs });
    } catch (e) {
      if (e instanceof WaitForTransactionReceiptTimeoutError) throw new TxPendingError(action, hash);
      throw e;
    }
    const stage = r.status === 'success' ? 'confirmed' : 'reverted';
    this.onStage?.(stage, { action, hash });
    const receipt: TxReceipt = {
      action, hash, from: wallet.account.address, stage, blockNumber: r.blockNumber, gasUsed: r.gasUsed,
      effectiveGasPrice: r.effectiveGasPrice, gasCostWei: r.gasUsed * r.effectiveGasPrice, explorerUrl: explorerTx(this.network, hash),
    };
    if (stage === 'reverted') throw Object.assign(new AgentSettleError('TxReverted', `${action} reverted on-chain (${hash})`), { receipt });
    return receipt;
  }

  /** Where a broadcast transaction stands. For a job creation, also returns the new job id once confirmed. */
  async txStatus(hash: Hex): Promise<TxStatus> {
    const explorerUrl = explorerTx(this.network, hash);
    const r = await this.publicClient.getTransactionReceipt({ hash }).catch(() => null);
    if (r) {
      const head = await this.publicClient.getBlockNumber({ cacheTime: 0 });
      let jobId: bigint | null = null;
      for (const log of r.logs) {
        if (getAddress(log.address) !== this.escrow) continue;
        try {
          const ev = decodeEventLog({ abi: agentEscrowAbi, data: log.data, topics: log.topics });
          if (ev.eventName === 'JobCreated') jobId = ev.args.id;
        } catch {}
      }
      return { status: r.status === 'success' ? 'confirmed' : 'reverted', hash, blockNumber: r.blockNumber, confirmations: Number(head - r.blockNumber + 1n), jobId, explorerUrl };
    }
    const tx = await this.publicClient.getTransaction({ hash }).catch(() => null);
    return { status: tx ? 'pending' : 'not_found', hash, explorerUrl };
  }

  /** Approves EXACTLY `amount` (never unlimited). USDC approve overwrites the previous allowance. */
  approveSpend(amount: bigint): Promise<TxReceipt> {
    if (amount <= 0n) throw new AgentSettleError('InvalidAmount');
    return this.send('approveSpend', this.token, mockUsdcAbi, 'approve', [this.escrow, amount]);
  }
  /** Sets the escrow's USDC allowance to zero, so it cannot pull anything more from this wallet. Funded jobs are unaffected. */
  revokeSpend(): Promise<TxReceipt> { return this.send('revokeSpend', this.token, mockUsdcAbi, 'approve', [this.escrow, 0n]); }

  /**
   * Fund a job. Idempotent: the clientRef is derived from `idempotencyKey`; if a job already exists for
   * (buyer, clientRef) it is returned instead of funding twice. The contract also rejects duplicates.
   * Pass `owner` to fund as a delegated agent under the owner's on-chain SpendPolicy.
   */
  async createJob(p: {
    provider: Address; arbiter: Address; amount: bigint; deadline: bigint; termsHash: Hex; idempotencyKey: string; owner?: Address;
    /** Optional split into milestones (in order); must sum to `amount`. Omit for a single payment. */
    milestones?: bigint[];
    /** v7 contracts: marketplace commission, explicit approval, timeout outcome. Anything left out keeps its default. */
    options?: Partial<JobOptions>;
  }): Promise<{ jobId: bigint; reused: boolean; receipt: TxReceipt | null }> {
    const milestones = p.milestones?.length ? p.milestones : [p.amount];
    if (milestones.reduce((a, b) => a + b, 0n) !== p.amount) throw new AgentSettleError('InvalidMilestones', 'Milestone amounts must add up to the job amount');
    const options: JobOptions = { ...DEFAULT_JOB_OPTIONS, ...p.options };
    if (options.marketplace) options.marketplace = getAddress(options.marketplace);
    if (options.approver) {
      options.approver = getAddress(options.approver);
      if (this.contractVersion < 8) throw new AgentSettleError('OptionsNotSupported', `This escrow contract is version ${this.contractVersion}; naming an approver needs version 8`);
      if (!options.requireApproval) throw new AgentSettleError('InvalidOptions', 'A job with an approver must also require explicit approval');
    }
    const custom = !sameOptions(options, DEFAULT_JOB_OPTIONS);
    if (custom && this.contractVersion < 7) throw new AgentSettleError('OptionsNotSupported', `This escrow contract is version ${this.contractVersion}; job options need version 7`);
    const clientRef = clientRefFromKey(p.idempotencyKey);
    const buyer = p.owner ?? this.account;
    const existing = await this.jobIdByRef(buyer, clientRef);
    if (existing !== 0n) {
      const job = await this.getJob(existing);
      const same = job.provider === getAddress(p.provider) && job.arbiter === getAddress(p.arbiter) && job.amount === p.amount && job.termsHash === p.termsHash
        // The contract adds the owner's approver to an agent's job, so that isn't a difference in what was asked for.
        && sameOptions(job.options, p.owner && !options.approver && job.options.approver ? { ...options, approver: job.options.approver, requireApproval: true } : options);
      if (!same) throw new AgentSettleError('IdempotencyConflict', 'Idempotency key was already used with different parameters');
      return { jobId: existing, reused: true, receipt: null };
    }
    const base = [p.provider, p.arbiter, milestones, p.deadline, p.termsHash, clientRef] as const;
    const fn = `createJob${p.owner ? 'AsAgent' : ''}${custom ? 'WithOptions' : ''}`;
    const receipt = await this.send(fn, this.escrow, custom ? this.changedAbi : agentEscrowAbi, fn, [
      ...(p.owner ? [p.owner] : []), ...base,
      ...(custom ? [{ ...options, marketplace: options.marketplace ?? zeroAddress, approver: options.approver ?? zeroAddress, arbiterTimeout: Number(options.arbiterTimeout) }] : []),
    ]);
    const r = await this.publicClient.getTransactionReceipt({ hash: receipt.hash });
    for (const log of r.logs) {
      if (getAddress(log.address) !== this.escrow) continue;
      try {
        const ev = decodeEventLog({ abi: agentEscrowAbi, data: log.data, topics: log.topics });
        if (ev.eventName === 'JobCreated') return { jobId: ev.args.id, reused: false, receipt };
      } catch {}
    }
    throw new AgentSettleError('MissingEvent', 'JobCreated event not found in receipt');
  }

  deliver(id: bigint, evidenceHash: Hex) { return this.send('deliver', this.escrow, agentEscrowAbi, 'deliver', [id, evidenceHash]); }
  approve(id: bigint) { return this.send('approve', this.escrow, agentEscrowAbi, 'approve', [id]); }
  dispute(id: bigint) { return this.send('dispute', this.escrow, agentEscrowAbi, 'dispute', [id]); }
  /**
   * Arbiter ruling on the disputed milestone: the provider's share of it (after the arbiter's fee), in basis points
   * (0 = refund the buyer in full, 10_000 = pay the provider in full). `true`/`false` mean 100% / 0%.
   * `endJob` (v8, default true): end the job and return any later milestones to the buyer; false = go on with the next.
   * Before v8 a ruling always divided everything still held and ended the job.
   */
  resolve(id: bigint, providerShare: number | boolean, endJob = true) {
    const bps = typeof providerShare === 'boolean' ? (providerShare ? 10_000 : 0) : providerShare;
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new AgentSettleError('InvalidShare', 'The provider share must be a whole number of basis points from 0 to 10000');
    if (this.contractVersion < 8 && !endJob) throw new AgentSettleError('OptionsNotSupported', `This escrow contract is version ${this.contractVersion}; ruling on one milestone and continuing needs version 8`);
    return this.send('resolve', this.escrow, this.changedAbi, 'resolve', this.contractVersion >= 8 ? [id, bps, endJob] : [id, bps]);
  }
  /** Either party closes a dispute the arbiter hasn't ruled on in time (30 days and an even split, unless the job says otherwise). */
  resolveTimedOut(id: bigint) { return this.send('resolveTimedOut', this.escrow, agentEscrowAbi, 'resolveTimedOut', [id]); }
  /** v5: releases a delivery whose review period ended without approval or dispute (anyone may call; pays the provider). */
  releaseAfterReview(id: bigint) { return this.send('releaseAfterReview', this.escrow, agentEscrowAbi, 'releaseAfterReview', [id]); }
  /** v5: how long this wallet (as a buyer/owner) has to review deliveries on jobs funded from now (1 hour to 30 days). */
  setReviewPeriod(seconds: number) {
    if (!Number.isInteger(seconds) || seconds < 3600 || seconds > 30 * 86_400) throw new AgentSettleError('InvalidReviewPeriod', 'The review period must be between 1 hour and 30 days');
    return this.send('setReviewPeriod', this.escrow, agentEscrowAbi, 'setReviewPeriod', [seconds]);
  }
  /** v5: the review period `buyer`'s newly funded jobs get (seconds). */
  async reviewPeriodOf(buyer: Address): Promise<bigint> {
    return BigInt(await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'reviewPeriodOf', args: [buyer] }) as number);
  }
  /** v6: USDC (base units) held for `account` because a payout to it failed (e.g. a blocklisted address). */
  async owed(account: Address): Promise<bigint> {
    return await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'owed', args: [account] }) as bigint;
  }
  /** v6: pays `account`'s owed balance to `account` itself (anyone may call; funds never go elsewhere). */
  withdrawOwed(account: Address) { return this.send('withdrawOwed', this.escrow, agentEscrowAbi, 'withdrawOwed', [account]); }
  /** v8: who must approve the jobs `agent` funds for `owner`, or null if the agent and the owner may. */
  async agentApprover(owner: Address, agent: Address): Promise<Address | null> {
    if (this.contractVersion < 8) return null;
    const a = await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'agentApprover', args: [owner, agent] });
    return a === zeroAddress ? null : getAddress(a);
  }
  /** v8: names who must approve the jobs `agent` funds from now on (this wallet itself or someone else); null = back to normal. */
  setAgentApprover(agent: Address, approver: Address | null) {
    if (this.contractVersion < 8) throw new AgentSettleError('OptionsNotSupported', `This escrow contract is version ${this.contractVersion}; a separate approver needs version 8`);
    return this.send('setAgentApprover', this.escrow, agentEscrowAbi, 'setAgentApprover', [agent, approver ?? zeroAddress]);
  }
  /** v7: allows (or removes) many providers for `agent` in one transaction. */
  setProvidersAllowed(agent: Address, providers: Address[], allowed: boolean) { return this.send('setProvidersAllowed', this.escrow, agentEscrowAbi, 'setProvidersAllowed', [agent, providers, allowed]); }
  /** v7: lets `agent` agree to a commission of up to `maxBps` (max 3000) for `marketplace`; 0 removes it. */
  setMarketplaceAllowed(agent: Address, marketplace: Address, maxBps: number) {
    if (!Number.isInteger(maxBps) || maxBps < 0 || maxBps > 3000) throw new AgentSettleError('InvalidAmount', 'The commission limit must be between 0% and 30%');
    return this.send('setMarketplaceAllowed', this.escrow, agentEscrowAbi, 'setMarketplaceAllowed', [agent, marketplace, maxBps]);
  }
  /** v7: the highest commission `agent` may agree to for `marketplace` on `owner`'s behalf (0 = not allowed). */
  async marketplaceMaxBps(owner: Address, agent: Address, marketplace: Address): Promise<number> {
    return Number(await this.publicClient.readContract({ address: this.escrow, abi: agentEscrowAbi, functionName: 'marketplaceMaxBps', args: [owner, agent, marketplace] }));
  }
  /** An arbiter publishes its fee (basis points, max 500). Lower applies now; higher after 7 days. */
  setArbiterFee(bps: number) { return this.send('setArbiterFee', this.escrow, agentEscrowAbi, 'setArbiterFee', [bps]); }
  refundExpired(id: bigint) { return this.send('refundExpired', this.escrow, agentEscrowAbi, 'refundExpired', [id]); }
  providerRefund(id: bigint) { return this.send('providerRefund', this.escrow, agentEscrowAbi, 'providerRefund', [id]); }

  // ───────────── delegated spend policy (owner-signed) ─────────────

  setPolicy(agent: Address, perJobCap: bigint, dailyCap: bigint, expiresAt: bigint) {
    return this.send('setPolicy', this.escrow, agentEscrowAbi, 'setPolicy', [agent, perJobCap, dailyCap, expiresAt]);
  }
  revokePolicy(agent: Address) { return this.send('revokePolicy', this.escrow, agentEscrowAbi, 'revokePolicy', [agent]); }
  setProviderAllowed(agent: Address, provider: Address, allowed: boolean) {
    return this.send('setProviderAllowed', this.escrow, agentEscrowAbi, 'setProviderAllowed', [agent, provider, allowed]);
  }
  /** Owner-signed: which arbiters `agent` may name on jobs it funds from the owner's allowance. */
  setArbiterAllowed(agent: Address, arbiter: Address, allowed: boolean) {
    return this.send('setArbiterAllowed', this.escrow, agentEscrowAbi, 'setArbiterAllowed', [agent, arbiter, allowed]);
  }
}
