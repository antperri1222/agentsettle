// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {AgentEscrow} from "../src/AgentEscrow.sol";
import {BlocklistUSDC} from "./mocks/BlocklistUSDC.sol";

/// @dev Drives random sequences of legitimate and illegitimate actions against the escrow.
contract EscrowHandler is Test {
    AgentEscrow public escrow;
    BlocklistUSDC public token;
    address public buyer;
    address public provider;
    address public arbiter;
    address public stranger;
    address public treasury;

    uint256 public refNonce;
    uint256 public ghostPaidOut; // provider payouts
    uint256 public ghostFees;
    uint256 public ghostRefunded;
    uint256 public ghostFunded;
    uint256 public ghostArbiterFees;
    uint256 public splitRulings; // v4 coverage counters
    uint256 public timedOutCloses;
    uint256 public feeRulings;
    uint256 public reviewReleases;
    uint256 public payCount;
    uint256 public refundCount;
    uint256 public deferrals; // v6 coverage counters
    uint256 public withdrawals;
    uint256 public ghostCommission; // v7 coverage counters
    uint256 public commissionJobs;
    uint256 public customTimeouts;
    uint256 public blockedAutoReleases;
    address public market = makeAddr("market");
    uint256 public continuedRulings; // v8 coverage counters
    uint256 public endedEarly;
    uint256 public approverReleases;
    address public approver = makeAddr("approver");
    address public agent = makeAddr("inv-agent");
    mapping(uint256 => uint8) public settledCount; // id => number of terminal transitions observed

    constructor(AgentEscrow e, BlocklistUSDC t, address b, address p, address a, address tr) {
        escrow = e;
        token = t;
        buyer = b;
        provider = p;
        arbiter = a;
        treasury = tr;
        stranger = makeAddr("inv-stranger");
    }

    function _pick(uint256 seed) internal view returns (uint256) {
        uint256 n = escrow.nextId();
        return n == 0 ? 0 : (seed % n) + 1;
    }

    /// ~70% of calls come from the role that is allowed to act; the rest from a random (often wrong) actor.
    function _who(uint256 seed, address intended) internal view returns (address) {
        if (seed % 10 < 7) return intended;
        uint256 r = (seed / 10) % 6;
        return r == 0 ? buyer : r == 1 ? provider : r == 2 ? arbiter : r == 3 ? approver : r == 4 ? agent : stranger;
    }

    function _pickOpen(uint256 seed) internal view returns (uint256) {
        // bias toward the most recent jobs so lifecycles progress instead of scattering
        uint256 n = escrow.nextId();
        if (n == 0) return 0;
        uint256 window = n < 4 ? n : 4;
        return n - (seed % window);
    }

    function create(uint256 amount, uint32 duration, uint8 parts, uint256 optSeed) external {
        amount = bound(amount, 3, 20_000_000);
        if (token.balanceOf(buyer) < amount) return;
        duration = uint32(bound(duration, 1, 30 days));
        // 1-3 milestones with an uneven split, summing exactly to `amount`
        uint256 n = bound(parts, 1, 3);
        uint256[] memory ms = new uint256[](n);
        uint256 left = amount;
        for (uint256 i; i + 1 < n; ++i) {
            ms[i] = left / (n - i + 1) + 1;
            left -= ms[i];
        }
        ms[n - 1] = left;
        if (optSeed % 3 != 0) return _createWithOptions(ms, amount, uint64(block.timestamp + duration), optSeed / 3);
        vm.prank(buyer);
        try escrow.createJob(provider, arbiter, ms, uint64(block.timestamp + duration), keccak256("t"), bytes32(++refNonce)) {
            ghostFunded += amount;
        } catch {} // fails while the buyer is blocklisted
    }

    /// v8: the agent funds a job from the buyer's allowance; the buyer has named an approver for it (see setUp).
    function createAsAgent(uint256 amount, uint256 seed) external {
        amount = bound(amount, 3, 20_000_000);
        if (token.balanceOf(buyer) < amount) return;
        uint256[] memory ms = new uint256[](2);
        ms[0] = amount / 2;
        ms[1] = amount - ms[0];
        vm.prank(agent);
        try escrow.createJobAsAgent(
            buyer, provider, arbiter, ms, uint64(block.timestamp + 1 + seed % 20 days), keccak256("t"), bytes32(++refNonce)
        ) returns (uint256 id) {
            ghostFunded += amount;
            assertEq(escrow.getJobOptions(id).approver, approver);
        } catch {}
    }

    /// v7: random options, sometimes invalid (which must revert and take nothing).
    function _createWithOptions(uint256[] memory ms, uint256 amount, uint64 deadline, uint256 seed) internal {
        AgentEscrow.JobOptions memory o;
        if (seed % 4 != 0) {
            o.marketplace = market;
            o.commissionBps = uint16(bound(seed >> 8, 1, 3100));
        }
        o.requireApproval = (seed >> 24) % 3 == 0;
        o.arbiterTimeout = uint32(bound(seed >> 32, 6 days, 40 days));
        uint256 k = (seed >> 64) % 4;
        o.timeoutProviderShareBps = k == 0 ? 0 : k == 1 ? 10_000 : uint16(bound(seed >> 72, 0, 10_000));
        uint256 who = (seed >> 90) % 3;
        if (who == 0) o.approver = approver; // fails unless requireApproval is set too
        if (who == 1) o.approver = buyer;
        vm.prank(buyer);
        try escrow.createJobWithOptions(provider, arbiter, ms, deadline, keccak256("t"), bytes32(++refNonce), o) {
            assertTrue(o.approver == address(0) || o.requireApproval);
            ghostFunded += amount;
            if (o.commissionBps > 0) commissionJobs++;
            assertLe(o.commissionBps, 3000);
            assertGe(o.arbiterTimeout, 7 days);
        } catch {}
    }

    /// v6: the token issuer blocks or unblocks a party (blocks are rarer than unblocks, so jobs keep settling).
    function setBlocked(uint8 whoSeed, uint8 onSeed) external {
        uint256 r = whoSeed % 5;
        address who = r == 0 ? buyer : r == 1 ? provider : r == 2 ? arbiter : r == 3 ? treasury : market;
        token.setBlocked(who, onSeed % 3 == 0);
    }

    /// v6: anyone pays out a party's owed balance (fails while that party is still blocked).
    function withdrawOwed(uint8 whoSeed, uint256 callerSeed) external {
        address[5] memory parties = [buyer, provider, arbiter, treasury, market];
        address who = parties[whoSeed % 5];
        // Prefer a party that is actually owed something, and usually let the issuer unblock it first.
        for (uint256 i; i < 5; ++i) {
            address p = parties[(uint256(whoSeed) + i) % 5];
            if (escrow.owed(p) > 0) {
                who = p;
                if (callerSeed % 3 != 0) token.setBlocked(p, false);
                break;
            }
        }
        uint256 before = escrow.owed(who);
        vm.prank(_who(callerSeed, who));
        try escrow.withdrawOwed(who) {
            withdrawals++;
            assertEq(escrow.owed(who), 0);
            assertGt(before, 0);
        } catch {}
    }

    function deliver(uint256 seed, uint256 whoSeed) external {
        uint256 id = seed % 2 == 0 ? _pickOpen(seed / 2) : _pick(seed / 2);
        vm.prank(_who(whoSeed, provider));
        try escrow.deliver(id, keccak256(abi.encode(id))) {} catch {}
    }

    function approve(uint256 seed, uint256 whoSeed) external {
        _settle(seed, whoSeed, 0, false);
    }

    function dispute(uint256 seed, uint256 whoSeed) external {
        uint256 id = seed % 2 == 0 ? _pickOpen(seed / 2) : _pick(seed / 2);
        address who = _who(whoSeed, whoSeed % 2 == 0 ? buyer : provider);
        AgentEscrow.Status before = escrow.getJob(id).status;
        vm.prank(who);
        try escrow.dispute(id) {
            // v7: a provider only ever gets into a dispute with a delivery on record.
            if (who == provider) assertEq(uint8(before), uint8(AgentEscrow.Status.Delivered));
            assertTrue(who != agent, "an agent with an approver never opens a dispute");
        } catch {}
    }

    uint16 internal nextShare;
    bool internal nextEnd;

    /// v4: any split from 0% to 100% (sometimes out of range, which must revert).
    function resolve(uint256 seed, uint256 whoSeed, uint16 shareSeed) external {
        nextShare = uint16(bound(shareSeed, 0, 10_200));
        nextEnd = whoSeed % 2 == 0;
        _settle(seed, whoSeed, 1, false);
    }

    /// v4: closing a dispute the arbiter never ruled on (only after ARBITER_TIMEOUT).
    function resolveTimedOut(uint256 seed, uint256 whoSeed) external {
        if (whoSeed % 3 != 0) vm.warp(block.timestamp + 30 days); // usually let the arbiter's window run out first
        _settle(seed, whoSeed, 4, false);
    }

    /// v4: the arbiter changes its published fee (sometimes above the cap, which must revert).
    function setArbiterFee(uint16 feeSeed, uint256 whoSeed) external {
        vm.prank(_who(whoSeed, arbiter));
        try escrow.setArbiterFee(uint16(bound(feeSeed, 0, 600))) {} catch {}
    }

    /// v5: release a delivery whose review period ran out (usually after letting it run out).
    function releaseAfterReview(uint256 seed, uint256 whoSeed) external {
        if (whoSeed % 3 != 0) vm.warp(block.timestamp + 3 days);
        _settle(seed, whoSeed, 5, true);
    }

    function warpLong(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1 days, 31 days));
    }

    function refundExpired(uint256 seed, uint256 whoSeed) external {
        _settle(seed, whoSeed, 2, false);
    }

    function providerRefund(uint256 seed, uint256 whoSeed) external {
        _settle(seed, whoSeed, 3, false);
    }

    function warp(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 3 days));
    }

    /// Works out a ruling independently of the contract's own quote functions, so the two are checked against each other.
    function _recordRuling(uint256 id, AgentEscrow.Job memory before, uint256 amount, bool timedOut) internal {
        AgentEscrow.JobOptions memory o = escrow.getJobOptions(id);
        uint256 a = timedOut ? 0 : (amount * before.arbiterFeeBps) / 10_000;
        uint256 gross = ((amount - a) * (timedOut ? o.timeoutProviderShareBps : nextShare)) / 10_000;
        uint256 fee = (gross * escrow.feeBps()) / 10_000;
        uint256 c = (gross * o.commissionBps) / 10_000;
        ghostPaidOut += gross - fee - c;
        ghostFees += fee;
        ghostCommission += c;
        ghostRefunded += amount - a - gross;
        ghostArbiterFees += a;
        if (a > 0) feeRulings++;
        if (timedOut) {
            timedOutCloses++;
            assertGe(block.timestamp, uint256(before.disputedAt) + o.arbiterTimeout);
            if (o.timeoutProviderShareBps != 5000) customTimeouts++;
        }
    }

    function _intended(uint8 kind, uint256 id, uint256 whoSeed) internal view returns (address) {
        if (kind == 1) return arbiter;
        if (kind == 3 || kind == 5) return provider;
        if (kind == 4) return whoSeed % 2 == 0 ? buyer : provider;
        address named = escrow.getJobOptions(id).approver;
        return kind == 0 && named != address(0) && whoSeed % 4 != 0 ? named : buyer;
    }

    function _checkApprover(uint256 id, address caller) internal {
        address named = escrow.getJobOptions(id).approver;
        assertEq(caller, named == address(0) ? buyer : named);
        if (named != address(0)) approverReleases++;
    }

    /// What an action moves: an approval or ruling only the current milestone, a refund everything still held.
    function _amounts(uint256 id, AgentEscrow.Job memory j, bool oneMilestone) internal view returns (uint256 amount, uint256 later) {
        amount = j.amount - j.released;
        if (!oneMilestone) return (amount, 0);
        (uint256[] memory ms,) = escrow.getMilestones(id);
        later = amount - ms[j.milestonesPaid];
        amount = ms[j.milestonesPaid];
    }

    /// v8: a ruling either ends the job (later milestones go back whole) or opens the next milestone.
    function _checkRuling(uint256 id, AgentEscrow.Job memory before, uint256 later, bool timedOut) internal {
        if (timedOut || nextEnd || later == 0) {
            ghostRefunded += later;
            if (later > 0) endedEarly++;
            assertEq(escrow.remaining(id), 0);
            return;
        }
        continuedRulings++;
        AgentEscrow.Job memory j = escrow.getJob(id);
        assertEq(uint8(j.status), uint8(AgentEscrow.Status.Funded));
        assertEq(j.milestonesPaid, before.milestonesPaid + 1);
        assertEq(j.amount - j.released, later);
        assertEq(j.deadline - before.deadline, block.timestamp - before.disputedAt);
    }

    function _settle(uint256 seed, uint256 whoSeed, uint8 kind, bool pay) internal {
        uint256 id = seed % 2 == 0 ? _pickOpen(seed / 2) : _pick(seed / 2);
        if (id == 0) return;
        AgentEscrow.Job memory before = escrow.getJob(id);
        bool open = uint8(before.status) >= 1 && uint8(before.status) <= 3; // a finished job must refuse every action
        (uint256 amount, uint256 later) = _amounts(id, before, open && kind != 2 && kind != 3);
        address caller = _who(whoSeed, _intended(kind, id, whoSeed));
        uint256 owedBefore = escrow.totalOwed();
        vm.prank(caller);
        bool ok;
        if (kind == 0) {
            try escrow.approve(id) {
                ok = true;
                // v8: with a named approver, nobody else ever releases a payment.
                _checkApprover(id, caller);
                pay = true;
            } catch {}
        } else if (kind == 1) {
            try escrow.resolve(id, nextShare, nextEnd) {
                ok = true;
            } catch {}
        } else if (kind == 5) {
            try escrow.releaseAfterReview(id) {
                ok = true;
                pay = true;
                // Only possible once the buyer's review period for this delivery has ended.
                assertGe(block.timestamp, uint256(before.deliveredAt) + before.reviewPeriod);
                assertFalse(escrow.getJobOptions(id).requireApproval, "silence never releases these");
                reviewReleases++;
            } catch (bytes memory err) {
                if (bytes4(err) == AgentEscrow.ApprovalRequired.selector) blockedAutoReleases++;
            }
        } else if (kind == 4) {
            try escrow.resolveTimedOut(id) {
                ok = true;
            } catch {}
        } else if (kind == 2) {
            try escrow.refundExpired(id) {
                ok = true;
                pay = false;
            } catch {}
        } else {
            try escrow.providerRefund(id) {
                ok = true;
                pay = false;
            } catch {}
        }
        if (!ok) return;
        assertTrue(open);
        if (escrow.totalOwed() > owedBefore) deferrals++;
        AgentEscrow.Status after_ = escrow.getJob(id).status;
        if (after_ == AgentEscrow.Status.Paid || after_ == AgentEscrow.Status.Refunded || after_ == AgentEscrow.Status.Split) {
            settledCount[id]++;
        }
        if (kind == 1 || kind == 4) {
            if (after_ == AgentEscrow.Status.Split && kind == 1) splitRulings++;
            _recordRuling(id, before, amount, kind == 4);
            _checkRuling(id, before, later, kind == 4);
            return;
        }
        if (pay) {
            (uint256 payout, uint256 fee, uint256 c) = escrow.quoteJobRelease(id, amount);
            ghostCommission += c;
            ghostPaidOut += payout;
            ghostFees += fee;
            payCount++;
        } else {
            ghostRefunded += amount;
            refundCount++;
        }
    }
}

