// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title AgentEscrow
 * @notice Testnet research prototype: buyer-funded escrow for agent-delivered work.
 * @dev NOT AUDITED. No admin keys, no upgradeability, no pause.
 *      v2: every job names its own arbiter, fixed at creation, so disputes can be settled by a third party both sides
 *      can see before any work starts (the provider can decline a job by refunding it). The arbiter can never be the
 *      buyer, the buyer's agent or the provider. Agents may only name arbiters their owner has allowlisted.
 *      v4: rulings can split the disputed remainder (providerShareBps, 0..10000), arbiters can charge a fee they
 *      publish on-chain (capped at MAX_ARBITER_FEE_BPS; increases take ARBITER_FEE_DELAY to apply; the fee in effect
 *      is snapshotted into each job when it is funded and taken only when the arbiter rules), and a dispute the arbiter
 *      has not ruled on within ARBITER_TIMEOUT can be closed by either party as an even split with no arbiter fee.
 *      v5: a review period. Each buyer sets how long they have to review a delivery (default 3 days, 1 hour to
 *      30 days), snapshotted into each job when it is funded. If the buyer neither approves nor disputes within that
 *      time, the delivered milestone can be released to the provider, and the buyer can no longer dispute it.
 *      v6: a payout that fails (e.g. the token issuer has blocklisted the recipient) no longer reverts the settlement.
 *      The amount is recorded as `owed` to that recipient and the other parties are paid as usual. The recipient can
 *      withdraw it later with withdrawOwed, only to its own address.
 *      v7: optional per-job terms, fixed when the job is funded and visible to the provider before it starts work:
 *      a marketplace commission (a share of whatever is paid to the provider, never taken on refunds), explicit
 *      approval only (no release when the review period ends), and what happens if the arbiter never rules (how long
 *      to wait, and the provider's share). Jobs created without options behave exactly as in v6. An agent key can only
 *      name marketplaces its owner has approved, up to a commission the owner sets. Owners can approve or remove many
 *      providers in one call.
 *      v8: separate approval and milestone disputes. An owner can name who must approve what an agent buys
 *      (setAgentApprover), and a buyer can name an approver per job. Then only that address releases payment, and the
 *      agent can neither approve nor dispute. A dispute now concerns only the current milestone: the arbiter's fee and
 *      split apply to that milestone, and the arbiter chooses whether the job goes on with the next one or ends, in which
 *      case the later milestones return to the buyer whole. If the arbiter never rules, the job ends the same way.
 *      v3: a job can be split into up to MAX_MILESTONES milestones (e.g. 30% draft, 70% final). The provider delivers
 *      and the buyer approves one milestone at a time, and each approval releases that milestone's amount. A refund only
 *      ever concerns what has not been settled yet. A one-milestone job behaves exactly like v2.
 *      Use only a non-fee-on-transfer six-decimal USDC-compatible token.
 *
 *      Two ways to fund a job:
 *        1. createJob            — msg.sender is the buyer and pays directly.
 *        2. createJobAsAgent     — a delegated agent key spends from an owner's allowance, bounded by an
 *                                  on-chain SpendPolicy (per-job cap, daily cap, provider allowlist, expiry).
 *      In both cases funds come from `buyer` and refunds return to `buyer`. The agent key never receives funds.
 *
 *      Every job carries a buyer-chosen `clientRef` that is unique per buyer: a retried createJob reverts
 *      with DuplicateClientRef instead of funding a second escrow (on-chain idempotency).
 */
contract AgentEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Funded,
        Delivered,
        Disputed,
        Paid,
        Refunded,
        Split // v4: a ruling (or a timed-out dispute) divided the remainder between provider and buyer
    }

    struct Job {
        address buyer; // funds source, refund destination
        uint64 deadline;
        Status status;
        uint8 milestoneCount; // packed into the same slot as buyer/deadline/status
        uint8 milestonesPaid; // index of the current milestone while the job is open (earlier ones were released or ruled on)
        address provider;
        uint16 arbiterFeeBps; // v4: the arbiter's fee when the job was funded (packed with provider)
        uint64 disputedAt; // v4: when the open dispute started (0 if none)
        address agent; // optional delegated key that may act for the buyer (approve / dispute / refundExpired; see JobOptions.approver)
        uint64 deliveredAt; // v5: when the current milestone was delivered (0 if not delivered); packed with agent
        uint32 reviewPeriod; // v5: seconds the buyer has to review a delivery, snapshotted at funding
        address arbiter; // the only address that can resolve a dispute on this job
        uint256 amount; // total, token base units (6 decimals for USDC)
        bytes32 termsHash;
        bytes32 evidenceHash; // evidence for the most recently delivered milestone
        bytes32 clientRef;
        uint256 released; // gross amounts of milestones already settled (released, or ruled on since v8)
    }

    /// @notice Owner-defined limits for one agent key. All amounts in token base units.
    struct SpendPolicy {
        uint128 perJobCap;
        uint128 dailyCap;
        uint64 expiresAt; // unix seconds; policy is inactive at or after this time
        bool active;
    }

    /// @notice v7: optional terms of one job. Fixed at funding.
    struct JobOptions {
        address marketplace; // receives the commission (zero = no commission)
        uint16 commissionBps; // share of every gross amount released to the provider
        bool requireApproval; // true: silence never releases a delivery; it needs approval or a ruling
        uint32 arbiterTimeout; // seconds a dispute waits for the arbiter before either party can close it
        uint16 timeoutProviderShareBps; // provider's share of the disputed milestone when a dispute times out
        address approver; // v8: if set, the only address that can approve a delivery; needs requireApproval
    }

    /// @dev v8: how a ruling divides the money it covers.
    struct Ruling {
        uint256 providerPayout;
        uint256 protocolFee;
        uint256 commission;
        uint256 buyerRefund;
        uint256 arbiterFee;
    }

    uint64 public constant MAX_DURATION = 90 days;
    uint16 public constant MAX_FEE_BPS = 1000; // 10%
    uint8 public constant VERSION = 8;
    uint32 public constant DEFAULT_REVIEW_PERIOD = 3 days;
    uint32 public constant MIN_REVIEW_PERIOD = 1 hours;
    uint32 public constant MAX_REVIEW_PERIOD = 30 days;
    uint16 public constant MAX_ARBITER_FEE_BPS = 500; // 5%
    uint64 public constant ARBITER_FEE_DELAY = 7 days;
    uint64 public constant ARBITER_TIMEOUT = 30 days;
    uint16 public constant TIMEOUT_PROVIDER_SHARE_BPS = 5000;
    uint8 public constant MAX_MILESTONES = 10;
    uint16 public constant MAX_COMMISSION_BPS = 3000; // 30%
    uint32 public constant MIN_ARBITER_TIMEOUT = 7 days;
    uint32 public constant MAX_ARBITER_TIMEOUT = 90 days;

    IERC20 public immutable usdc;
    address public immutable treasury;
    uint16 public immutable feeBps;

    uint256 public nextId;
    mapping(uint256 => Job) internal _jobs;
    mapping(uint256 => uint256[]) internal _milestoneAmounts;
    /// @notice jobId => milestone index => evidence hash delivered for that milestone
    mapping(uint256 => mapping(uint256 => bytes32)) public milestoneEvidence;
    /// @notice buyer => clientRef => jobId (0 = unused)
    mapping(address => mapping(bytes32 => uint256)) public jobIdByRef;

    /// @notice owner => agent => policy
    mapping(address => mapping(address => SpendPolicy)) public policies;
    /// @notice owner => agent => provider => allowed
    mapping(address => mapping(address => mapping(address => bool))) public providerAllowed;
    /// @notice owner => agent => arbiter => allowed
    mapping(address => mapping(address => mapping(address => bool))) public arbiterAllowed;
    /// @notice v7: owner => agent => marketplace => highest commission the agent may agree to (0 = not allowed)
    mapping(address => mapping(address => mapping(address => uint16))) public marketplaceMaxBps;
    /// @notice v8: owner => agent => who must approve the agent's jobs (0 = the agent or the owner may). Applies to jobs
    ///         funded afterwards. An agent with an approver can buy, but cannot release payment.
    mapping(address => mapping(address => address)) public agentApprover;
    /// @dev v7: only stored for jobs created with options; arbiterTimeout == 0 means "no options, use the defaults".
    mapping(uint256 => JobOptions) internal _options;

    /// @notice An arbiter's published fee. Increases wait ARBITER_FEE_DELAY; decreases apply at once.
    struct ArbiterFee {
        uint16 current;
        uint16 pending;
        uint64 effectiveAt; // when `pending` replaces `current` (0 = nothing pending)
    }

    mapping(address => ArbiterFee) internal _arbiterFees;

    /// @notice v5: a buyer's chosen review period (0 = DEFAULT_REVIEW_PERIOD). Applies to jobs funded afterwards.
    mapping(address => uint32) internal _reviewPeriods;

    /// @notice owner => agent => utc day index => amount authorised that day (refunds do not restore budget)
    mapping(address => mapping(address => mapping(uint256 => uint256))) public spentPerDay;

    /// @notice v6: payouts that could not be delivered when a job settled (for example, the recipient is on the
    ///         token's blocklist). Only ever withdrawable to the same address, never redirected.
    mapping(address => uint256) public owed;
    /// @notice v6: sum of all `owed` balances. The escrow holds exactly open-job amounts plus this.
    uint256 public totalOwed;

    error InvalidAddress();
    error InvalidAmount();
    error InvalidDeadline();
    error InvalidCommitment();
    error Forbidden();
    error InvalidState();
    error DeadlineNotPassed();
    error DeadlinePassed();
    error FeeOnTransferNotSupported();
    error DuplicateClientRef();
    error PolicyInactive();
    error ProviderNotAllowed();
    error ArbiterNotAllowed();
    error PerJobCapExceeded();
    error DailyCapExceeded();
    error InvalidMilestones();
    error ArbiterTimeoutNotReached();
    error ReviewPeriodNotOver();
    error ReviewPeriodOver();
    error NothingOwed();
    error MarketplaceNotAllowed();
    error ApproverNotAllowed();
    error InvalidOptions();
    error ApprovalRequired();
    error NothingDelivered();
    error TransferOutOfGas();

    event JobCreated(
        uint256 indexed id,
        address indexed buyer,
        address indexed provider,
        address agent,
        address arbiter,
        uint256 amount,
        uint64 deadline,
        bytes32 termsHash,
        bytes32 clientRef
    );
    /// @notice Emitted right after JobCreated for jobs with two or more milestones (absent for a single payment).
    event MilestonesSet(uint256 indexed id, uint256[] amounts);
    /// @notice v7: emitted right after JobCreated for jobs created with options.
    event JobOptionsSet(
        uint256 indexed id,
        address indexed marketplace,
        uint16 commissionBps,
        bool requireApproval,
        uint32 arbiterTimeout,
        uint16 timeoutProviderShareBps,
        address approver
    );
    /// @notice v7: the marketplace's share of a release or ruling. Emitted right after the event with the payout.
    event CommissionPaid(uint256 indexed id, address indexed marketplace, uint256 amount);
    event EvidenceSubmitted(uint256 indexed id, bytes32 indexed evidenceHash, uint256 milestone);
    /// @notice A milestone other than the last was approved and paid; the job stays open for the next one.
    event MilestoneReleased(
        uint256 indexed id, uint256 indexed milestone, uint256 providerPayout, uint256 protocolFee, address by
    );
    event DisputeOpened(uint256 indexed id, address indexed by);
    /// @notice A dispute was closed and the job ended: by the arbiter's ruling, or with the job's timeout outcome when the
    ///         arbiter never ruled (timedOut). Amounts cover everything still held: providerShareBps applies to the
    ///         disputed milestone, and any later milestones are part of buyerRefund. Replaces PaymentReleased/JobRefunded.
    event DisputeResolved(
        uint256 indexed id,
        uint16 providerShareBps,
        uint256 providerPayout,
        uint256 protocolFee,
        uint256 buyerRefund,
        uint256 arbiterFee,
        bool timedOut,
        address indexed by
    );
    /// @notice v8: the arbiter ruled on one milestone and the job goes on with the next. Amounts cover that milestone only.
    ///         `deadline` is the job's new deadline, moved by the time the dispute took.
    event MilestoneResolved(
        uint256 indexed id,
        uint256 indexed milestone,
        uint16 providerShareBps,
        uint256 providerPayout,
        uint256 protocolFee,
        uint256 buyerRefund,
        uint256 arbiterFee,
        uint64 deadline
    );
    event ArbiterFeeSet(address indexed arbiter, uint16 feeBps, uint64 effectiveAt);
    /// @notice v5: a buyer changed the review period for its future jobs.
    event ReviewPeriodSet(address indexed buyer, uint32 period);
    /// @notice v5: a delivered milestone was released because the review period ended without approval or dispute.
    ///         Followed by MilestoneReleased or PaymentReleased with the amounts.
    event ReleasedAfterReview(uint256 indexed id, uint256 milestone, address indexed by);
    /// @notice Final release: the job is Paid. Amounts cover only this release (earlier milestones emitted MilestoneReleased).
    event PaymentReleased(uint256 indexed id, uint256 providerPayout, uint256 protocolFee, address indexed by);
    /// @notice The unreleased remainder went back to the buyer.
    event JobRefunded(uint256 indexed id, uint256 amount, address indexed by);
    /// @notice v6: a payout of job `id` to `recipient` failed, so it was recorded as owed instead. The job still
    ///         settled; the recipient (or anyone for it) can call withdrawOwed once transfers to it succeed.
    event PaymentDeferred(uint256 indexed id, address indexed recipient, uint256 amount);
    /// @notice v6: an owed balance was paid out to its owner.
    event OwedWithdrawn(address indexed account, uint256 amount, address indexed by);
    event PolicySet(
        address indexed owner, address indexed agent, uint128 perJobCap, uint128 dailyCap, uint64 expiresAt
    );
    event PolicyRevoked(address indexed owner, address indexed agent);
    event ProviderAllowlistSet(address indexed owner, address indexed agent, address indexed provider, bool allowed);
    event MarketplaceAllowlistSet(
        address indexed owner, address indexed agent, address indexed marketplace, uint16 maxCommissionBps
    );
    event AgentApproverSet(address indexed owner, address indexed agent, address indexed approver);
    event ArbiterAllowlistSet(address indexed owner, address indexed agent, address indexed arbiter, bool allowed);

    constructor(address usdc_, address treasury_, uint16 feeBps_) {
        if (usdc_ == address(0) || treasury_ == address(0)) revert InvalidAddress();
        if (usdc_.code.length == 0) revert InvalidAddress();
        if (feeBps_ > MAX_FEE_BPS) revert InvalidAmount();
        usdc = IERC20(usdc_);
        treasury = treasury_;
        feeBps = feeBps_;
    }

    // ───────────────────────────── views ─────────────────────────────

    function getJob(uint256 id) external view returns (Job memory) {
        return _jobs[id];
    }

    /// @notice Milestone amounts and the evidence delivered for each (zero while not yet delivered).
    function getMilestones(uint256 id) external view returns (uint256[] memory amounts, bytes32[] memory evidence) {
        Job storage job = _jobs[id];
        if (job.milestoneCount == 1) {
            // A single payment stores no list: its one milestone is the job itself.
            amounts = new uint256[](1);
            amounts[0] = job.amount;
            evidence = new bytes32[](1);
            evidence[0] = job.evidenceHash;
            return (amounts, evidence);
        }
        amounts = _milestoneAmounts[id];
        evidence = new bytes32[](amounts.length);
        for (uint256 i; i < amounts.length; ++i) {
            evidence[i] = milestoneEvidence[id][i];
        }
    }

    /// @notice What is still held in escrow for this job (total minus milestones already released).
    function remaining(uint256 id) public view returns (uint256) {
        Job storage job = _jobs[id];
        return job.amount - job.released;
    }

    /// @notice How long `buyer` has to review a delivery on jobs funded now.
    function reviewPeriodOf(address buyer) public view returns (uint32) {
        uint32 p = _reviewPeriods[buyer];
        return p == 0 ? DEFAULT_REVIEW_PERIOD : p;
    }

    /// @notice v7: the job's options; the defaults for a job created without any.
    function getJobOptions(uint256 id) public view returns (JobOptions memory o) {
        o = _options[id];
        if (o.arbiterTimeout == 0) {
            o.arbiterTimeout = uint32(ARBITER_TIMEOUT);
            o.timeoutProviderShareBps = TIMEOUT_PROVIDER_SHARE_BPS;
        }
    }

    /// @notice When the buyer's review of the current delivery ends (0 if nothing is awaiting review, or if the job
    ///         requires explicit approval, in which case the review never ends on its own).
    function reviewEndsAt(uint256 id) public view returns (uint256) {
        Job storage job = _jobs[id];
        if (job.status != Status.Delivered || _options[id].requireApproval) return 0;
        return uint256(job.deliveredAt) + job.reviewPeriod;
    }

    /// @notice The fee `arbiter` charges on jobs funded now (basis points of the disputed milestone, taken on a ruling).
    function arbiterFeeBps(address arbiter) public view returns (uint16) {
        ArbiterFee memory f = _arbiterFees[arbiter];
        return (f.effectiveAt != 0 && block.timestamp >= f.effectiveAt) ? f.pending : f.current;
    }

    /// @notice The fee in effect now, plus any scheduled increase and when it applies.
    function arbiterFeeSchedule(address arbiter)
        external
        view
        returns (uint16 current, uint16 pending, uint64 effectiveAt)
    {
        ArbiterFee memory f = _arbiterFees[arbiter];
        if (f.effectiveAt != 0 && block.timestamp >= f.effectiveAt) return (f.pending, 0, 0);
        return (f.current, f.pending, f.effectiveAt);
    }

    /// @notice How a ruling of `providerShareBps` would divide `amount` held under a job with `arbiterFeeBps_` and no
    ///         commission. For an existing job use quoteJobRuling, which includes its commission.
    function quoteRuling(uint256 amount, uint16 providerShareBps, uint16 arbiterFeeBps_)
        public
        view
        returns (uint256 providerPayout, uint256 protocolFee, uint256 buyerRefund, uint256 arbiterFee)
    {
        arbiterFee = (amount * arbiterFeeBps_) / 10_000;
        uint256 rest = amount - arbiterFee;
        uint256 providerGross = (rest * providerShareBps) / 10_000;
        buyerRefund = rest - providerGross;
        (providerPayout, protocolFee) = quote(providerGross);
    }

    /// @notice v7: how `gross` released to the provider of job `id` is divided (e.g. one milestone's amount).
    function quoteJobRelease(uint256 id, uint256 gross)
        public
        view
        returns (uint256 providerPayout, uint256 protocolFee, uint256 commission)
    {
        (providerPayout, protocolFee) = quote(gross);
        commission = (gross * _options[id].commissionBps) / 10_000;
        providerPayout -= commission;
    }

    /// @notice How the arbiter's ruling would divide the current milestone of job `id`, plus, if it ends the job, the
    ///         later milestones (which go back to the buyer whole).
    function quoteJobRuling(uint256 id, uint16 providerShareBps, bool endJob)
        external
        view
        returns (
            uint256 providerPayout,
            uint256 protocolFee,
            uint256 commission,
            uint256 buyerRefund,
            uint256 arbiterFee
        )
    {
        Job storage job = _jobs[id];
        uint256 disputed = _currentAmount(id, job);
        Ruling memory q = _quoteJobRuling(id, disputed, providerShareBps, job.arbiterFeeBps);
        if (endJob) q.buyerRefund += job.amount - job.released - disputed;
        return (q.providerPayout, q.protocolFee, q.commission, q.buyerRefund, q.arbiterFee);
    }

    /// @dev The arbiter's fee comes off `amount` first; the provider's share, fees and commission apply to the rest.
    function _quoteJobRuling(uint256 id, uint256 amount, uint16 providerShareBps, uint16 arbiterFeeBps_)
        internal
        view
        returns (Ruling memory q)
    {
        q.arbiterFee = (amount * arbiterFeeBps_) / 10_000;
        uint256 rest = amount - q.arbiterFee;
        uint256 providerGross = (rest * providerShareBps) / 10_000;
        q.buyerRefund = rest - providerGross;
        (q.providerPayout, q.protocolFee, q.commission) = quoteJobRelease(id, providerGross);
    }

    /// @dev The amount of the current milestone; for the last (or only) one, everything still held.
    function _currentAmount(uint256 id, Job storage job) internal view returns (uint256) {
        uint256 milestone = job.milestonesPaid;
        if (milestone + 1 >= job.milestoneCount) return job.amount - job.released;
        return _milestoneAmounts[id][milestone];
    }

    function dayIndex(uint256 timestamp) public pure returns (uint256) {
        return timestamp / 1 days;
    }

    function quote(uint256 amount) public view returns (uint256 providerPayout, uint256 protocolFee) {
        protocolFee = (amount * feeBps) / 10_000;
        providerPayout = amount - protocolFee;
    }

    // ───────────────────────── spend policies ─────────────────────────

    /// @notice Owner authorises `agent` to fund escrows from the owner's token allowance within limits.
    function setPolicy(address agent, uint128 perJobCap, uint128 dailyCap, uint64 expiresAt) external {
        if (agent == address(0) || agent == msg.sender) revert InvalidAddress();
        if (perJobCap == 0 || dailyCap < perJobCap) revert InvalidAmount();
        if (expiresAt <= block.timestamp) revert InvalidDeadline();
        policies[msg.sender][agent] = SpendPolicy(perJobCap, dailyCap, expiresAt, true);
        emit PolicySet(msg.sender, agent, perJobCap, dailyCap, expiresAt);
    }

    /// @notice Immediately stops the agent from funding new jobs. Existing jobs are unaffected.
    function revokePolicy(address agent) external {
        policies[msg.sender][agent].active = false;
        emit PolicyRevoked(msg.sender, agent);
    }

    function setProviderAllowed(address agent, address provider, bool allowed) external {
        if (provider == address(0)) revert InvalidAddress();
        providerAllowed[msg.sender][agent][provider] = allowed;
        emit ProviderAllowlistSet(msg.sender, agent, provider, allowed);
    }

    /// @notice v7: allows (or removes) many providers for `agent` in one transaction.
    function setProvidersAllowed(address agent, address[] calldata providers, bool allowed) external {
        for (uint256 i; i < providers.length; ++i) {
            if (providers[i] == address(0)) revert InvalidAddress();
            providerAllowed[msg.sender][agent][providers[i]] = allowed;
            emit ProviderAllowlistSet(msg.sender, agent, providers[i], allowed);
        }
    }

    /// @notice v7: lets `agent` create jobs that pay `marketplace` a commission of up to `maxCommissionBps` (0 = none).
    function setMarketplaceAllowed(address agent, address marketplace, uint16 maxCommissionBps) external {
        if (marketplace == address(0) || marketplace == agent) revert InvalidAddress();
        if (maxCommissionBps > MAX_COMMISSION_BPS) revert InvalidAmount();
        marketplaceMaxBps[msg.sender][agent][marketplace] = maxCommissionBps;
        emit MarketplaceAllowlistSet(msg.sender, agent, marketplace, maxCommissionBps);
    }

    /// @notice v8: names who must approve deliveries on jobs `agent` funds from now on: the owner itself, or someone else
    ///         such as a finance team's multisig (0 = back to normal). The agent can still create jobs and reclaim expired
    ///         ones, but it cannot approve or dispute them, and silence never releases them.
    function setAgentApprover(address agent, address approver) external {
        if (agent == address(0) || approver == agent) revert InvalidAddress();
        agentApprover[msg.sender][agent] = approver;
        emit AgentApproverSet(msg.sender, agent, approver);
    }

    /// @notice Which arbiters `agent` may name on jobs it funds from the caller's allowance.
    function setArbiterAllowed(address agent, address arbiter, bool allowed) external {
        if (arbiter == address(0) || arbiter == msg.sender || arbiter == agent) revert InvalidAddress();
        arbiterAllowed[msg.sender][agent][arbiter] = allowed;
        emit ArbiterAllowlistSet(msg.sender, agent, arbiter, allowed);
    }

    /// @notice A buyer (the owner, for agent jobs) sets how long it has to review deliveries on jobs funded from now.
    function setReviewPeriod(uint32 period) external {
        if (period < MIN_REVIEW_PERIOD || period > MAX_REVIEW_PERIOD) revert InvalidAmount();
        _reviewPeriods[msg.sender] = period;
        emit ReviewPeriodSet(msg.sender, period);
    }

    /// @notice An arbiter publishes its fee for future jobs. Lower takes effect now; higher after ARBITER_FEE_DELAY.
    ///         Jobs already funded keep the fee they were funded with.
    function setArbiterFee(uint16 feeBps_) external {
        if (feeBps_ > MAX_ARBITER_FEE_BPS) revert InvalidAmount();
        uint16 effective = arbiterFeeBps(msg.sender);
        uint64 effectiveAt;
        if (feeBps_ <= effective) {
            _arbiterFees[msg.sender] = ArbiterFee(feeBps_, 0, 0);
            effectiveAt = uint64(block.timestamp);
        } else {
            effectiveAt = uint64(block.timestamp) + ARBITER_FEE_DELAY;
            _arbiterFees[msg.sender] = ArbiterFee(effective, feeBps_, effectiveAt);
        }
        emit ArbiterFeeSet(msg.sender, feeBps_, effectiveAt);
    }

    // ─────────────────────────── funding ───────────────────────────

    /// @param milestones Amount of each milestone in order; one entry for a single payment. The job total is their sum.
    function createJob(
        address provider,
        address arbiter,
        uint256[] calldata milestones,
        uint64 deadline,
        bytes32 termsHash,
        bytes32 clientRef
    ) external nonReentrant returns (uint256 id) {
        id = _create(msg.sender, address(0), provider, arbiter, milestones, deadline, termsHash, clientRef);
        _pull(id);
    }

    /// @notice v7: createJob with per-job options (see JobOptions). All fields are explicit: there are no defaults.
    function createJobWithOptions(
        address provider,
        address arbiter,
        uint256[] calldata milestones,
        uint64 deadline,
        bytes32 termsHash,
        bytes32 clientRef,
        JobOptions calldata options
    ) external nonReentrant returns (uint256 id) {
        id = _create(msg.sender, address(0), provider, arbiter, milestones, deadline, termsHash, clientRef);
        _setOptions(id, options);
        _pull(id);
    }

    /// @notice Called by an agent key; funds are pulled from `owner`, who must have set a policy for msg.sender.
    function createJobAsAgent(
        address owner,
        address provider,
        address arbiter,
        uint256[] calldata milestones,
        uint64 deadline,
        bytes32 termsHash,
        bytes32 clientRef
    ) external nonReentrant returns (uint256 id) {
        _authorizeSpend(owner, provider, arbiter, milestones);
        id = _create(owner, msg.sender, provider, arbiter, milestones, deadline, termsHash, clientRef);
        address approver = agentApprover[owner][msg.sender];
        if (approver != address(0)) {
            _setOptions(
                id, JobOptions(address(0), 0, true, uint32(ARBITER_TIMEOUT), TIMEOUT_PROVIDER_SHARE_BPS, approver)
            );
        }
        _pull(id);
    }

    /// @notice v7: createJobAsAgent with per-job options. A commission is only allowed to a marketplace the owner has
    ///         approved for this agent, up to the owner's limit.
    function createJobAsAgentWithOptions(
        address owner,
        address provider,
        address arbiter,
        uint256[] calldata milestones,
        uint64 deadline,
        bytes32 termsHash,
        bytes32 clientRef,
        JobOptions calldata options
    ) external nonReentrant returns (uint256 id) {
        _authorizeSpend(owner, provider, arbiter, milestones);
        id = _create(owner, msg.sender, provider, arbiter, milestones, deadline, termsHash, clientRef);
        _setOptions(id, _agentOptions(owner, options));
        _pull(id);
    }

    /// @dev Checks msg.sender's policy from `owner` and records the spend.
    function _authorizeSpend(address owner, address provider, address arbiter, uint256[] calldata milestones) internal {
        uint256 amount = _sum(milestones);
        SpendPolicy memory p = policies[owner][msg.sender];
        if (!p.active || block.timestamp >= p.expiresAt) revert PolicyInactive();
        if (!providerAllowed[owner][msg.sender][provider]) revert ProviderNotAllowed();
        if (!arbiterAllowed[owner][msg.sender][arbiter]) revert ArbiterNotAllowed();
        if (amount > p.perJobCap) revert PerJobCapExceeded();
        uint256 day = dayIndex(block.timestamp);
        uint256 spent = spentPerDay[owner][msg.sender][day] + amount;
        if (spent > p.dailyCap) revert DailyCapExceeded();
        spentPerDay[owner][msg.sender][day] = spent;
    }

    /// @dev Checks the options msg.sender chose against what `owner` allows it, and applies the owner's approver.
    function _agentOptions(address owner, JobOptions memory o) internal view returns (JobOptions memory) {
        if (o.commissionBps > marketplaceMaxBps[owner][msg.sender][o.marketplace]) revert MarketplaceNotAllowed();
        address required = agentApprover[owner][msg.sender];
        // Without a required approver the agent may still hand the decision to its owner, but to nobody else.
        if (o.approver != address(0) && o.approver != (required == address(0) ? owner : required)) {
            revert ApproverNotAllowed();
        }
        if (required != address(0)) {
            // A dispute nobody rules on also pays the provider. The agent may not make that easier than the default.
            if (o.arbiterTimeout < ARBITER_TIMEOUT || o.timeoutProviderShareBps > TIMEOUT_PROVIDER_SHARE_BPS) {
                revert InvalidOptions();
            }
            o.approver = required;
            o.requireApproval = true;
        }
        return o;
    }

    /// @dev v7: validates and stores a new job's options. A commission needs a marketplace and the other way round. The
    ///      marketplace is paid from the provider's side, so like the provider it can never be the arbiter. The approver
    ///      decides for the buyer, so it can be the buyer, but nobody who is paid by the job and not the buyer's agent.
    function _setOptions(uint256 id, JobOptions memory o) internal {
        Job storage job = _jobs[id];
        if ((o.marketplace == address(0)) != (o.commissionBps == 0)) revert InvalidOptions();
        if (o.commissionBps > MAX_COMMISSION_BPS || o.timeoutProviderShareBps > 10_000) revert InvalidOptions();
        if (o.arbiterTimeout < MIN_ARBITER_TIMEOUT || o.arbiterTimeout > MAX_ARBITER_TIMEOUT) revert InvalidOptions();
        if (
            o.marketplace != address(0)
                && (o.marketplace == job.buyer
                    || o.marketplace == job.provider
                    || o.marketplace == job.arbiter
                    || o.marketplace == job.agent)
        ) revert InvalidAddress();
        if (o.approver != address(0)) {
            if (!o.requireApproval) revert InvalidOptions(); // otherwise doing nothing would bypass the approver
            if (
                o.approver == job.provider || o.approver == job.arbiter || o.approver == job.agent
                    || o.approver == o.marketplace
            ) revert InvalidAddress();
        }
        _options[id] = o;
        emit JobOptionsSet(
            id,
            o.marketplace,
            o.commissionBps,
            o.requireApproval,
            o.arbiterTimeout,
            o.timeoutProviderShareBps,
            o.approver
        );
    }

    /// @dev Takes the job's amount from the buyer. Always the last step of creating a job.
    function _pull(uint256 id) internal {
        uint256 amount = _jobs[id].amount;
        uint256 beforeBalance = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(_jobs[id].buyer, address(this), amount);
        if (usdc.balanceOf(address(this)) - beforeBalance != amount) revert FeeOnTransferNotSupported();
    }

    /// @dev Validates the milestone list (1..MAX_MILESTONES entries, each non-zero) and returns the total.
    function _sum(uint256[] calldata milestones) internal pure returns (uint256 total) {
        if (milestones.length == 0 || milestones.length > MAX_MILESTONES) revert InvalidMilestones();
        for (uint256 i; i < milestones.length; ++i) {
            if (milestones[i] == 0) revert InvalidAmount();
            total += milestones[i];
        }
    }

    function _create(
        address buyer,
        address agent,
        address provider,
        address arbiter,
        uint256[] calldata milestones,
        uint64 deadline,
        bytes32 termsHash,
        bytes32 clientRef
    ) internal returns (uint256 id) {
        uint256 amount = _sum(milestones);
        if (provider == address(0) || provider == buyer || provider == agent) {
            revert InvalidAddress();
        }
        // The arbiter must be a third party: never a payer, payee or the buyer's agent.
        if (arbiter == address(0) || arbiter == buyer || arbiter == provider || arbiter == agent) {
            revert InvalidAddress();
        }
        if (amount == 0) revert InvalidAmount();
        if (deadline <= block.timestamp || deadline > block.timestamp + MAX_DURATION) revert InvalidDeadline();
        if (termsHash == bytes32(0) || clientRef == bytes32(0)) revert InvalidCommitment();
        if (jobIdByRef[buyer][clientRef] != 0) revert DuplicateClientRef();

        // Effects only; the caller pulls the funds last (_pull), and the whole tx reverts if that fails or is short.
        id = ++nextId;
        jobIdByRef[buyer][clientRef] = id;
        // Field by field (not a struct literal) to stay within the EVM stack limit.
        Job storage job = _jobs[id];
        job.buyer = buyer;
        job.deadline = deadline;
        job.status = Status.Funded;
        job.provider = provider;
        job.agent = agent;
        job.arbiter = arbiter;
        job.arbiterFeeBps = arbiterFeeBps(arbiter);
        job.reviewPeriod = reviewPeriodOf(buyer);
        job.amount = amount;
        job.termsHash = termsHash;
        job.clientRef = clientRef;
        job.milestoneCount = uint8(milestones.length);
        // A single payment stores no list (saves gas); its one milestone is the job amount.
        if (milestones.length > 1) _milestoneAmounts[id] = milestones;
        emit JobCreated(id, buyer, provider, agent, arbiter, amount, deadline, termsHash, clientRef);
        if (milestones.length > 1) emit MilestonesSet(id, milestones);
    }

    // ─────────────────────────── lifecycle ───────────────────────────

    function _isBuyerSide(Job storage job) internal view returns (bool) {
        return msg.sender == job.buyer || (job.agent != address(0) && msg.sender == job.agent);
    }

    /// @dev v8: who may approve a delivery: the job's approver if it has one, otherwise the buyer side.
    function _isApprover(uint256 id, Job storage job) internal view returns (bool) {
        address approver = _options[id].approver;
        return approver == address(0) ? _isBuyerSide(job) : msg.sender == approver;
    }

    /// @dev v8: who may open or close a dispute for the buyer. The buyer always can; its agent only on jobs without an
    ///      approver, because a dispute is another way to get the provider paid.
    function _canDisputeForBuyer(uint256 id, Job storage job) internal view returns (bool) {
        return msg.sender == job.buyer || _isApprover(id, job);
    }

    /// @notice Provider submits immutable evidence for the current milestone; buyer must still approve quality.
    function deliver(uint256 id, bytes32 evidenceHash) external {
        Job storage job = _jobs[id];
        if (msg.sender != job.provider) revert Forbidden();
        if (job.status != Status.Funded) revert InvalidState();
        if (block.timestamp > job.deadline) revert DeadlinePassed();
        if (evidenceHash == bytes32(0)) revert InvalidCommitment();
        uint256 milestone = job.milestonesPaid;
        job.evidenceHash = evidenceHash;
        if (job.milestoneCount > 1) milestoneEvidence[id][milestone] = evidenceHash; // single payment: evidenceHash only
        job.status = Status.Delivered;
        job.deliveredAt = uint64(block.timestamp);
        emit EvidenceSubmitted(id, evidenceHash, milestone);
    }

    /// @notice Approves the delivered milestone and releases its amount. After the last milestone the job is Paid.
    ///         v8: if the job names an approver, only that address can do this, not the buyer or its agent.
    function approve(uint256 id) external nonReentrant {
        Job storage job = _jobs[id];
        if (!_isApprover(id, job)) revert Forbidden();
        if (job.status != Status.Delivered) revert InvalidState();
        _releaseDelivered(id, job);
    }

    /// @notice v5: once the review period of a delivery has ended without approval or dispute, anyone can release
    ///         that milestone to the provider (usually the provider itself, or a keeper acting for it).
    function releaseAfterReview(uint256 id) external nonReentrant {
        Job storage job = _jobs[id];
        if (job.status != Status.Delivered) revert InvalidState();
        if (_options[id].requireApproval) revert ApprovalRequired();
        if (block.timestamp < uint256(job.deliveredAt) + job.reviewPeriod) revert ReviewPeriodNotOver();
        emit ReleasedAfterReview(id, job.milestonesPaid, msg.sender);
        _releaseDelivered(id, job);
    }

    /// @dev Releases the delivered milestone: the last (or only) one pays out everything still held.
    function _releaseDelivered(uint256 id, Job storage job) internal {
        uint256 milestone = job.milestonesPaid;
        job.deliveredAt = 0;
        if (milestone + 1 == job.milestoneCount) {
            _pay(id, job); // last (or only) milestone: release everything still held
            return;
        }
        uint256 amount = _currentAmount(id, job);
        // Effects before interactions: the next milestone opens before any tokens move.
        job.released += amount;
        job.milestonesPaid = uint8(milestone + 1);
        job.status = Status.Funded;
        (uint256 payout, uint256 fee, uint256 commission) = quoteJobRelease(id, amount);
        emit MilestoneReleased(id, milestone, payout, fee, msg.sender);
        _send(id, job.provider, payout);
        _send(id, treasury, fee);
        _sendCommission(id, commission);
    }

    /// @notice The buyer side can dispute a funded or delivered job, the provider only a delivered one. Only the job's
    ///         named arbiter decides. v8: a dispute is about the current milestone; earlier ones stay as they were settled.
    function dispute(uint256 id) external {
        Job storage job = _jobs[id];
        bool forBuyer = _canDisputeForBuyer(id, job);
        if (!forBuyer && msg.sender != job.provider) revert Forbidden();
        if (job.status != Status.Funded && job.status != Status.Delivered) revert InvalidState();
        // v7: a provider that has not delivered the current milestone cannot dispute. Otherwise it could block the buyer's
        // refund of a missed deadline and collect the timeout share for nothing if the arbiter never ruled.
        if (job.status == Status.Funded && msg.sender == job.provider) revert NothingDelivered();
        // v5: once the review period has passed, the buyer side has accepted the delivery by not responding.
        // v7: unless the job requires explicit approval. Then silence means nothing, and either side can still dispute.
        if (
            job.status == Status.Delivered && forBuyer && !_options[id].requireApproval
                && block.timestamp >= uint256(job.deliveredAt) + job.reviewPeriod
        ) revert ReviewPeriodOver();
        job.status = Status.Disputed;
        job.disputedAt = uint64(block.timestamp);
        emit DisputeOpened(id, msg.sender);
    }

    /// @notice The job's arbiter rules on the disputed milestone: `providerShareBps` of it (after the arbiter's fee) goes
    ///         to the provider, the rest back to the buyer. 10000 = pay in full, 0 = refund in full.
    /// @param endJob v8: true ends the job and returns any later milestones to the buyer whole. False lets the job go on
    ///        with the next milestone. Makes no difference on the last one.
    function resolve(uint256 id, uint16 providerShareBps, bool endJob) external nonReentrant {
        Job storage job = _jobs[id];
        if (job.arbiter == address(0) || msg.sender != job.arbiter) revert Forbidden();
        if (job.status != Status.Disputed) revert InvalidState();
        if (providerShareBps > 10_000) revert InvalidAmount();
        _settleDispute(id, job, providerShareBps, job.arbiterFeeBps, endJob, false);
    }

    /// @notice If the arbiter has not ruled in time, either party can close the dispute with the outcome fixed when the
    ///         job was funded (by default an even split of the disputed milestone after ARBITER_TIMEOUT). The arbiter earns
    ///         no fee. v8: the job ends, and later milestones go back to the buyer.
    function resolveTimedOut(uint256 id) external nonReentrant {
        Job storage job = _jobs[id];
        if (!_canDisputeForBuyer(id, job) && msg.sender != job.provider) revert Forbidden();
        if (job.status != Status.Disputed) revert InvalidState();
        JobOptions memory o = getJobOptions(id);
        if (block.timestamp < uint256(job.disputedAt) + o.arbiterTimeout) revert ArbiterTimeoutNotReached();
        _settleDispute(id, job, o.timeoutProviderShareBps, 0, true, true);
    }

    /// @notice Buyer side can reclaim the unreleased remainder when the provider did not deliver before the deadline.
    function refundExpired(uint256 id) external nonReentrant {
        Job storage job = _jobs[id];
        if (!_isBuyerSide(job)) revert Forbidden();
        if (job.status != Status.Funded) revert InvalidState();
        if (block.timestamp <= job.deadline) revert DeadlineNotPassed();
        _refund(id, job);
    }

    /// @notice Provider may voluntarily refund the unreleased remainder of an open job (including after delivery).
    function providerRefund(uint256 id) external nonReentrant {
        Job storage job = _jobs[id];
        if (msg.sender != job.provider) revert Forbidden();
        if (job.status != Status.Funded && job.status != Status.Delivered) revert InvalidState();
        _refund(id, job);
    }

    /// @dev Releases everything still held: the last (or only) milestone.
    function _pay(uint256 id, Job storage job) internal {
        uint256 amount = job.amount - job.released;
        job.status = Status.Paid; // effects before interactions
        job.released = job.amount;
        job.milestonesPaid = job.milestoneCount;
        (uint256 payout, uint256 fee, uint256 commission) = quoteJobRelease(id, amount);
        emit PaymentReleased(id, payout, fee, msg.sender);
        _send(id, job.provider, payout);
        _send(id, treasury, fee);
        _sendCommission(id, commission);
    }

    /// @dev Divides the disputed milestone: arbiter fee first, then the buyer's refund and the provider's share (minus the
    ///      protocol fee and any commission). Later milestones are either returned whole (endJob) or stay in escrow.
    function _settleDispute(
        uint256 id,
        Job storage job,
        uint16 providerShareBps,
        uint16 feeBps_,
        bool endJob,
        bool timedOut
    ) internal {
        uint256 disputed = _currentAmount(id, job);
        uint256 later = job.amount - job.released - disputed;
        Ruling memory q = _quoteJobRuling(id, disputed, providerShareBps, feeBps_);
        // Effects before interactions.
        if (later == 0 || endJob) {
            q.buyerRefund += later;
            _endDisputed(id, job, providerShareBps, later, timedOut, q);
        } else {
            _continueDisputed(id, job, providerShareBps, disputed, q);
        }
        _send(id, job.provider, q.providerPayout);
        _send(id, treasury, q.protocolFee);
        _send(id, job.buyer, q.buyerRefund);
        _send(id, job.arbiter, q.arbiterFee);
        _sendCommission(id, q.commission);
    }

    /// @dev The ruling ends the job. Paid or Refunded only if everything it covered went one way.
    function _endDisputed(
        uint256 id,
        Job storage job,
        uint16 providerShareBps,
        uint256 later,
        bool timedOut,
        Ruling memory q
    ) internal {
        if (providerShareBps == 0) {
            job.status = Status.Refunded;
        } else if (providerShareBps == 10_000 && later == 0) {
            job.status = Status.Paid;
            job.milestonesPaid = job.milestoneCount;
        } else {
            job.status = Status.Split;
        }
        job.released = job.amount;
        emit DisputeResolved(
            id, providerShareBps, q.providerPayout, q.protocolFee, q.buyerRefund, q.arbiterFee, timedOut, msg.sender
        );
    }

    /// @dev v8: the ruling settles one milestone and opens the next. The provider could not deliver during the dispute,
    ///      so the deadline moves by the time it took.
    function _continueDisputed(uint256 id, Job storage job, uint16 providerShareBps, uint256 disputed, Ruling memory q)
        internal
    {
        uint256 milestone = job.milestonesPaid;
        uint64 deadline = job.deadline + uint64(block.timestamp) - job.disputedAt;
        job.released += disputed;
        job.milestonesPaid = uint8(milestone + 1);
        job.status = Status.Funded;
        job.deadline = deadline;
        job.disputedAt = 0;
        job.deliveredAt = 0;
        emit MilestoneResolved(
            id, milestone, providerShareBps, q.providerPayout, q.protocolFee, q.buyerRefund, q.arbiterFee, deadline
        );
    }

    function _sendCommission(uint256 id, uint256 commission) internal {
        if (commission == 0) return;
        address marketplace = _options[id].marketplace;
        emit CommissionPaid(id, marketplace, commission);
        _send(id, marketplace, commission);
    }

    /// @dev Returns everything still held to the buyer. Milestones already released stay with the provider.
    function _refund(uint256 id, Job storage job) internal {
        uint256 amount = job.amount - job.released;
        job.status = Status.Refunded;
        emit JobRefunded(id, amount, msg.sender);
        _send(id, job.buyer, amount);
    }

    /// @notice v6: pays out `account`'s owed balance to `account` itself. Anyone may call it (a keeper, or the
    ///         account); the funds can only go to that account. Reverts while transfers to it still fail.
    function withdrawOwed(address account) external nonReentrant {
        uint256 amount = owed[account];
        if (amount == 0) revert NothingOwed();
        owed[account] = 0;
        totalOwed -= amount;
        emit OwedWithdrawn(account, amount, msg.sender);
        usdc.safeTransfer(account, amount);
    }

    /// @dev v6: pays `to`, or records the amount as owed if the transfer fails, so one recipient that cannot
    ///      receive (e.g. blocklisted by the token issuer) never blocks the other parties' settlement.
    function _send(uint256 id, address to, uint256 amount) internal {
        if (amount == 0) return;
        uint256 gasBefore = gasleft();
        if (usdc.trySafeTransfer(to, amount)) return;
        // A transfer that ran out of gas leaves at most 1/64 of the gas forwarded. Revert rather than defer, so a
        // caller cannot force a deferral by sending too little gas.
        if (gasleft() <= gasBefore / 63) revert TransferOutOfGas();
        owed[to] += amount;
        totalOwed += amount;
        emit PaymentDeferred(id, to, amount);
    }
}
