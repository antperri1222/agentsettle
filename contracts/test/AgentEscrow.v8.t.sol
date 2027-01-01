// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {AgentEscrow} from "../src/AgentEscrow.sol";
import {BlocklistUSDC} from "./mocks/BlocklistUSDC.sol";

/// v8: separate approval (an agent can buy but not release payment) and disputes about one milestone.
contract AgentEscrowV8Test is Test {
    BlocklistUSDC internal token;
    AgentEscrow internal escrow;
    address internal owner = makeAddr("owner");
    address internal agent = makeAddr("agent");
    address internal finance = makeAddr("finance");
    address internal provider = makeAddr("provider");
    address internal arbiter = makeAddr("arbiter");
    address internal market = makeAddr("market");
    address internal treasury = makeAddr("treasury");
    bytes32 internal constant TERMS = keccak256("terms");
    bytes32 internal constant EVIDENCE = keccak256("evidence");
    uint256 internal refs;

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

    function setUp() public {
        vm.warp(1_750_000_000);
        token = new BlocklistUSDC();
        escrow = new AgentEscrow(address(token), treasury, 100);
        token.mint(owner, 1_000_000e6);
        vm.prank(arbiter);
        escrow.setArbiterFee(200);
        vm.warp(block.timestamp + 7 days);
        vm.startPrank(owner);
        token.approve(address(escrow), type(uint256).max);
        escrow.setPolicy(agent, 1000e6, 10_000e6, uint64(block.timestamp + 365 days));
        escrow.setProviderAllowed(agent, provider, true);
        escrow.setArbiterAllowed(agent, arbiter, true);
        escrow.setMarketplaceAllowed(agent, market, 1000);
        vm.stopPrank();
    }

    function _std() internal pure returns (AgentEscrow.JobOptions memory) {
        return AgentEscrow.JobOptions(address(0), 0, false, 30 days, 5000, address(0));
    }

    function _ms(uint256 n) internal pure returns (uint256[] memory r) {
        r = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            r[i] = 100e6;
        }
    }

    function _agentJob(uint256 n) internal returns (uint256) {
        bytes32 ref = bytes32(++refs);
        vm.prank(agent);
        return escrow.createJobAsAgent(owner, provider, arbiter, _ms(n), uint64(block.timestamp + 20 days), TERMS, ref);
    }

    function _agentJob(AgentEscrow.JobOptions memory o, bytes4 err) internal returns (uint256) {
        bytes32 ref = bytes32(++refs);
        uint256[] memory ms = _ms(1);
        if (err != bytes4(0)) vm.expectRevert(err);
        vm.prank(agent);
        return escrow.createJobAsAgentWithOptions(
            owner, provider, arbiter, ms, uint64(block.timestamp + 20 days), TERMS, ref, o
        );
    }

    function _ownerJob(uint256 n, AgentEscrow.JobOptions memory o, bytes4 err) internal returns (uint256) {
        bytes32 ref = bytes32(++refs);
        uint256[] memory ms = _ms(n);
        if (err != bytes4(0)) vm.expectRevert(err);
        vm.prank(owner);
        return escrow.createJobWithOptions(provider, arbiter, ms, uint64(block.timestamp + 20 days), TERMS, ref, o);
    }

    function _deliver(uint256 id) internal {
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
    }

    function _name(address approver) internal {
        vm.prank(owner);
        escrow.setAgentApprover(agent, approver);
    }

    function _status(uint256 id) internal view returns (uint8) {
        return uint8(escrow.getJob(id).status);
    }

    // ───────────── separate approval ─────────────

    function testAgentCanBuyButOnlyTheApproverReleasesPayment() public {
        _name(finance);
        uint256 id = _agentJob(1);
        AgentEscrow.JobOptions memory o = escrow.getJobOptions(id);
        assertEq(o.approver, finance);
        assertTrue(o.requireApproval);
        assertEq(o.arbiterTimeout, 30 days);
        assertEq(o.timeoutProviderShareBps, 5000);
        _deliver(id);

        address[4] memory others = [agent, owner, provider, arbiter];
        for (uint256 i; i < 4; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(AgentEscrow.Forbidden.selector);
            escrow.approve(id);
        }
        vm.prank(finance);
        escrow.approve(id);
        assertEq(token.balanceOf(provider), 99e6);
    }

    function testDoingNothingDoesNotReleaseAnApproversJob() public {
        _name(owner);
        uint256 id = _agentJob(1);
        _deliver(id);
        assertEq(escrow.reviewEndsAt(id), 0);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(AgentEscrow.ApprovalRequired.selector);
        escrow.releaseAfterReview(id);
        vm.prank(owner);
        escrow.approve(id); // the owner itself can be the approver
        assertEq(token.balanceOf(provider), 99e6);
    }

    /// A dispute is another way to get the provider paid (by a ruling, or by nobody ruling), so the agent can't start one.
    function testAgentCannotUseADisputeToGetAroundTheApprover() public {
        _name(finance);
        uint256 id = _agentJob(1);
        vm.prank(agent);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.dispute(id); // before the delivery
        _deliver(id);
        vm.prank(agent);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.dispute(id); // after it
        vm.prank(provider);
        escrow.dispute(id);
        vm.warp(block.timestamp + 30 days);
        vm.prank(agent);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.resolveTimedOut(id);
    }

    function testApproverAndOwnerCanBothDispute() public {
        _name(finance);
        uint256 a = _agentJob(1);
        uint256 b = _agentJob(1);
        _deliver(a);
        vm.warp(block.timestamp + 10 days); // no review deadline on these jobs
        vm.prank(finance);
        escrow.dispute(a);
        vm.prank(owner);
        escrow.dispute(b);
        vm.warp(block.timestamp + 30 days);
        vm.prank(finance);
        escrow.resolveTimedOut(a);
        assertEq(_status(a), uint8(AgentEscrow.Status.Split));
    }

    function testAgentCanStillReclaimAnExpiredJobForItsOwner() public {
        _name(finance);
        uint256 before = token.balanceOf(owner);
        uint256 id = _agentJob(1);
        vm.warp(block.timestamp + 21 days);
        vm.prank(finance);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.refundExpired(id);
        vm.prank(agent);
        escrow.refundExpired(id);
        assertEq(token.balanceOf(owner), before);
    }

    function testAgentCannotPickOrWeakenItsApprover() public {
        _name(finance);
        AgentEscrow.JobOptions memory o = _std();
        uint256 id = _agentJob(o, 0);
        assertEq(escrow.getJobOptions(id).approver, finance, "added even if the agent leaves it out");
        assertTrue(escrow.getJobOptions(id).requireApproval);

        o.approver = finance;
        _agentJob(o, 0);
        o.approver = owner;
        _agentJob(o, AgentEscrow.ApproverNotAllowed.selector);
        o.approver = agent;
        _agentJob(o, AgentEscrow.ApproverNotAllowed.selector);
        o.approver = address(0);
        o.timeoutProviderShareBps = 5001; // would pay the provider more if the arbiter never rules
        _agentJob(o, AgentEscrow.InvalidOptions.selector);
        o.timeoutProviderShareBps = 0;
        o.arbiterTimeout = 30 days - 1; // or sooner
        _agentJob(o, AgentEscrow.InvalidOptions.selector);
        o.arbiterTimeout = 60 days;
        _agentJob(o, 0);
    }

    function testWithoutARequiredApproverAnAgentMayOnlyNameItsOwner() public {
        AgentEscrow.JobOptions memory o = _std();
        o.approver = finance;
        o.requireApproval = true;
        _agentJob(o, AgentEscrow.ApproverNotAllowed.selector);
        o.approver = owner;
        uint256 id = _agentJob(o, 0);
        _deliver(id);
        vm.prank(agent);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.approve(id);
        vm.prank(owner);
        escrow.approve(id);
    }

    function testChangingTheApproverOnlyAffectsNewJobs() public {
        uint256 first = _agentJob(1);
        _name(finance);
        uint256 second = _agentJob(1);
        _name(address(0));
        uint256 third = _agentJob(1);
        _deliver(first);
        _deliver(second);
        _deliver(third);
        vm.startPrank(agent);
        escrow.approve(first);
        escrow.approve(third);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.approve(second);
        vm.stopPrank();
        assertEq(escrow.getJobOptions(third).approver, address(0));
    }

    function testApproverSettingIsPerOwner() public {
        address mallory = makeAddr("mallory");
        vm.prank(mallory);
        escrow.setAgentApprover(agent, mallory);
        assertEq(escrow.agentApprover(owner, agent), address(0));
        uint256 id = _agentJob(1);
        assertEq(escrow.getJobOptions(id).approver, address(0));
    }

    function testApproverCannotBeTheAgentOrAnyoneTheJobPays() public {
        vm.startPrank(owner);
        vm.expectRevert(AgentEscrow.InvalidAddress.selector);
        escrow.setAgentApprover(agent, agent);
        vm.expectRevert(AgentEscrow.InvalidAddress.selector);
        escrow.setAgentApprover(address(0), finance);
        vm.stopPrank();
        address[2] memory paid = [provider, arbiter];
        for (uint256 i; i < 2; ++i) {
            _name(paid[i]);
            uint256[] memory ms = _ms(1);
            vm.prank(agent);
            vm.expectRevert(AgentEscrow.InvalidAddress.selector);
            escrow.createJobAsAgent(owner, provider, arbiter, ms, uint64(block.timestamp + 1 days), TERMS, bytes32("x"));
        }
        _name(market);
        AgentEscrow.JobOptions memory o = _std();
        o.marketplace = market;
        o.commissionBps = 500;
        _agentJob(o, AgentEscrow.InvalidAddress.selector);
    }

    function testABuyerCanNameAnApproverForItsOwnJob() public {
        AgentEscrow.JobOptions memory o = _std();
        o.approver = finance;
        _ownerJob(1, o, AgentEscrow.InvalidOptions.selector); // silence would otherwise release it
        o.requireApproval = true;
        uint256 id = _ownerJob(1, o, 0);
        _deliver(id);
        vm.prank(owner);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.approve(id);
        vm.prank(finance);
        escrow.approve(id);
        assertEq(token.balanceOf(provider), 99e6);
    }

    // ───────────── disputes about one milestone ─────────────

    /// The example a marketplace asked for: $300 in three parts, the first approved, the second split, the third canceled.
    function testSplitOneMilestoneAndCancelTheRest() public {
        AgentEscrow.JobOptions memory o = _std();
        o.marketplace = market;
        o.commissionBps = 1000;
        uint256 before = token.balanceOf(owner);
        uint256 id = _ownerJob(3, o, 0);
        _deliver(id);
        vm.prank(owner);
        escrow.approve(id);
        _deliver(id);
        vm.prank(owner);
        escrow.dispute(id);
        (uint256 p, uint256 f, uint256 c, uint256 r, uint256 a) = escrow.quoteJobRuling(id, 6000, true);
        vm.prank(arbiter);
        escrow.resolve(id, 6000, true);
        // Milestone 2: 2 to the arbiter, then 60% of 98 = 58.8 to the provider's side, 39.2 back. Milestone 3: 100 back.
        assertEq(token.balanceOf(arbiter), 2e6, "the fee is on the disputed milestone only");
        assertEq(token.balanceOf(provider), 89e6 + 52.332e6);
        assertEq(token.balanceOf(market), 10e6 + 5.88e6);
        assertEq(token.balanceOf(treasury), 1e6 + 0.588e6);
        assertEq(before - token.balanceOf(owner), 300e6 - 139.2e6);
        assertEq(abi.encode(p, f, c, r, a), abi.encode(52.332e6, 0.588e6, 5.88e6, 139.2e6, 2e6));
        assertEq(_status(id), uint8(AgentEscrow.Status.Split));
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testRuleOnOneMilestoneAndContinue() public {
        uint256 id = _ownerJob(3, _std(), 0);
        uint64 deadline = escrow.getJob(id).deadline;
        _deliver(id);
        vm.prank(owner);
        escrow.dispute(id);
        vm.warp(block.timestamp + 5 days);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit MilestoneResolved(id, 0, 5000, 48.51e6, 0.49e6, 49e6, 2e6, deadline + 5 days);
        vm.prank(arbiter);
        escrow.resolve(id, 5000, false);

        AgentEscrow.Job memory j = escrow.getJob(id);
        assertEq(uint8(j.status), uint8(AgentEscrow.Status.Funded));
        assertEq(j.milestonesPaid, 1);
        assertEq(escrow.remaining(id), 200e6, "the other milestones are untouched");
        assertEq(j.disputedAt, 0);
        assertEq(j.deadline, deadline + 5 days, "the provider gets back the time the dispute took");

        _deliver(id);
        vm.prank(owner);
        escrow.approve(id);
        _deliver(id);
        vm.prank(owner);
        escrow.approve(id);
        assertEq(_status(id), uint8(AgentEscrow.Status.Paid));
        assertEq(token.balanceOf(provider), 48.51e6 + 198e6);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testAfterARulingTheRestCanBeCanceledExpiredOrDisputedAgain() public {
        uint256[3] memory ids;
        for (uint256 i; i < 3; ++i) {
            ids[i] = _ownerJob(3, _std(), 0);
            _deliver(ids[i]);
            vm.prank(owner);
            escrow.dispute(ids[i]);
            vm.prank(arbiter);
            escrow.resolve(ids[i], 0, false);
            vm.prank(arbiter);
            vm.expectRevert(AgentEscrow.InvalidState.selector);
            escrow.resolve(ids[i], 10_000, true); // one ruling per dispute
        }
        uint256 before = token.balanceOf(owner);
        vm.prank(provider);
        escrow.providerRefund(ids[0]);
        assertEq(token.balanceOf(owner) - before, 200e6);
        vm.prank(owner);
        escrow.dispute(ids[1]); // the next milestone, not delivered yet
        vm.prank(arbiter);
        escrow.resolve(ids[1], 0, true);
        assertEq(_status(ids[1]), uint8(AgentEscrow.Status.Refunded));
        vm.warp(block.timestamp + 21 days);
        vm.prank(owner);
        escrow.refundExpired(ids[2]);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    /// Before v8, a provider could deliver the first of many milestones, dispute it, and get half of all of them if the
    /// arbiter never ruled.
    function testATimeoutNeverPaysForUndeliveredMilestones() public {
        uint256 before = token.balanceOf(owner);
        uint256 id = _ownerJob(10, _std(), 0);
        _deliver(id);
        vm.startPrank(provider);
        escrow.dispute(id);
        vm.warp(block.timestamp + 30 days);
        escrow.resolveTimedOut(id);
        vm.stopPrank();
        assertEq(token.balanceOf(provider), 49.5e6, "half of the one milestone it delivered");
        assertEq(before - token.balanceOf(owner), 50e6);
        assertEq(_status(id), uint8(AgentEscrow.Status.Split));
    }

    function testFinalStatusSaysWhatTheLastRulingDid() public {
        uint16[3] memory shares = [uint16(0), 10_000, 10_000];
        uint256[3] memory counts = [uint256(2), 2, 1];
        uint8[3] memory want =
            [uint8(AgentEscrow.Status.Refunded), uint8(AgentEscrow.Status.Split), uint8(AgentEscrow.Status.Paid)];
        for (uint256 i; i < 3; ++i) {
            uint256 id = _ownerJob(counts[i], _std(), 0);
            _deliver(id);
            vm.prank(owner);
            escrow.dispute(id);
            vm.prank(arbiter);
            escrow.resolve(id, shares[i], true);
            assertEq(_status(id), want[i]);
            assertEq(escrow.remaining(id), 0);
        }
    }

    function testContinuingOnTheLastMilestoneEndsTheJob() public {
        uint256 id = _ownerJob(1, _std(), 0);
        vm.prank(owner);
        escrow.dispute(id);
        vm.prank(arbiter);
        escrow.resolve(id, 10_000, false);
        assertEq(_status(id), uint8(AgentEscrow.Status.Paid));
    }

    function testABlockedPartyDoesNotStopTheNextMilestone() public {
        uint256 id = _ownerJob(2, _std(), 0);
        _deliver(id);
        vm.prank(owner);
        escrow.dispute(id);
        token.setBlocked(owner, true);
        vm.prank(arbiter);
        escrow.resolve(id, 0, false);
        assertEq(escrow.owed(owner), 98e6);
        _deliver(id);
        assertEq(_status(id), uint8(AgentEscrow.Status.Delivered));
    }

    function _ruleAndCheck(uint256 id, uint16 share, bool end, uint256 covered) internal returns (uint256) {
        _deliver(id);
        vm.prank(owner);
        escrow.dispute(id);
        (uint256 p, uint256 f, uint256 c, uint256 r, uint256 a) = escrow.quoteJobRuling(id, share, end);
        assertEq(p + f + c + r + a, covered);
        uint256 before = token.balanceOf(provider);
        vm.prank(arbiter);
        escrow.resolve(id, share, end);
        assertEq(token.balanceOf(provider) - before, p);
        return r;
    }

    /// Any mix of rulings: the pieces always add up, and the quote always matches what is paid.
    function testFuzzRulingsAddUp(uint96[3] memory amounts, uint16[3] memory shares, uint8 endMask, uint16 commission)
        public
    {
        uint256[] memory ms = new uint256[](3);
        uint256 total;
        for (uint256 i; i < 3; ++i) {
            ms[i] = bound(amounts[i], 1, 300_000e6);
            total += ms[i];
        }
        AgentEscrow.JobOptions memory o = _std();
        o.commissionBps = uint16(bound(commission, 1, 3000));
        o.marketplace = market;
        uint256 before = token.balanceOf(owner);
        vm.prank(owner);
        uint256 id =
            escrow.createJobWithOptions(provider, arbiter, ms, uint64(block.timestamp + 20 days), TERMS, bytes32("f"), o);
        uint256 backToBuyer;
        uint256 settled;
        for (uint256 i; i < 3; ++i) {
            uint16 share = uint16(bound(shares[i], 0, 10_000));
            bool end = (endMask >> i) % 4 == 3;
            uint256 covered = end ? total - settled : ms[i];
            settled += covered;
            backToBuyer += _ruleAndCheck(id, share, end, covered);
            assertEq(escrow.remaining(id), total - settled);
            if (end || i == 2) break;
        }
        assertEq(before - token.balanceOf(owner), total - backToBuyer);
        assertEq(token.balanceOf(address(escrow)), 0);
    }
}
