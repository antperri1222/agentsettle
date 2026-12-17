# AgentSettle: audit scope

This is the brief for security firms quoting an audit of the AgentSettle escrow contract. Contact: Anthony Perri, anthony@goleo.ai.

## In one paragraph

AgentSettle is conditional USDC escrow for AI agents on Base. A buyer, or an agent key spending under the buyer's on-chain policy, locks USDC for a job with a hash of its terms. The provider records a hash of its deliverable. The funds are then settled one of four ways:
- **Approval:** the buyer approves and the provider is paid.
- **Ruling:** after a dispute, the job's named arbiter pays out anywhere from 0 to 100%, minus an optional fee.
- **Silence:** if the buyer neither approves nor disputes within its review period, anyone can release the payment to the provider.
- **Missed deadline:** if the provider doesn't deliver in time, the buyer takes the money back.

Jobs can be split into up to 10 milestones. The contract is live on Base Sepolia (v5, [`0x2Af7A0a9…b4931228`](https://sepolia.basescan.org/address/0x2Af7A0a94fB90516f91B2c7614Fe62d1b4931228)) and has never held real funds.

## Scope

| File | Lines | nSLOC (approx.) | In scope |
|---|---|---|---|
| `contracts/src/AgentEscrow.sol` | 609 | ~445 | Yes |
| `contracts/src/MockUSDC.sol` | 19 | — | No (local testing only) |
| OpenZeppelin v5: `SafeERC20`, `ReentrancyGuard`, `IERC20` | — | — | No (unmodified library code) |

- **Repository:** https://github.com/antperri1222/agentsettle (public, Apache-2.0)
- **Commit:** the audit will run on a frozen commit, agreed before the start date. The current head is shown on the repository's main branch; v6 (this brief) adds deferred payouts for addresses that cannot receive USDC.
- **Compiler:** Solidity 0.8.24, optimizer on, 200 runs. Built with Foundry.
- **Target chain:** Base mainnet, using native USDC only (6 decimals, no fee-on-transfer; the contract rejects fee-on-transfer tokens).
- **Out of scope:** the TypeScript SDK, MCP server, relay, indexer, x402 middleware, and website. These don't hold funds, but the contract's trust boundary assumes they can be compromised.

## Design

- **No owner, no admin, no upgrades.** USDC address, treasury, and protocol fee (0.5%, capped at 10%) are `immutable` and set at deployment. There is no pause or rescue function. A fix ships as a new contract.
- **Roles per job:**
  - **Buyer:** funds the job, approves, disputes, refunds after a missed deadline.
  - **Agent** (optional): can do everything the buyer can, but only within the buyer's policy.
  - **Provider:** delivers, disputes, can voluntarily refund.
  - **Arbiter:** rules on disputes only. It must differ from the buyer, the provider, and the agent.
- **Spending policies** (`owner → agent`): a per-job cap, a daily cap (UTC day buckets), an expiry, and allowlists of providers and arbiters. They are enforced in `createJobAsAgent`.
- **Arbiter fees:** each arbiter publishes a fee of at most 5%. An increase takes 7 days to apply; a cut applies at once. The fee is snapshotted into the job at funding and taken only when the arbiter rules.
- **Timeouts:**
  - review period per buyer, from 1 hour to 30 days (default 3 days), snapshotted at funding
  - arbiter ruling timeout of 30 days, after which the dispute closes as a 50/50 split with no arbiter fee
  - maximum job duration of 90 days
- **Milestones:** each is delivered and released on its own. A dispute and its ruling cover only what is still unreleased.
- **Idempotency:** `(buyer, clientRef)` is unique, so a retried request can't fund the same order twice.
- **Payouts that fail (v6):** if a transfer to the provider, buyer, arbiter, or treasury fails (for example, the address is on USDC's blocklist), the amount is recorded in `owed` and the job settles anyway. `withdrawOwed(account)` pays it to that same account once transfers succeed; anyone may call it, and it can never redirect funds. A transfer that fails for lack of gas reverts instead of deferring (`TransferOutOfGas`).

## Properties we expect to hold

These are checked by Foundry invariant tests in `contracts/test/AgentEscrow.invariant.t.sol`:

1. The escrow's USDC balance equals the sum of unreleased amounts across open jobs plus `totalOwed` (`invariant_escrowBalanceEqualsOpenJobs`), and `totalOwed` equals the sum of the parties' owed balances (`invariant_owedSumsUp`).
2. Total USDC is conserved. Every unit funded ends up with the provider, buyer, treasury, arbiter, or the escrow, and a deferred payout counts toward its recipient (`invariant_totalConservation`, `invariant_ghostAccounting`). The handler blocks and unblocks parties at random, as USDC's issuer can.
3. Released milestones never exceed the job's milestone count or amount (`invariant_milestoneBounds`).
4. A job settles at most once (`invariant_settleAtMostOnce`).

We also expect these to hold:

- Only the job's arbiter can rule, and only on a disputed job.
- An agent can never spend beyond its owner's caps or allowlists.
- Funds can never go to an address other than the job's buyer, provider, arbiter (its fee), or the treasury, including owed balances.

## Test suite

105 Foundry tests: unit, fuzz (1,000 runs), and invariant tests with a handler that covers rulings, timeouts, fee changes, review-period releases, and blocklisted parties. To run them:

```
npm run setup:contracts && cd contracts && forge test
```

## Static analysis already run

Slither 0.11 with all 102 detectors, on v5 and again on v6: **no high- or medium-severity findings.** It reported 12 informational results:
- block-timestamp comparisons, which are intended (deadlines and review periods are measured in hours to days)
- mixed pragma versions inside OpenZeppelin dependencies

## Known issues and accepted risks

These are documented in [THREAT_MODEL.md](THREAT_MODEL.md). We'd like your view on each:

- **USDC blocklist: addressed in v6** with deferred payouts (see Design). We'd value review of `_send`'s out-of-gas check (`gasleft() <= gasBefore / 63`) and of whether any path can leave `totalOwed` out of step with the balance.
- **Daily-cap boundary.** UTC day buckets allow up to 2× the daily cap to be spent across midnight.
- **Agent self-approval.** A compromised agent key can approve a colluding provider on its allowlist, up to the policy caps.
- **Arbiter power.** Within a disputed job, the arbiter decides the split, and there is no appeal. It can't touch other jobs or send funds anywhere else.
- **Silent buyer.** A buyer offline longer than its review period accepts the delivery by default. This is intended.

## Possible changes before the freeze

We're talking to marketplace partners now and may add one small feature before freezing the code: an optional **platform fee** set at funding and paid at release, likely 30 to 60 lines. Please quote both with and without it. We will not change code after the start date.

## Deliverables we're asking for

- A report with findings rated by severity
- A review of our fixes, and a final report we can publish
- A rough start date, the number of auditor-days, and the price
