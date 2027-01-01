// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {AgentEscrow} from "../src/AgentEscrow.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// v4: partial rulings, arbiter fees (published, delayed increases, snapshotted per job), arbiter timeout.
contract AgentEscrowV4Test is Test {
    MockUSDC internal token;
    AgentEscrow internal escrow;
    address internal buyer = makeAddr("buyer");
    address internal provider = makeAddr("provider");
    address internal arbiter = makeAddr("arbiter");
    address internal treasury = makeAddr("treasury");
    address internal stranger = makeAddr("stranger");
    bytes32 internal constant TERMS = keccak256("terms");
    bytes32 internal constant EVIDENCE = keccak256("evidence");
    uint256 internal constant HUNDRED = 100_000_000; // 100 USDC
    uint256 internal refs;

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
    event ArbiterFeeSet(address indexed arbiter, uint16 feeBps, uint64 effectiveAt);

    function setUp() public {
        vm.warp(1_750_000_000);
        token = new MockUSDC();
        escrow = new AgentEscrow(address(token), treasury, 50); // 0.5% protocol fee
        token.mint(buyer, 10_000 * 1e6);
        vm.prank(buyer);
        token.approve(address(escrow), type(uint256).max);
    }

    function _m(uint256 a) internal pure returns (uint256[] memory r) {
        r = new uint256[](1);
        r[0] = a;
    }

    function _fund(uint256[] memory ms) internal returns (uint256 id) {
        vm.prank(buyer);
        id = escrow.createJob(provider, arbiter, ms, uint64(block.timestamp + 1 days), TERMS, keccak256(abi.encode(++refs)));
    }

    function _disputed(uint256 amount) internal returns (uint256 id) {
        id = _fund(_m(amount));
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
        vm.prank(buyer);
        escrow.dispute(id);
    }

    function _setFee(uint16 bps) internal {
        vm.prank(arbiter);
        escrow.setArbiterFee(bps);
    }

    /// Sets the fee and waits out any increase delay, so it applies to jobs funded next.
    function _feeInEffect(uint16 bps) internal {
        _setFee(bps);
        vm.warp(block.timestamp + 7 days);
        assertEq(escrow.arbiterFeeBps(arbiter), bps);
    }

    struct Bal {
        uint256 provider;
        uint256 treasury;
        uint256 buyer;
        uint256 arbiter;
        uint256 escrow;
    }

    function _bal() internal view returns (Bal memory b) {
        b = Bal(token.balanceOf(provider), token.balanceOf(treasury), token.balanceOf(buyer), token.balanceOf(arbiter), token.balanceOf(address(escrow)));
    }

    // ── partial rulings ──

    function testPartialRulingSplitsRemainderAfterArbiterFee() public {
        _feeInEffect(200); // 2%
        uint256 id = _disputed(HUNDRED);
        Bal memory b0 = _bal();
        // 2 USDC to the arbiter; of 98, 70% (68.6) to the provider minus 0.5% (0.343); 29.4 back to the buyer.
        vm.expectEmit(true, true, true, true, address(escrow));
        emit DisputeResolved(id, 7000, 68_257_000, 343_000, 29_400_000, 2_000_000, false, arbiter);
        vm.prank(arbiter);
        escrow.resolve(id, 7000, true);
        Bal memory b1 = _bal();
        assertEq(b1.arbiter - b0.arbiter, 2_000_000);
        assertEq(b1.provider - b0.provider, 68_257_000);
        assertEq(b1.treasury - b0.treasury, 343_000);
        assertEq(b1.buyer - b0.buyer, 29_400_000);
        assertEq(b0.escrow - b1.escrow, HUNDRED);
        AgentEscrow.Job memory j = escrow.getJob(id);
        assertEq(uint8(j.status), uint8(AgentEscrow.Status.Split));
        assertEq(j.released, j.amount);
        assertEq(escrow.remaining(id), 0);
    }

    function testFullRulingsKeepPaidAndRefundedStatusesAndPayTheArbiter() public {
        _feeInEffect(100); // 1%
        uint256 a = _disputed(HUNDRED);
        uint256 b = _disputed(HUNDRED);
        vm.startPrank(arbiter);
        escrow.resolve(a, 10_000, true);
        escrow.resolve(b, 0, true);
        vm.stopPrank();
        assertEq(uint8(escrow.getJob(a).status), uint8(AgentEscrow.Status.Paid));
        assertEq(uint8(escrow.getJob(b).status), uint8(AgentEscrow.Status.Refunded));
        assertEq(token.balanceOf(arbiter), 2_000_000, "1% of each ruling");
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testRulingWithoutFeeMatchesV3() public {
        uint256 id = _disputed(HUNDRED);
        vm.prank(arbiter);
        escrow.resolve(id, 10_000, true);
        (uint256 payout, uint256 fee) = escrow.quote(HUNDRED);
        assertEq(token.balanceOf(provider), payout);
        assertEq(token.balanceOf(treasury), fee);
        assertEq(token.balanceOf(arbiter), 0);
    }

    function testRulingAboveHundredPercentReverts() public {
        uint256 id = _disputed(HUNDRED);
        vm.prank(arbiter);
        vm.expectRevert(AgentEscrow.InvalidAmount.selector);
        escrow.resolve(id, 10_001, true);
    }

    function testOnlyTheJobsArbiterCanRule() public {
        uint256 id = _disputed(HUNDRED);
        vm.prank(stranger);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.resolve(id, 5000, true);
        vm.prank(buyer);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.resolve(id, 0, true);
    }

    function testPartialRulingOnMilestoneJobConcernsOnlyTheRemainder() public {
        uint256[] memory ms = new uint256[](2);
        ms[0] = 30_000_000;
        ms[1] = 70_000_000;
        uint256 id = _fund(ms);
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
        vm.prank(buyer);
        escrow.approve(id); // first milestone: 30 released
        vm.prank(provider);
        escrow.deliver(id, keccak256("final"));
        vm.prank(buyer);
        escrow.dispute(id);
        uint256 buyerBefore = token.balanceOf(buyer);
        vm.prank(arbiter);
        escrow.resolve(id, 5000, true);
        assertEq(token.balanceOf(buyer) - buyerBefore, 35_000_000, "half of the 70 still held");
        assertEq(token.balanceOf(address(escrow)), 0);
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Split));
    }

    // ── arbiter fees ──

    function testArbiterFeeIsSnapshottedWhenFunded() public {
        _feeInEffect(300);
        uint256 id = _fund(_m(HUNDRED));
        assertEq(escrow.getJob(id).arbiterFeeBps, 300);
        _setFee(0); // a later change doesn't touch funded jobs
        assertEq(escrow.getJob(id).arbiterFeeBps, 300);
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
        vm.prank(buyer);
        escrow.dispute(id);
        vm.prank(arbiter);
        escrow.resolve(id, 0, true);
        assertEq(token.balanceOf(arbiter), 3_000_000);
    }

    function testFeeScheduleRules() public {
        // From 0, raising to 1% waits the delay.
        vm.expectEmit(true, false, false, true, address(escrow));
        emit ArbiterFeeSet(arbiter, 100, uint64(block.timestamp + 7 days));
        _setFee(100);
        assertEq(escrow.arbiterFeeBps(arbiter), 0);
        (uint16 cur, uint16 pend, uint64 at) = escrow.arbiterFeeSchedule(arbiter);
        assertEq(cur, 0);
        assertEq(pend, 100);
        assertEq(at, block.timestamp + 7 days);
        uint256 early = _fund(_m(HUNDRED));
        assertEq(escrow.getJob(early).arbiterFeeBps, 0, "a job funded before the increase keeps the old fee");
        vm.warp(block.timestamp + 7 days);
        assertEq(escrow.arbiterFeeBps(arbiter), 100);
        (cur, pend, at) = escrow.arbiterFeeSchedule(arbiter);
        assertEq(cur, 100);
        assertEq(pend, 0);
        // Lowering applies at once.
        _setFee(40);
        assertEq(escrow.arbiterFeeBps(arbiter), 40);
        // Raising again waits; meanwhile the current fee stays.
        _setFee(500);
        assertEq(escrow.arbiterFeeBps(arbiter), 40);
        // Cancelling a pending increase by setting a lower fee applies at once.
        _setFee(10);
        assertEq(escrow.arbiterFeeBps(arbiter), 10);
        vm.warp(block.timestamp + 8 days);
        assertEq(escrow.arbiterFeeBps(arbiter), 10, "the cancelled increase never lands");
    }

    function testArbiterFeeCappedAtFivePercent() public {
        vm.prank(arbiter);
        vm.expectRevert(AgentEscrow.InvalidAmount.selector);
        escrow.setArbiterFee(501);
    }

    // ── arbiter timeout ──

    function testTimedOutDisputeSplitsEvenlyWithNoArbiterFee() public {
        _feeInEffect(10);
        uint256 id = _disputed(HUNDRED);
        vm.warp(block.timestamp + 30 days - 1);
        vm.prank(provider);
        vm.expectRevert(AgentEscrow.ArbiterTimeoutNotReached.selector);
        escrow.resolveTimedOut(id);
        vm.warp(block.timestamp + 1);
        Bal memory b0 = _bal();
        vm.expectEmit(true, true, true, true, address(escrow));
        emit DisputeResolved(id, 5000, 49_750_000, 250_000, 50_000_000, 0, true, provider);
        vm.prank(provider);
        escrow.resolveTimedOut(id);
        Bal memory b1 = _bal();
        assertEq(b1.buyer - b0.buyer, 50_000_000);
        assertEq(b1.provider - b0.provider, 49_750_000);
        assertEq(b1.arbiter, b0.arbiter, "a silent arbiter earns nothing");
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Split));
        vm.prank(arbiter);
        vm.expectRevert(AgentEscrow.InvalidState.selector);
        escrow.resolve(id, 10_000, true);
    }

    function testOnlyPartiesCanCloseATimedOutDispute() public {
        uint256 id = _disputed(HUNDRED);
        vm.warp(block.timestamp + 31 days);
        vm.prank(stranger);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.resolveTimedOut(id);
        vm.prank(arbiter);
        vm.expectRevert(AgentEscrow.Forbidden.selector);
        escrow.resolveTimedOut(id);
        vm.prank(buyer);
        escrow.resolveTimedOut(id);
    }

    function testTimeoutOnlyAppliesToDisputes() public {
        uint256 id = _fund(_m(HUNDRED));
        vm.warp(block.timestamp + 31 days);
        vm.prank(buyer);
        vm.expectRevert(AgentEscrow.InvalidState.selector);
        escrow.resolveTimedOut(id);
    }

    function testDisputeRecordsWhenItOpened() public {
        uint256 id = _disputed(HUNDRED);
        assertEq(escrow.getJob(id).disputedAt, block.timestamp);
    }

    // ── conservation ──

    function testFuzzRulingAlwaysAccountsForEveryUnit(uint96 amountSeed, uint16 shareSeed, uint16 feeSeed) public {
        uint256 amount = bound(uint256(amountSeed), 1, 5_000 * 1e6);
        uint16 share = uint16(bound(shareSeed, 0, 10_000));
        uint16 fee = uint16(bound(feeSeed, 0, 500));
        vm.prank(arbiter);
        escrow.setArbiterFee(fee);
        vm.warp(block.timestamp + 7 days);
        uint256 id = _disputed(amount);
        Bal memory b0 = _bal();
        vm.prank(arbiter);
        escrow.resolve(id, share, true);
        Bal memory b1 = _bal();
        uint256 out = (b1.provider - b0.provider) + (b1.treasury - b0.treasury) + (b1.buyer - b0.buyer) + (b1.arbiter - b0.arbiter);
        assertEq(out, amount);
        assertEq(b0.escrow - b1.escrow, amount);
        assertLe(b1.arbiter - b0.arbiter, amount * 500 / 10_000);
        (uint256 p, uint256 f, uint256 r, uint256 a) = escrow.quoteRuling(amount, share, fee);
        assertEq(p + f + r + a, amount);
    }
}