contract AgentEscrowInvariantTest is Test {
    AgentEscrow internal escrow;
    BlocklistUSDC internal token;
    EscrowHandler internal handler;
    address internal buyer = makeAddr("buyer");
    address internal provider = makeAddr("provider");
    address internal treasury = makeAddr("treasury");
    address internal arbiter = makeAddr("arbiter");
    uint256 internal constant START = 1_000_000_000;

    function setUp() public {
        vm.warp(1_750_000_000);
        token = new BlocklistUSDC();
        escrow = new AgentEscrow(address(token), treasury, 100);
        token.mint(buyer, START);
        vm.prank(buyer);
        token.approve(address(escrow), type(uint256).max);
        // The arbiter charges 2% from the start, so rulings exercise the fee path; the handler changes it at times.
        vm.prank(arbiter);
        escrow.setArbiterFee(200);
        vm.warp(block.timestamp + 7 days);
        handler = new EscrowHandler(escrow, token, buyer, provider, arbiter, treasury);
        // v8: an agent with a budget whose jobs must be approved by someone else.
        vm.startPrank(buyer);
        escrow.setPolicy(handler.agent(), 20_000_000, 200_000_000, uint64(block.timestamp + 3650 days));
        escrow.setProviderAllowed(handler.agent(), provider, true);
        escrow.setArbiterAllowed(handler.agent(), arbiter, true);
        escrow.setAgentApprover(handler.agent(), handler.approver());
        vm.stopPrank();
        targetContract(address(handler));
    }

    /// Escrow holds exactly the sum of open (non-terminal) job amounts plus everything owed (v6).
    function invariant_escrowBalanceEqualsOpenJobs() public view {
        uint256 open;
        uint256 n = escrow.nextId();
        for (uint256 id = 1; id <= n; id++) {
            AgentEscrow.Job memory j = escrow.getJob(id);
            if (
                j.status == AgentEscrow.Status.Funded || j.status == AgentEscrow.Status.Delivered
                    || j.status == AgentEscrow.Status.Disputed
            ) open += j.amount - j.released;
        }
        assertEq(token.balanceOf(address(escrow)), open + escrow.totalOwed());
    }

    /// v6: totalOwed is exactly the sum of the parties' owed balances (only these five can ever be owed).
    function invariant_owedSumsUp() public view {
        assertEq(
            escrow.totalOwed(),
            escrow.owed(buyer) + escrow.owed(provider) + escrow.owed(arbiter) + escrow.owed(treasury)
                + escrow.owed(handler.market())
        );
    }

    /// No value is created or destroyed across all participants.
    function invariant_totalConservation() public view {
        uint256 sum = token.balanceOf(buyer) + token.balanceOf(provider) + token.balanceOf(treasury)
            + token.balanceOf(arbiter) + token.balanceOf(handler.market()) + token.balanceOf(address(escrow));
        // v7: the marketplace has received (or is owed) exactly its commissions.
        assertEq(token.balanceOf(handler.market()) + escrow.owed(handler.market()), handler.ghostCommission());
        assertEq(sum, START);
        assertEq(token.balanceOf(arbiter) + escrow.owed(arbiter), handler.ghostArbiterFees());
    }

    /// Ledger matches ghost accounting from successful calls. A party's entitlement is what it holds plus what
    /// it is owed (v6), so a deferred payout counts as paid to it, never as lost.
    function invariant_ghostAccounting() public view {
        assertEq(token.balanceOf(provider) + escrow.owed(provider), handler.ghostPaidOut());
        assertEq(token.balanceOf(treasury) + escrow.owed(treasury), handler.ghostFees());
        assertEq(
            token.balanceOf(address(escrow)),
            handler.ghostFunded() - handler.ghostPaidOut() - handler.ghostFees() - handler.ghostRefunded()
                - handler.ghostArbiterFees() - handler.ghostCommission() + escrow.totalOwed()
        );
    }

    /// Released never exceeds the total, and milestones advance within bounds.
    function invariant_milestoneBounds() public view {
        uint256 n = escrow.nextId();
        for (uint256 id = 1; id <= n; id++) {
            AgentEscrow.Job memory j = escrow.getJob(id);
            assertLe(j.released, j.amount);
            assertLe(j.milestonesPaid, j.milestoneCount);
            if (j.status == AgentEscrow.Status.Paid || j.status == AgentEscrow.Status.Split) assertEq(j.released, j.amount);
            assertLe(j.arbiterFeeBps, escrow.MAX_ARBITER_FEE_BPS());
            if (j.status == AgentEscrow.Status.Disputed) assertGt(j.disputedAt, 0);
        }
    }

    uint256 internal totSplit;
    uint256 internal totTimeout;
    uint256 internal totFee;

    function afterInvariant() public {
        totSplit += handler.splitRulings();
        totTimeout += handler.timedOutCloses();
        totFee += handler.feeRulings();
        emit log_named_string("v7 commission jobs / custom timeouts / auto-releases refused", string.concat(vm.toString(handler.commissionJobs()), " / ", vm.toString(handler.customTimeouts()), " / ", vm.toString(handler.blockedAutoReleases())));
        emit log_named_string("v8 rulings that continued / ended early / releases by an approver", string.concat(vm.toString(handler.continuedRulings()), " / ", vm.toString(handler.endedEarly()), " / ", vm.toString(handler.approverReleases())));
        emit log_named_uint("v5 releases after review", handler.reviewReleases());
        emit log_named_string("v6 deferred settlements / owed withdrawals", string.concat(vm.toString(handler.deferrals()), " / ", vm.toString(handler.withdrawals())));
        emit log_named_string("v4 paths hit (split rulings / timed-out closes / rulings with a fee)", string.concat(vm.toString(handler.splitRulings()), " / ", vm.toString(handler.timedOutCloses()), " / ", vm.toString(handler.feeRulings())));
    }

    /// Each job settles at most once.
    function invariant_settleAtMostOnce() public view {
        uint256 n = escrow.nextId();
        for (uint256 id = 1; id <= n; id++) {
            assertLe(handler.settledCount(id), 1);
        }
    }
}
