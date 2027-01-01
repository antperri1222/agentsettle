# AgentSettle: audit scope

This is the brief for security firms quoting an audit of the AgentSettle escrow contract. Contact: Anthony Perri, anthony@goleo.ai.

## In one paragraph

AgentSettle is conditional USDC escrow for AI agents on Base. A buyer, or an agent key spending under the buyer's on-chain policy, locks USDC for a job with a hash of its terms. The provider records a hash of its deliverable. The funds are then settled one of four ways:
- **Approval:** the buyer approves and the provider is paid.
- **Ruling:** after a dispute, the job's named arbiter pays out anywhere from 0 to 100%, minus an optional fee.
- **Silence:** if the buyer neither approves nor disputes within its review period, anyone can release the payment to the provider.
- **Missed deadline:** if the provider doesn't deliver in time, the buyer takes the money back.

A job can also carry optional terms, fixed at funding: a marketplace commission, explicit approval only (no release on silence), a named approver, and a different outcome if the arbiter never rules.

Jobs can be split into up to 10 milestones. This brief describes v8. The version live on Base Sepolia today is v7 ([`0xbf22a0FD…c2b56Eb2`](https://sepolia.basescan.org/address/0xbf22a0FD4Ae74B2A25D468217F47eb9Ac2b56Eb2)); v8 replaces it there before the audit. No version has ever held real funds.

## Scope

| File | Lines | nSLOC (approx.) | In scope |
|---|---|---|---|
| `contracts/src/AgentEscrow.sol` | 967 | ~720 | Yes |
| `contracts/src/MockUSDC.sol` | 19 | — | No (local testing only) |
| OpenZeppelin v5: `SafeERC20`, `ReentrancyGuard`, `IERC20` | — | — | No (unmodified library code) |

- **Repository:** https://github.com/antperri1222/agentsettle (public, Apache-2.0)
- **Commit:** the audit will run on a frozen commit, agreed before the start date. The current head is shown on the repository's main branch; v7 added per-job options (marketplace commission, explicit approval, timeout outcome) and batch provider approval; v8 adds separate approval and disputes about one milestone.
- **Compiler:** Solidity 0.8.24, optimizer on, 200 runs. Built with Foundry.
- **Target chain:** Base mainnet, using native USDC only (6 decimals, no fee-on-transfer; the contract rejects fee-on-transfer tokens).
- **Out of scope:** the TypeScript SDK, MCP server, relay, indexer, x402 middleware, and website. These don't hold funds, but the contract's trust boundary assumes they can be compromised.

## Design

- **No owner, no admin, no upgrades.** USDC address, treasury, and protocol fee (1%, capped at 10%) are `immutable` and set at deployment. There is no pause or rescue function. A fix ships as a new contract.
- **Roles per job:**
  - **Buyer:** funds the job, approves, disputes, refunds after a missed deadline.
  - **Agent** (optional): can do everything the buyer can, but only within the buyer's policy. If the buyer has named an approver for it, it can create jobs and reclaim expired ones, but not approve or dispute.
  - **Approver** (optional, v8): the only address that can approve deliveries on a job that names it. It can also dispute. It can be the buyer itself.
  - **Provider:** delivers, disputes a delivered milestone, can voluntarily refund.
  - **Arbiter:** rules on disputes only. It must differ from the buyer, the provider, and the agent.
- **Spending policies** (`owner → agent`): a per-job cap, a daily cap (UTC day buckets), an expiry, and allowlists of providers and arbiters. They are enforced in `createJobAsAgent`.
- **Arbiter fees:** each arbiter publishes a fee of at most 5%. An increase takes 7 days to apply; a cut applies at once. The fee is snapshotted into the job at funding and taken only when the arbiter rules.
- **Timeouts:**
  - review period per buyer, from 1 hour to 30 days (default 3 days), snapshotted at funding
  - arbiter ruling timeout of 30 days, after which the dispute closes as a 50/50 split of the disputed milestone with no arbiter fee
  - maximum job duration of 90 days
- **Job options (v7):** `createJobWithOptions` and `createJobAsAgentWithOptions` store a `JobOptions` (two slots) next to the job. The `Job` struct and the plain `createJob` functions are unchanged, and a job without options stores nothing and uses the defaults.
  - **Marketplace commission:** up to 30% of every gross amount released to the provider, taken on approval, on release after review, and on the provider's share of a ruling. Never on refunds. The buyer pays nothing extra. The marketplace can't be the buyer, provider, agent, or arbiter.
  - **Explicit approval:** `releaseAfterReview` always reverts, and the buyer side can dispute a delivery at any time. The provider can also dispute at any time, so a silent buyer can't lock the funds.
  - **Timeout outcome:** the provider's share (0 to 100%) and the wait (7 to 90 days) when the arbiter never rules, in place of 50/50 after 30 days.
  - **Agent keys:** an agent can only name a marketplace its owner has approved for it, up to a commission the owner sets (`marketplaceMaxBps`).
- **Batch approval (v7):** `setProvidersAllowed` applies `setProviderAllowed` to a list, all or nothing.
- **Separate approval (v8):** `setAgentApprover(agent, approver)` makes every job that agent funds afterwards require approval from `approver`, whatever options the agent passes. The agent also can't choose timeout terms that are better for the provider than the defaults, because an unanswered dispute is another way to get paid. A buyer can name an approver on its own jobs through `JobOptions.approver`. The approver can't be the provider, arbiter, marketplace, or agent.
- **Milestones:** each is delivered and released on its own. Since v8, a dispute concerns only the current milestone. `resolve(id, providerShareBps, endJob)` divides that milestone. The job then either goes on with the next one, with its deadline moved by the time the dispute took, or ends, and the later milestones return to the buyer whole. A timed-out dispute always ends the job.
- **Idempotency:** `(buyer, clientRef)` is unique, so a retried request can't fund the same order twice.
- **Payouts that fail (v6):** if a transfer to the provider, buyer, arbiter, treasury, or marketplace fails (for example, the address is on USDC's blocklist), the amount is recorded in `owed` and the job settles anyway. `withdrawOwed(account)` pays it to that same account once transfers succeed; anyone may call it, and it can never redirect funds. A transfer that fails for lack of gas reverts instead of deferring (`TransferOutOfGas`).

## Properties we expect to hold

These are checked by Foundry invariant tests in `contracts/test/AgentEscrow.invariant.t.sol`:

1. The escrow's USDC balance equals the sum of unreleased amounts across open jobs plus `totalOwed` (`invariant_escrowBalanceEqualsOpenJobs`), and `totalOwed` equals the sum of the parties' owed balances (`invariant_owedSumsUp`).
2. Total USDC is conserved. Every unit funded ends up with the provider, buyer, treasury, arbiter, marketplace, or the escrow, and a deferred payout counts toward its recipient (`invariant_totalConservation`, `invariant_ghostAccounting`). The handler blocks and unblocks parties at random, as USDC's issuer can.
3. Released milestones never exceed the job's milestone count or amount (`invariant_milestoneBounds`).
4. A job settles at most once (`invariant_settleAtMostOnce`).
5. A marketplace receives, or is owed, exactly its agreed commissions (`invariant_totalConservation`).

We also expect these to hold:

- Only the job's arbiter can rule, and only on a disputed job.
- An agent can never spend beyond its owner's caps or allowlists.
- Funds can never go to an address other than the job's buyer, provider, arbiter (its fee), marketplace (its commission), or the treasury, including owed balances.
- An agent key can never cause a commission to be paid to a marketplace its owner has not approved, or above the owner's limit.
- A job created without options, by an agent with no approver, behaves as in v6, with two exceptions: a provider can't dispute before delivering (v7), and a ruling divides only the current milestone (v8).
- An agent with an approver can never cause the provider to be paid, by approving, disputing, waiting, or choosing options. Only the approver, the arbiter, or a timeout on the default terms or stricter can.
- No ruling or timeout ever pays the provider for a milestone that was not in dispute.
- A provider that has not delivered the current milestone can never block `refundExpired` or be paid for that milestone, unless the buyer side opened a dispute.
- No combination of options can leave funds permanently locked.

## Test suite

152 Foundry tests: unit, fuzz (1,000 runs), and invariant tests with a handler that covers rulings, timeouts, fee changes, review-period releases, blocklisted parties, random job options (valid and invalid), rulings that continue or end a job, and jobs with an approver. The handler runs with `fail_on_revert`, so a failed check inside it fails the run. To run them:

```
npm run setup:contracts && cd contracts && forge test
```

## Static analysis already run

Slither 0.11, all detectors, on v8: **no high- or medium-severity findings.** v7 had two medium results (`incorrect-equality` on `amount == 0` and `commission == 0`), which we had reviewed as false positives. Slither no longer reports them after the settlement code was reorganized, although both checks are still there.

- **Low, 12 × `timestamp`:** intended. Deadlines, review periods, and timeouts are measured in hours to days.
- **Informational:** mixed pragma versions, from OpenZeppelin dependencies.

## Known issues and accepted risks

These are documented in [THREAT_MODEL.md](THREAT_MODEL.md). We'd like your view on each:

- **USDC blocklist: addressed in v6** with deferred payouts (see Design). We'd value review of `_send`'s out-of-gas check (`gasleft() <= gasBefore / 63`) and of whether any path can leave `totalOwed` out of step with the balance.
- **Daily-cap boundary.** UTC day buckets allow up to 2× the daily cap to be spent across midnight.
- **Agent self-approval: optional protection since v8.** By default, a compromised agent key can approve a colluding provider on its allowlist, up to the policy caps. An owner can rule that out with `setAgentApprover`. Two things remain: a colluding provider can deliver junk, dispute, and collect the timeout share (at most half by default) if the arbiter never rules, and an agent can still spend the budget on bad jobs that someone then has to refuse.
- **Arbiter power.** Within a disputed job, the arbiter decides the split, and there is no appeal. It can't touch other jobs or send funds anywhere else.
- **Silent buyer.** A buyer offline longer than its review period accepts the delivery by default. This is intended. A job can opt out with explicit approval.
- **Dispute before delivery: fixed in v7.** Up to v6, a provider could dispute a job it had not delivered, which blocked the buyer's refund, and collect half if the arbiter never ruled (reported by an outside reviewer, December 2026). `dispute()` now reverts with `NothingDelivered` for a provider on an undelivered milestone.
- **Payment for undelivered milestones: fixed in v8.** Up to v7, a provider could deliver the first of several milestones, dispute it, and collect half of everything still held if the arbiter never ruled.
- **A lost approver.** If an approver's key is lost, its open jobs can't be approved. They can still be disputed by the buyer or the provider, refunded, or ruled on, so the funds aren't locked.
- **Disputes move the deadline (v8).** When a job goes on after a ruling, its deadline moves by the length of the dispute. A job can therefore run past the 90-day maximum, but only by time the arbiter took.
- **Worthless delivery.** The contract can't judge quality. A provider can deliver junk and then dispute, or be disputed; if the arbiter also never rules, the timeout share applies. A buyer who loses confidence in an arbiter can use a refund as the timeout outcome.
- **Arbiter fee when the buyer wins.** The arbiter's fee (5% at most) comes out of the disputed amount, so a buyer who wins still bears it.
- **One-sided job options.** A buyer can fund a job whose options favor it, such as a full refund if the arbiter never rules. The provider sees the options on-chain before it starts and can decline by refunding. Providers that accept jobs automatically must check them; our x402 middleware rejects any job with options that are worse for the provider than the defaults.
- **Related addresses.** The contract checks that the marketplace and arbiter are different addresses. It cannot know whether the same company controls both.

## Changes before the freeze

v8 contains the features a marketplace asked for. We don't plan to add more before the freeze, and we will not change code after the start date.

## Deliverables we're asking for

- A report with findings rated by severity
- A review of our fixes, and a final report we can publish
- A rough start date, the number of auditor-days, and the price
