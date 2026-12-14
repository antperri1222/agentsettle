// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {AgentEscrow} from "../src/AgentEscrow.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// v5: the buyer's review period. A delivery the buyer neither approves nor disputes in time can be released.
contract AgentEscrowV5Test is Test {
    MockUSDC internal token;
    AgentEscrow internal escrow;
    address internal buyer = makeAddr("buyer");
    address internal agent = makeAddr("agent");
    address internal provider = makeAddr("provider");
    address internal arbiter = makeAddr("arbiter");
    address internal treasury = makeAddr("treasury");
    address internal keeper = makeAddr("keeper");
    bytes32 internal constant TERMS = keccak256("terms");
    bytes32 internal constant EVIDENCE = keccak256("evidence");
    uint256 internal refs;

    event ReleasedAfterReview(uint256 indexed id, uint256 milestone, address indexed by);
    event ReviewPeriodSet(address indexed buyer, uint32 period);

    function setUp() public {
        vm.warp(1_750_000_000);
        token = new MockUSDC();
        escrow = new AgentEscrow(address(token), treasury, 50);
        token.mint(buyer, 10_000 * 1e6);
        vm.prank(buyer);
        token.approve(address(escrow), type(uint256).max);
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

    function testDefaultReviewPeriodIsThreeDaysAndIsSnapshotted() public {
        assertEq(escrow.reviewPeriodOf(buyer), 3 days);
        uint256 id = _fund(_one(1e6));
        assertEq(escrow.getJob(id).reviewPeriod, 3 days);
        vm.prank(buyer);
        escrow.setReviewPeriod(1 days);
        assertEq(escrow.getJob(id).reviewPeriod, 3 days, "a funded job keeps its period");
        assertEq(escrow.getJob(_fund(_one(1e6))).reviewPeriod, 1 days, "new jobs get the new period");
    }

    function testReviewPeriodBounds() public {
        vm.startPrank(buyer);
        vm.expectRevert(AgentEscrow.InvalidAmount.selector);
        escrow.setReviewPeriod(1 hours - 1);
        vm.expectRevert(AgentEscrow.InvalidAmount.selector);
        escrow.setReviewPeriod(30 days + 1);
        vm.expectEmit(true, false, false, true, address(escrow));
        emit ReviewPeriodSet(buyer, 1 hours);
        escrow.setReviewPeriod(1 hours);
        vm.stopPrank();
        assertEq(escrow.reviewPeriodOf(buyer), 1 hours);
    }

    function testSilentBuyerProviderGetsPaidAfterReviewPeriod() public {
        uint256 id = _delivered(100e6);
        assertEq(escrow.reviewEndsAt(id), block.timestamp + 3 days);
        vm.warp(block.timestamp + 3 days - 1);
        vm.prank(provider);
        vm.expectRevert(AgentEscrow.ReviewPeriodNotOver.selector);
        escrow.releaseAfterReview(id);
        vm.warp(block.timestamp + 1);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit ReleasedAfterReview(id, 0, keeper);
        vm.prank(keeper); // anyone can trigger it; the money only goes to the provider
        escrow.releaseAfterReview(id);
        (uint256 payout, uint256 fee) = escrow.quote(100e6);
        assertEq(token.balanceOf(provider), payout);
        assertEq(token.balanceOf(treasury), fee);
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Paid));
        assertEq(escrow.reviewEndsAt(id), 0);
    }

    function testBuyerCannotDisputeAfterReviewPeriodButCanStillApprove() public {
        uint256 a = _delivered(10e6);
        uint256 b = _delivered(10e6);
        vm.warp(block.timestamp + 3 days);
        vm.startPrank(buyer);
        vm.expectRevert(AgentEscrow.ReviewPeriodOver.selector);
        escrow.dispute(a);
        escrow.approve(b);
        vm.stopPrank();
        assertEq(uint8(escrow.getJob(b).status), uint8(AgentEscrow.Status.Paid));
    }

    function testBuyerAgentAlsoBoundByReviewPeriod() public {
        vm.startPrank(buyer);
        escrow.setPolicy(agent, 50e6, 100e6, uint64(block.timestamp + 30 days));
        escrow.setProviderAllowed(agent, provider, true);
        escrow.setArbiterAllowed(agent, arbiter, true);
        escrow.setReviewPeriod(12 hours);
        vm.stopPrank();
        vm.prank(agent);
        uint256 id = escrow.createJobAsAgent(buyer, provider, arbiter, _one(5e6), uint64(block.timestamp + 1 days), TERMS, keccak256("agent-job"));
        assertEq(escrow.getJob(id).reviewPeriod, 12 hours, "the owner's period applies to its agent's jobs");
        vm.prank(provider);
        escrow.deliver(id, EVIDENCE);
        vm.warp(block.timestamp + 12 hours);
        vm.prank(agent);
        vm.expectRevert(AgentEscrow.ReviewPeriodOver.selector);
        escrow.dispute(id);
    }

    function testDisputeWithinReviewPeriodBlocksRelease() public {
        uint256 id = _delivered(10e6);
        vm.warp(block.timestamp + 1 days);
        vm.prank(buyer);
        escrow.dispute(id);
        vm.warp(block.timestamp + 10 days);
        vm.expectRevert(AgentEscrow.InvalidState.selector);
        escrow.releaseAfterReview(id);
    }

    function testCannotReleaseWhatWasNotDelivered() public {
        uint256 id = _fund(_one(10e6));
        vm.warp(block.timestamp + 5 days);
        vm.expectRevert(AgentEscrow.InvalidState.selector);
        escrow.releaseAfterReview(id);
    }

    function testMilestonesEachGetTheirOwnReviewPeriod() public {
        uint256[] memory ms = new uint256[](2);
        ms[0] = 40e6;
        ms[1] = 60e6;
        uint256 id = _fund(ms);
        vm.prank(provider);
        escrow.deliver(id, keccak256("m1"));
        vm.warp(block.timestamp + 3 days);
        escrow.releaseAfterReview(id);
        AgentEscrow.Job memory j = escrow.getJob(id);
        assertEq(uint8(j.status), uint8(AgentEscrow.Status.Funded), "only the first milestone was released");
        assertEq(j.released, 40e6);
        assertEq(j.deliveredAt, 0);
        vm.expectRevert(AgentEscrow.InvalidState.selector);
        escrow.releaseAfterReview(id);
        vm.prank(provider);
        escrow.deliver(id, keccak256("m2"));
        vm.prank(keeper);
        vm.expectRevert(AgentEscrow.ReviewPeriodNotOver.selector);
        escrow.releaseAfterReview(id); // the second delivery starts a fresh period
        vm.warp(block.timestamp + 3 days);
        escrow.releaseAfterReview(id);
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Paid));
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testProviderCanStillDisputeAfterReviewPeriod() public {
        uint256 id = _delivered(10e6);
        vm.warp(block.timestamp + 4 days);
        vm.prank(provider);
        escrow.dispute(id); // e.g. to have the arbiter look at it; the release is also open to it
        assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Disputed));
    }

    function testFuzzReleaseTimingFollowsTheSnapshottedPeriod(uint32 periodSeed, uint32 waitSeed) public {
        uint32 period = uint32(bound(periodSeed, 1 hours, 30 days));
        vm.prank(buyer);
        escrow.setReviewPeriod(period);
        uint256 id = _delivered(7e6);
        uint256 wait = bound(waitSeed, 0, 31 days);
        vm.warp(block.timestamp + wait);
        if (wait < period) {
            vm.expectRevert(AgentEscrow.ReviewPeriodNotOver.selector);
            escrow.releaseAfterReview(id);
        } else {
            escrow.releaseAfterReview(id);
            assertEq(uint8(escrow.getJob(id).status), uint8(AgentEscrow.Status.Paid));
        }
    }
}
