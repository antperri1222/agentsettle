// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {AgentEscrow} from "../src/AgentEscrow.sol";
import {BlocklistUSDC} from "./mocks/BlocklistUSDC.sol";

/// v7: per-job options (marketplace commission, explicit approval, timeout outcome) and batch provider approval.
contract AgentEscrowV7Test is Test {
    BlocklistUSDC internal token;
    AgentEscrow internal escrow;
    address internal buyer = makeAddr("buyer");
    address internal agent = makeAddr("agent");
    address internal provider = makeAddr("provider");
    address internal arbiter = makeAddr("arbiter");
    address internal market = makeAddr("market");
    address internal treasury = makeAddr("treasury");
    bytes32 internal constant TERMS = keccak256("terms");
    bytes32 internal constant EVIDENCE = keccak256("evidence");
    uint256 internal refs;

    event JobOptionsSet(
        uint256 indexed id,
        address indexed marketplace,
        uint16 commissionBps,
        bool requireApproval,
        uint32 arbiterTimeout,
        uint16 timeoutProviderShareBps,
        address approver
    );
    event CommissionPaid(uint256 indexed id, address indexed marketplace, uint256 amount);
    event ProviderAllowlistSet(address indexed owner, address indexed agent, address indexed provider, bool allowed);

    function setUp() public {
        vm.warp(1_750_000_000);
        token = new BlocklistUSDC();
        escrow = new AgentEscrow(address(token), treasury, 100); // the shipping fee: 1%
        token.mint(buyer, 1_000_000 * 1e6);
        vm.prank(buyer);
        token.approve(address(escrow), type(uint256).max);
        vm.prank(arbiter);
        escrow.setArbiterFee(200);
        vm.warp(block.timestamp + 7 days);
    }

    function _opts() internal view returns (AgentEscrow.JobOptions memory) {
        return AgentEscrow.JobOptions(market, 1000, false, 30 days, 5000, address(0)); // 10% commission, otherwise the defaults
    }

    function _ms(uint256 a, uint256 b) internal pure returns (uint256[] memory r) {
        r = new uint256[](b == 0 ? 1 : 2);
        r[0] = a;
        if (b != 0) r[1] = b;
    }

    function _create(uint256[] memory ms, AgentEscrow.JobOptions memory o) internal returns (uint256) {
        bytes32 ref = keccak256(abi.encode(++refs));
        vm.prank(buyer);
        return escrow.createJobWithOptions(provider, arbiter, ms, uint64(block.timestamp + 10 days), TERMS, ref, o);
    }

    function _deliver(uint256 id) internal {
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
    }

    function _dispute(uint256 id, address by) internal {
        vm.prank(by);
        escrow.dispute(id);
    }

    function _status(uint256 id) internal view returns (uint8) {
        return uint8(escrow.getJob(id).status);
    }

    // ───────────── commission ─────────────

    function testCommissionIsTakenFromTheProvidersSideOnApproval() public {
        uint256 before = token.balanceOf(buyer);
        uint256 id = _create(_ms(100e6, 0), _opts());
        assertEq(before - token.balanceOf(buyer), 100e6, "the buyer pays the job amount and nothing more");
        _deliver(id);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit CommissionPaid(id, market, 10e6);
        vm.prank(buyer);
        escrow.approve(id);
        assertEq(token.balanceOf(provider), 89e6);
        assertEq(token.balanceOf(market), 10e6);
        assertEq(token.balanceOf(treasury), 1e6);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testCommissionPerMilestoneAndNoneOnTheRefundedPart() public {
        uint256 id = _create(_ms(40e6, 60e6), _opts());
        _deliver(id);
        vm.prank(buyer);
        escrow.approve(id);
        assertEq(token.balanceOf(market), 4e6, "commission on the first milestone only");
        uint256 before = token.balanceOf(buyer);
        vm.prank(provider);
        escrow.providerRefund(id);
        assertEq(token.balanceOf(buyer) - before, 60e6, "the refund is whole");
        assertEq(token.balanceOf(market), 4e6);
    }

    function testNoCommissionOnExpiryRefund() public {
        uint256 before = token.balanceOf(buyer);
        uint256 id = _create(_ms(100e6, 0), _opts());
        vm.warp(block.timestamp + 11 days);
        vm.prank(buyer);
        escrow.refundExpired(id);
        assertEq(token.balanceOf(buyer), before);
        assertEq(token.balanceOf(market), 0);
    }

    function testCommissionOnTheProvidersShareOfARuling() public {
        uint256 id = _create(_ms(100e6, 0), _opts());
        uint256 before = token.balanceOf(buyer);
        _dispute(id, buyer);
        (uint256 p, uint256 f, uint256 c, uint256 r, uint256 a) = escrow.quoteJobRuling(id, 7000, true);
        vm.prank(arbiter);
        escrow.resolve(id, 7000, true);
        // 2 to the arbiter; of 98, 70% is 68.6 gross: 0.686 fee, 6.86 commission, 61.054 to the provider; 29.4 back.
        assertEq(token.balanceOf(arbiter), 2e6);
        assertEq(token.balanceOf(market), 6.86e6);
        assertEq(token.balanceOf(treasury), 0.686e6);
        assertEq(token.balanceOf(provider), 61.054e6);
        assertEq(token.balanceOf(buyer) - before, 29.4e6);
        assertEq(abi.encode(p, f, c, r, a), abi.encode(61.054e6, 0.686e6, 6.86e6, 29.4e6, 2e6), "the quote matches");
    }

    function testFullRefundRulingPaysNoCommission() public {
        uint256 id = _create(_ms(100e6, 0), _opts());
        _dispute(id, buyer);
        vm.prank(arbiter);
        escrow.resolve(id, 0, true);
        assertEq(token.balanceOf(market), 0);
        assertEq(_status(id), uint8(AgentEscrow.Status.Refunded));
    }

    function testBlockedMarketplaceDoesNotBlockTheJob() public {
        uint256 id = _create(_ms(100e6, 0), _opts());
        _deliver(id);
        token.setBlocked(market, true);
        vm.prank(buyer);
        escrow.approve(id);
        assertEq(token.balanceOf(provider), 89e6);
        assertEq(escrow.owed(market), 10e6);
        token.setBlocked(market, false);
        escrow.withdrawOwed(market);
        assertEq(token.balanceOf(market), 10e6);
    }

    /// Whatever the amount, share and commission, every unit is accounted for and a refund is never charged.
    function testFuzzRulingConservesFunds(uint256 amount, uint16 share, uint16 commission) public {
        amount = bound(amount, 1, 1_000_000e6);
        share = uint16(bound(share, 0, 10_000));
        commission = uint16(bound(commission, 1, 3000));
        AgentEscrow.JobOptions memory o = _opts();
        o.commissionBps = commission;
        uint256 before = token.balanceOf(buyer);
        uint256 id = _create(_ms(amount, 0), o);
        _deliver(id);
        _dispute(id, provider);
        vm.prank(arbiter);
        escrow.resolve(id, share, true);
        uint256 back = token.balanceOf(buyer) + amount - before;
        uint256 rest = amount - token.balanceOf(arbiter);
        uint256 gross = (rest * share) / 10_000;
        assertEq(back, rest - gross);
        assertEq(token.balanceOf(market), (gross * commission) / 10_000);
        assertEq(token.balanceOf(provider) + token.balanceOf(market) + token.balanceOf(treasury), gross);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    // ───────────── explicit approval ─────────────

    function testRequireApprovalNeverAutoReleases() public {
        AgentEscrow.JobOptions memory o = _opts();
        o.requireApproval = true;
        uint256 id = _create(_ms(100e6, 0), o);
        _deliver(id);
        assertEq(escrow.reviewEndsAt(id), 0);
        vm.warp(block.timestamp + 365 days);
        vm.prank(provider);
        vm.expectRevert(AgentEscrow.ApprovalRequired.selector);
        escrow.releaseAfterReview(id);
        vm.prank(buyer);
        escrow.approve(id); // approval still works, however late
        assertEq(token.balanceOf(provider), 89e6);
    }

    function testRequireApprovalBuyerCanStillDisputeLate() public {
        AgentEscrow.JobOptions memory o = _opts();
        o.requireApproval = true;
        uint256 id = _create(_ms(100e6, 0), o);
        _deliver(id);
        vm.warp(block.timestamp + 60 days);
        _dispute(id, buyer);
        assertEq(_status(id), uint8(AgentEscrow.Status.Disputed));
    }

    /// A silent buyer can't trap the money: the provider can always take it to the arbiter, then to the timeout.
    function testRequireApprovalSilentBuyerCannotLockFunds() public {
        AgentEscrow.JobOptions memory o = _opts();
        o.requireApproval = true;
        uint256 id = _create(_ms(100e6, 0), o);
        _deliver(id);
        vm.warp(block.timestamp + 60 days);
        _dispute(id, provider);
        vm.warp(block.timestamp + 30 days);
        vm.prank(provider);
        escrow.resolveTimedOut(id);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testWithoutTheOptionSilenceStillReleases() public {
        uint256 id = _create(_ms(100e6, 0), _opts());
        _deliver(id);
        vm.warp(block.timestamp + 3 days);
        vm.prank(buyer);
        vm.expectRevert(AgentEscrow.ReviewPeriodOver.selector);
        escrow.dispute(id);
        escrow.releaseAfterReview(id);
        assertEq(token.balanceOf(market), 10e6, "an automatic release pays the commission too");
    }

    // ───────────── timeout outcome ─────────────

    function _timeout(uint16 share, uint32 wait) internal returns (uint256 id) {
        AgentEscrow.JobOptions memory o = _opts();
        o.timeoutProviderShareBps = share;
        o.arbiterTimeout = wait;
        id = _create(_ms(100e6, 0), o);
        _dispute(id, buyer);
        vm.warp(block.timestamp + wait - 1);
        vm.prank(buyer);
        vm.expectRevert(AgentEscrow.ArbiterTimeoutNotReached.selector);
        escrow.resolveTimedOut(id);
        vm.warp(block.timestamp + 1);
        vm.prank(buyer);
        escrow.resolveTimedOut(id);
        assertEq(token.balanceOf(arbiter), 0, "an arbiter that never rules earns nothing");
    }

    function testTimeoutRefund() public {
        uint256 before = token.balanceOf(buyer);
        uint256 id = _timeout(0, 7 days);
        assertEq(token.balanceOf(buyer), before);
        assertEq(_status(id), uint8(AgentEscrow.Status.Refunded));
    }

    function testTimeoutPaysProvider() public {
        uint256 id = _timeout(10_000, 90 days);
        assertEq(token.balanceOf(provider), 89e6);
        assertEq(_status(id), uint8(AgentEscrow.Status.Paid));
    }

    function testTimeoutCustomSplit() public {
        uint256 id = _timeout(2500, 14 days);
        assertEq(token.balanceOf(provider), 22.25e6);
        assertEq(token.balanceOf(market), 2.5e6);
        assertEq(_status(id), uint8(AgentEscrow.Status.Split));
    }

    function testArbiterCanStillRuleAfterTheTimeoutIfNobodyClosedIt() public {
        uint256 id = _create(_ms(100e6, 0), _opts());
        _dispute(id, buyer);
        vm.warp(block.timestamp + 40 days);
        vm.prank(arbiter);
        escrow.resolve(id, 10_000, true);
        assertEq(_status(id), uint8(AgentEscrow.Status.Paid));
    }

    // ───────────── a provider that delivered nothing (reported 2026-12-27) ─────────────

    /// The reported attack: miss the deadline, dispute to block the refund, wait out a silent arbiter, take the
    /// timeout share. It must fail at the dispute, whatever the timeout share is, and the buyer gets everything back.
    function testProviderCannotDisputeWithoutDelivering() public {
        for (uint16 share = 0; share <= 10_000; share += 5000) {
            AgentEscrow.JobOptions memory o = _opts();
            o.timeoutProviderShareBps = share;
            uint256 before = token.balanceOf(buyer);
            uint256 id = _create(_ms(100e6, 0), o);
            vm.prank(provider);
            vm.expectRevert(AgentEscrow.NothingDelivered.selector); // before the deadline
            escrow.dispute(id);
            vm.warp(block.timestamp + 11 days);
            vm.prank(provider);
            vm.expectRevert(AgentEscrow.NothingDelivered.selector); // and after it
            escrow.dispute(id);
            vm.prank(buyer);
            escrow.refundExpired(id);
            assertEq(token.balanceOf(buyer), before);
        }
        assertEq(token.balanceOf(provider), 0);
    }

    /// Delivering an earlier milestone does not open the door for a later one.
    function testProviderCannotDisputeAnUndeliveredSecondMilestone() public {
        uint256 id = _create(_ms(40e6, 60e6), _opts());
        _deliver(id);
        vm.prank(buyer);
        escrow.approve(id);
        vm.prank(provider);
        vm.expectRevert(AgentEscrow.NothingDelivered.selector);
        escrow.dispute(id);
        vm.warp(block.timestamp + 11 days);
        uint256 before = token.balanceOf(buyer);
        vm.prank(buyer);
        escrow.refundExpired(id);
        assertEq(token.balanceOf(buyer) - before, 60e6);
    }

    function testBuyerCanStillDisputeBeforeDelivery() public {
        uint256 id = _create(_ms(100e6, 0), _opts());
        _dispute(id, buyer);
        assertEq(_status(id), uint8(AgentEscrow.Status.Disputed));
    }

    // ───────────── options: storage, defaults, validation ─────────────

    function testOptionsAreStoredAndEmitted() public {
        AgentEscrow.JobOptions memory o = AgentEscrow.JobOptions(market, 1500, true, 10 days, 0, address(0));
        vm.expectEmit(true, true, false, true, address(escrow));
        emit JobOptionsSet(1, market, 1500, true, 10 days, 0, address(0));
        uint256 id = _create(_ms(5e6, 0), o);
        assertEq(abi.encode(escrow.getJobOptions(id)), abi.encode(o));
    }

    function testPlainJobsHaveTheDefaults() public {
        vm.prank(buyer);
        uint256 id =
            escrow.createJob(provider, arbiter, _ms(100e6, 0), uint64(block.timestamp + 1 days), TERMS, bytes32("plain"));
        assertEq(
            abi.encode(escrow.getJobOptions(id)),
            abi.encode(AgentEscrow.JobOptions(address(0), 0, false, 30 days, 5000, address(0)))
        );
        _deliver(id);
        vm.prank(buyer);
        escrow.approve(id);
        assertEq(token.balanceOf(provider), 99e6);
    }

    function testRejectsBadOptions() public {
        AgentEscrow.JobOptions memory o = _opts();
        o.commissionBps = 0;
        _expectBad(o, AgentEscrow.InvalidOptions.selector); // marketplace without a commission
        o = _opts();
        o.marketplace = address(0);
        _expectBad(o, AgentEscrow.InvalidOptions.selector); // commission without a marketplace
        o = _opts();
        o.commissionBps = 3001;
        _expectBad(o, AgentEscrow.InvalidOptions.selector);
        o = _opts();
        o.timeoutProviderShareBps = 10_001;
        _expectBad(o, AgentEscrow.InvalidOptions.selector);
        o = _opts();
        o.arbiterTimeout = 7 days - 1;
        _expectBad(o, AgentEscrow.InvalidOptions.selector);
        o.arbiterTimeout = 90 days + 1;
        _expectBad(o, AgentEscrow.InvalidOptions.selector);
        o.arbiterTimeout = 0;
        _expectBad(o, AgentEscrow.InvalidOptions.selector);
        address[3] memory parties = [buyer, provider, arbiter];
        for (uint256 i; i < 3; ++i) {
            o = _opts();
            o.marketplace = parties[i];
            _expectBad(o, AgentEscrow.InvalidAddress.selector);
        }
    }

    function _expectBad(AgentEscrow.JobOptions memory o, bytes4 err) internal {
        uint256[] memory ms = _ms(1e6, 0);
        vm.prank(buyer);
        vm.expectRevert(err);
        escrow.createJobWithOptions(provider, arbiter, ms, uint64(block.timestamp + 1 days), TERMS, bytes32("bad"), o);
    }

    // ───────────── agent keys ─────────────

    function _policy() internal {
        address[] memory ps = new address[](1);
        ps[0] = provider;
        vm.startPrank(buyer);
        escrow.setPolicy(agent, 100e6, 100e6, uint64(block.timestamp + 30 days));
        escrow.setProvidersAllowed(agent, ps, true);
        escrow.setArbiterAllowed(agent, arbiter, true);
        vm.stopPrank();
    }

    function _agentCreate(AgentEscrow.JobOptions memory o, bytes4 err) internal returns (uint256 id) {
        uint256[] memory ms = _ms(10e6, 0);
        bytes32 ref = keccak256(abi.encode(++refs));
        vm.prank(agent);
        if (err != bytes4(0)) vm.expectRevert(err);
        id = escrow.createJobAsAgentWithOptions(
            buyer, provider, arbiter, ms, uint64(block.timestamp + 1 days), TERMS, ref, o
        );
    }

    /// A stolen agent key must not be able to route part of a payment to an address its owner never approved.
    function testAgentCannotPayAnUnapprovedMarketplace() public {
        _policy();
        _agentCreate(_opts(), AgentEscrow.MarketplaceNotAllowed.selector);
        assertEq(escrow.spentPerDay(buyer, agent, escrow.dayIndex(block.timestamp)), 0);
    }

    function testAgentCommissionIsBoundedByTheOwner() public {
        _policy();
        vm.prank(buyer);
        escrow.setMarketplaceAllowed(agent, market, 1000);
        uint256 id = _agentCreate(_opts(), bytes4(0));
        assertEq(escrow.getJobOptions(id).marketplace, market);
        assertEq(escrow.getJob(id).agent, agent);
        AgentEscrow.JobOptions memory o = _opts();
        o.commissionBps = 1001;
        _agentCreate(o, AgentEscrow.MarketplaceNotAllowed.selector);
        vm.prank(buyer);
        escrow.setMarketplaceAllowed(agent, market, 0); // removed
        _agentCreate(_opts(), AgentEscrow.MarketplaceNotAllowed.selector);
    }

    function testAgentCanUseOtherOptionsWithoutAMarketplace() public {
        _policy();
        uint256 id = _agentCreate(AgentEscrow.JobOptions(address(0), 0, true, 14 days, 0, address(0)), bytes4(0));
        assertTrue(escrow.getJobOptions(id).requireApproval);
    }

    function testAgentOptionsPathStillEnforcesThePolicy() public {
        AgentEscrow.JobOptions memory o = AgentEscrow.JobOptions(address(0), 0, true, 14 days, 0, address(0));
        _agentCreate(o, AgentEscrow.PolicyInactive.selector);
        _policy();
        uint256[] memory ms = _ms(101e6, 0);
        vm.prank(agent);
        vm.expectRevert(AgentEscrow.PerJobCapExceeded.selector);
        escrow.createJobAsAgentWithOptions(
            buyer, provider, arbiter, ms, uint64(block.timestamp + 1 days), TERMS, bytes32("cap"), o
        );
    }

    function testSetMarketplaceAllowedValidation() public {
        vm.startPrank(buyer);
        vm.expectRevert(AgentEscrow.InvalidAddress.selector);
        escrow.setMarketplaceAllowed(agent, address(0), 100);
        vm.expectRevert(AgentEscrow.InvalidAddress.selector);
        escrow.setMarketplaceAllowed(agent, agent, 100);
        vm.expectRevert(AgentEscrow.InvalidAmount.selector);
        escrow.setMarketplaceAllowed(agent, market, 3001);
    }

    // ───────────── batch provider approval ─────────────

    function testBatchProviderApproval() public {
        address[] memory ps = new address[](3);
        for (uint256 i; i < 3; ++i) {
            ps[i] = address(uint160(0x1000 + i));
        }
        vm.expectEmit(true, true, true, true, address(escrow));
        emit ProviderAllowlistSet(buyer, agent, ps[2], true);
        vm.prank(buyer);
        escrow.setProvidersAllowed(agent, ps, true);
        for (uint256 i; i < 3; ++i) {
            assertTrue(escrow.providerAllowed(buyer, agent, ps[i]));
            assertFalse(escrow.providerAllowed(provider, agent, ps[i]), "only the caller's own list changes");
        }
        vm.prank(buyer);
        escrow.setProvidersAllowed(agent, ps, false);
        assertFalse(escrow.providerAllowed(buyer, agent, ps[0]));
        ps[1] = address(0);
        vm.prank(buyer);
        vm.expectRevert(AgentEscrow.InvalidAddress.selector);
        escrow.setProvidersAllowed(agent, ps, true);
        assertFalse(escrow.providerAllowed(buyer, agent, ps[0]), "all or nothing");
    }
}
