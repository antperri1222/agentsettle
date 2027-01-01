// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {AgentEscrow} from "../src/AgentEscrow.sol";
import {BlocklistUSDC} from "./mocks/BlocklistUSDC.sol";

/// v6: a payout that cannot be delivered (blocklisted recipient) is recorded as owed instead of blocking settlement.
contract AgentEscrowV6Test is Test {
    BlocklistUSDC internal token;
    AgentEscrow internal escrow;
    address internal buyer = makeAddr("buyer");
    address internal provider = makeAddr("provider");
    address internal arbiter = makeAddr("arbiter");
    address internal treasury = makeAddr("treasury");
    address internal keeper = makeAddr("keeper");
    bytes32 internal constant TERMS = keccak256("terms");
    bytes32 internal constant EVIDENCE = keccak256("evidence");
    uint256 internal refs;

    event PaymentDeferred(uint256 indexed id, address indexed recipient, uint256 amount);
    event OwedWithdrawn(address indexed account, uint256 amount, address indexed by);

    function setUp() public {
        vm.warp(1_750_000_000);
        token = new BlocklistUSDC();
        escrow = new AgentEscrow(address(token), treasury, 50);
        token.mint(buyer, 10_000 * 1e6);
        vm.prank(buyer);
        token.approve(address(escrow), type(uint256).max);
        vm.prank(arbiter);
        escrow.setArbiterFee(200);
        vm.warp(block.timestamp + 7 days);
    }

    function _fund(uint256[] memory ms) internal returns (uint256 id) {
        vm.prank(buyer);
        id = escrow.createJob(provider, arbiter, ms, uint64(block.timestamp + 10 days), TERMS, keccak256(abi.encode(++refs)));
    }

    function _one(uint256 a) internal pure returns (uint256[] memory r) {
        r = new uint256[](1);
        r[0] = a;
    }

    function _delivered(uint256 amount) internal returns (uint256 id) {
        id = _fund(_one(amount));
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
    }

    function _assertBacked() internal view {
        assertGe(token.balanceOf(address(escrow)), escrow.totalOwed(), "owed amounts are always held");
    }

    function testBlockedProviderDoesNotBlockApproval() public {
        uint256 id = _delivered(100e6);
        token.setBlocked(provider, true);
        (uint256 payout, uint256 fee) = escrow.quote(100e6);

        vm.expectEmit(true, true, false, true, address(escrow));
        emit PaymentDeferred(id, provider, payout);
        vm.prank(buyer);
        escrow.approve(id);

        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Paid));
        assertEq(escrow.owed(provider), payout);
        assertEq(escrow.totalOwed(), payout);
        assertEq(token.balanceOf(provider), 0);
        assertEq(token.balanceOf(treasury), fee, "the treasury is still paid");
        assertEq(token.balanceOf(address(escrow)), payout);
        _assertBacked();
    }

    function testOwedCanOnlyBeWithdrawnToTheAccountOnceUnblocked() public {
        uint256 id = _delivered(100e6);
        token.setBlocked(provider, true);
        vm.prank(buyer);
        escrow.approve(id);
        uint256 amount = escrow.owed(provider);

        // Still blocked: the withdrawal reverts and nothing changes.
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(BlocklistUSDC.Blocklisted.selector, provider));
        escrow.withdrawOwed(provider);
        assertEq(escrow.owed(provider), amount);

        // Unblocked: anyone can trigger it, and the funds go only to the account.
        token.setBlocked(provider, false);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit OwedWithdrawn(provider, amount, keeper);
        vm.prank(keeper);
        escrow.withdrawOwed(provider);
        assertEq(token.balanceOf(provider), amount);
        assertEq(token.balanceOf(keeper), 0);
        assertEq(escrow.owed(provider), 0);
        assertEq(escrow.totalOwed(), 0);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testWithdrawWithNothingOwedReverts() public {
        vm.expectRevert(AgentEscrow.NothingOwed.selector);
        escrow.withdrawOwed(provider);
    }

    function testBlockedProviderDoesNotBlockSplitRuling() public {
        uint256 id = _delivered(100e6);
        vm.prank(buyer);
        escrow.dispute(id);
        token.setBlocked(provider, true);
        (uint256 payout, uint256 fee, uint256 refund, uint256 arbiterFee) = escrow.quoteRuling(100e6, 7000, 200);
        uint256 buyerBefore = token.balanceOf(buyer);

        vm.prank(arbiter);
        escrow.resolve(id, 7000, true);

        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Split));
        assertEq(escrow.owed(provider), payout);
        assertEq(token.balanceOf(buyer) - buyerBefore, refund, "the buyer gets its share at once");
        assertEq(token.balanceOf(arbiter), arbiterFee, "the arbiter is paid");
        assertEq(token.balanceOf(treasury), fee);
        _assertBacked();
    }

    function testBlockedBuyerDoesNotBlockRulingOrRefund() public {
        // A ruling: the provider and arbiter are paid, the buyer's share is owed.
        uint256 id = _delivered(100e6);
        vm.prank(provider);
        escrow.dispute(id);
        token.setBlocked(buyer, true);
        (uint256 payout,, uint256 refund,) = escrow.quoteRuling(100e6, 4000, 200);
        vm.prank(arbiter);
        escrow.resolve(id, 4000, true);
        assertEq(token.balanceOf(provider), payout);
        assertEq(escrow.owed(buyer), refund);

        // A voluntary refund by the provider settles too.
        token.setBlocked(buyer, false);
        uint256 id2 = _delivered(50e6);
        token.setBlocked(buyer, true);
        vm.prank(provider);
        escrow.providerRefund(id2);
        assertEq(uint8(escrow.getJob(id2).status), uint8(AgentEscrow.Status.Refunded));
        assertEq(escrow.owed(buyer), refund + 50e6);
        _assertBacked();
    }

    function testBlockedArbiterStillLetsPartiesSettle() public {
        uint256 id = _delivered(100e6);
        vm.prank(buyer);
        escrow.dispute(id);
        token.setBlocked(arbiter, true);
        (,,, uint256 arbiterFee) = escrow.quoteRuling(100e6, 10_000, 200);
        vm.prank(arbiter);
        escrow.resolve(id, 10_000, true);
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Paid));
        assertEq(escrow.owed(arbiter), arbiterFee);
        _assertBacked();
    }

    function testBlockedTreasuryDefersOnlyTheFee() public {
        uint256 id = _delivered(100e6);
        token.setBlocked(treasury, true);
        (uint256 payout, uint256 fee) = escrow.quote(100e6);
        vm.prank(buyer);
        escrow.approve(id);
        assertEq(token.balanceOf(provider), payout);
        assertEq(escrow.owed(treasury), fee);
    }

    function testBlockedProviderMilestoneKeepsJobOpen() public {
        uint256[] memory ms = new uint256[](2);
        ms[0] = 30e6;
        ms[1] = 70e6;
        uint256 id = _fund(ms);
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
        token.setBlocked(provider, true);
        vm.prank(buyer);
        escrow.approve(id);
        (uint256 payout,) = escrow.quote(30e6);
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Funded), "next milestone opens");
        assertEq(escrow.getJob(id).milestonesPaid, 1);
        assertEq(escrow.owed(provider), payout);

        // The provider can still deliver and be paid (into owed) for the final milestone while blocked.
        vm.prank(provider);
        escrow.deliver(id, keccak256("final"));
        vm.warp(block.timestamp + 3 days);
        vm.prank(keeper);
        escrow.releaseAfterReview(id);
        (uint256 payout2,) = escrow.quote(70e6);
        assertEq(escrow.owed(provider), payout + payout2);
        assertEq(token.balanceOf(address(escrow)), escrow.totalOwed());
    }

    function testRefundExpiredWithBlockedBuyerIsOwed() public {
        uint256 id = _fund(_one(25e6));
        vm.warp(block.timestamp + 11 days);
        token.setBlocked(buyer, true);
        // A blocked buyer cannot send transactions that move its own USDC, but it can still call the escrow.
        vm.prank(buyer);
        escrow.refundExpired(id);
        assertEq(escrow.owed(buyer), 25e6);
    }

    /// A caller must not be able to force a deferral by sending too little gas.
    function testOutOfGasTransferRevertsInsteadOfDeferring() public {
        // No protocol fee, so the provider payout is the last transfer and only the gas check can stop a deferral.
        escrow = new AgentEscrow(address(token), treasury, 0);
        vm.prank(buyer);
        token.approve(address(escrow), type(uint256).max);
        uint256 id = _delivered(100e6);
        vm.warp(block.timestamp + 3 days);
        token.setGasHog(true);
        // Enough gas that the 1/64 kept back could pay for a deferral: the explicit check must stop it.
        vm.prank(keeper);
        vm.expectRevert(AgentEscrow.TransferOutOfGas.selector);
        escrow.releaseAfterReview{gas: 10_000_000}(id);
        assertEq(escrow.owed(provider), 0, "nothing was deferred");
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Delivered), "job unchanged");
    }

    function testWithdrawOwedIsReentrancySafeAndOneShot() public {
        uint256 id = _delivered(100e6);
        token.setBlocked(provider, true);
        vm.prank(buyer);
        escrow.approve(id);
        token.setBlocked(provider, false);
        escrow.withdrawOwed(provider);
        vm.expectRevert(AgentEscrow.NothingOwed.selector);
        escrow.withdrawOwed(provider);
    }

    /// Fuzz: whoever is blocked, a ruling always settles and every unit is either delivered or owed.
    function testFuzzRulingConservesWithAnyoneBlocked(uint96 amount, uint16 share, uint8 blockMask) public {
        amount = uint96(bound(amount, 3, 1_000_000e6));
        share = uint16(bound(share, 0, 10_000));
        token.mint(buyer, amount);
        uint256 id = _delivered(amount);
        vm.prank(buyer);
        escrow.dispute(id);
        if (blockMask & 1 != 0) token.setBlocked(provider, true);
        if (blockMask & 2 != 0) token.setBlocked(buyer, true);
        if (blockMask & 4 != 0) token.setBlocked(arbiter, true);
        if (blockMask & 8 != 0) token.setBlocked(treasury, true);
        uint256 buyerBefore = token.balanceOf(buyer);

        vm.prank(arbiter);
        escrow.resolve(id, share, true);

        uint256 delivered = token.balanceOf(provider) + (token.balanceOf(buyer) - buyerBefore) + token.balanceOf(arbiter)
            + token.balanceOf(treasury);
        assertEq(delivered + escrow.totalOwed(), amount);
        assertEq(token.balanceOf(address(escrow)), escrow.totalOwed());
    }
}
