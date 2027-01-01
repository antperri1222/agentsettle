# Threat model (incomplete; must expand before testnet and mainnet)

## Assets and trust assumptions
- Assets: escrowed USDC, delegated agent budgets, signing rights, confidential task results, settlement proofs.
- The buyer and provider are mutually distrustful.
- Each job's arbiter is a trust dependency for that job. In v2 the arbiter is chosen per job (not one for the whole deployment), visible to the provider before work starts, and agents can only name arbiters their owner allowlisted. On the current testnet deployment the only listed arbiter is run by the buyer's own operator, so it is **not independent** for that buyer's jobs.
- An LLM can be prompt-injected by arbitrary job content; it is not an authority for money transfers.
- Evidence hashes guarantee integrity relative to a submitted commitment, not quality, provenance, or honesty.

## Minimum protective controls
1. Enforce agent limits with smart-wallet permissions or checked transaction authorization, including chain, contract, token, destination, amount, nonce, expiry, and wallet signer.
2. Reject unsigned / replayed / modified authorizations; support idempotent retries.
3. Enforce a specific USDC token address; no arbitrary contract addresses presented as trusted collateral.
4. Require strict access checks for buyer, provider, arbiter and admin actions.
5. Prevent reentrancy and double settlement; account for fee rounding and non-standard ERC-20 behavior.
6. Index blockchain events with reorg handling and confirmation states; distinguish submission from irreversible settlement.
7. Set deadline rules; make dispute and recovery authority visible to users.
8. Throttle API calls, authenticate humans and wallets, and require human confirmation for dangerous actions.
9. Keep secrets in external signing/wallet infrastructure; never accept seed phrases or production private keys in agent prompts.
10. Protect deliverable storage access and redact client-confidential material from logs and on-chain metadata.
11. Detect anomalous purchasing loops, sybil behavior, self-trading, and artificial transaction volume.
12. Audit all smart contracts independently, fuzz and invariant test, examine upgrade/admin keys, and obtain legal/compliance review.

## Status of controls (Phase 1, 2026-11-03)
Implemented and tested (`npm run test:all`):
- **On-chain access control**: only the provider delivers; only the buyer, or the buyer's delegated agent, approves or reclaims; only the job's own named arbiter resolves (v2). Tested for strangers, swapped roles and fuzzed callers.
- **No double settlement**: terminal states are final. This is invariant-tested: each job settles at most once, the escrow balance equals the sum of open jobs, and total value is conserved.
- **Reentrancy**: `nonReentrant` plus checks-effects-interactions. Tested with a hostile token that re-enters `approve`, `providerRefund` and `resolve`.
- **Asset mismatch**: the escrow rejects fee-on-transfer tokens. The SDK refuses to connect unless the chain ID and the escrow's `usdc()` match the verified registry, and the deploy script checks decimals and symbol on-chain.
- **Wallet-enforced spend policy**: owner → agent SpendPolicy with per-job cap, daily cap, provider allowlist, expiry and revocation, enforced in `createJobAsAgent`. Refunds do not restore daily budget. The SDK only approves exact token amounts.
- **Idempotency / replay**: a per-buyer `clientRef` blocks a second funding of the same request, and the SDK returns the existing job on retry. Transaction replay is covered by account nonces and EIP-155 chain IDs.
- **Party separation**: a job's arbiter cannot be its buyer, provider or buyer agent (checked at creation). The provider cannot be the buyer or agent.
- **Milestones (v3)**: a job can be split into up to 10 stages. Each approval releases only the current stage; disputes, rulings and refunds never touch a stage that is already settled, and since v8 a ruling divides only the disputed stage, so an approved stage can't be clawed back and an unapproved one can't be taken early. Agent caps apply to the job total at creation.
- **Arbiter choice (v2)**: a buyer agent can only name arbiters on its owner's on-chain arbiter allowlist, so a compromised agent cannot route disputes to a friendly arbiter. The provider sees the arbiter before working and can decline by refunding.
- **Server holds no keys**: dashboard chain mode is read-only, and state comes from indexed events reconciled against storage.

## Known limitations (open)
- **Arbiter power**: once a job is disputed, its arbiter divides the disputed milestone between the provider and the buyer, anywhere from 0% to 100% (v4), decides whether later milestones go on or are refunded (v8), and takes the fee that was locked into the job when it was funded. It cannot send funds anywhere else, touch other jobs, or change its fee on jobs already funded. There is no appeal. A compromised arbiter key can misdirect the disputed jobs that name it (only those). Owners can stop agents naming it with `disallow-arbiter`; existing jobs keep their arbiter.
- **Arbiter fees (v4)**: each arbiter publishes its fee on-chain (at most 5%). Raises take 7 days to apply, so an arbiter cannot raise its fee just before a job is funded; cuts apply at once. The fee in effect at funding is stored in the job, and is paid only when the arbiter rules.
- **Unresponsive arbiter (v4)**: if the arbiter has not ruled 30 days after a dispute opens, either party can close it as an even split (half to the provider minus the protocol fee, half to the buyer), with no arbiter fee. By default the parties split the disputed milestone, and later ones are refunded (before v8 the split covered everything still held, including work never delivered); a v7 job can set a different share and a wait of 7 to 90 days. Before v4, a disputed job stayed frozen until its arbiter acted.
- **Dispute statements** are shared through the relay, signed by a party and readable only by the job's parties. They are not on-chain, the relay operator can read them, and their text is untrusted.
- **Silent buyer after delivery (v5)**: each job carries the buyer's review period (default 3 days, 1 hour to 30 days, set by the owner and locked in at funding, so the provider sees it before working). If the buyer neither approves nor disputes in that time, anyone can release the delivered milestone to the provider, and the buyer side can no longer dispute it. A buyer agent that is offline for longer than the review period therefore accepts deliveries by default: owners should pick a period their review process can meet. Before v5, funds stayed locked until someone disputed.
- **Job options (v7)**: the buyer chooses them, so the provider has to check them. A commission lowers what the provider receives, and the timeout outcome can favor either side. Options are fixed at funding and visible on-chain, the MCP tools show them as `special_terms` with the provider's real payout, and the provider can decline by refunding. The x402 middleware serves requests automatically, so it refuses any job whose options are worse for the provider than the defaults.
- **Marketplace commission and agent keys (v7)**: without a check, a stolen agent key could name an attacker as the "marketplace" and send it up to 30% of each payment. Agents can therefore only name marketplaces their owner approved, each with its own maximum commission. A marketplace and an arbiter must be different addresses, but the contract cannot tell whether one company controls both.
- **Explicit approval (v7)**: a job can opt out of release on silence. A buyer who goes quiet then can't be charged by default, and can't lock the funds either: the provider can dispute at any time, and the arbiter or the timeout settles it.
- **Dispute before delivery (fixed in v7)**: up to v6, including the v5 contract used on Base Sepolia until December 28, 2026, a provider could dispute a job without delivering, even after the deadline. That blocked `refundExpired`, and if the arbiter stayed silent for 30 days the provider collected half. This document used to say neither side gains from a stalled arbiter, which was wrong. In v7 a provider can only dispute a milestone it has delivered. What remains: a provider can deliver something worthless and then dispute, so buyers should pick responsive arbiters or set the timeout outcome to a refund. Found by an outside reviewer.
- **USDC blocklist (fixed in v6)**: before v6, if Circle blocklisted the provider, every payout to it reverted and the job stayed stuck until the arbiter refunded; a blocklisted buyer made refunds revert, and a blocklisted party could block a split ruling for everyone. In v6 a payout that fails is recorded as `owed` to that address and the job settles; the other parties are paid as usual. The owed amount can only be withdrawn to the same address (`withdrawOwed`), and only once transfers to it succeed again, so the escrow never helps move funds around an issuer freeze. A transfer that fails because the caller supplied too little gas reverts the whole call (`TransferOutOfGas`) instead of being deferred.
- **Separate approval (v8)**: an owner can require someone else to approve everything an agent buys. The contract adds the approver to the agent's jobs, blocks the agent from approving and disputing them, never releases them on silence, and stops the agent from choosing timeout terms that favor the provider. What's left is the timeout itself: if a colluding provider delivers junk and disputes, and the arbiter never rules, it gets the timeout share (half by default).
- **Delegated agent can approve** jobs it created, unless the owner has named an approver. Exposure is bounded by the policy caps, but a compromised agent could approve a colluding provider on the allowlist. Owners should keep allowlists tight and dispute from the owner key.
- **Daily cap uses UTC day buckets** (`block.timestamp / 1 days`), so up to 2× the daily cap can be spent across a midnight boundary.
- **Indexer** is in-memory and treats N confirmations as final. A reorg deeper than N would not be repaired, and there is no persistent store yet.
- **No emergency stop on-chain**: there is no pause, by design. New jobs can be stopped only in our own tools (relay switch `NEW_JOBS_STOPPED`); owners can cut their exposure with `npm run owner -- stop`. See `docs/EMERGENCY_PLAN.md`. Whoever runs the relay can use the switch to refuse new jobs, but not to touch existing ones.
- **Simulation mode** remains unauthenticated by design. Its `actorId` values authorize nothing on-chain.
- **x402 escrow** (`docs/X402.md`): the buyer receives the response before paying; a buyer who never approves is covered by the review period (v5), after which the provider releases the payment. The in-process lock against two concurrent requests on one job covers a single server instance; across instances, the contract's `deliver()` state check is the guard (the second request's work is wasted, but its response is never released). An authorization signature can be replayed within its 5-minute window only for the same job and the same request, and the job pays once.
- `MockUSDC` can be minted by anyone and exists only for local Anvil.
- Not audited, and no formal verification or disclosure process yet.

## Before actual funds
- Require authenticated wallet custody/policy and a threat-model review by an experienced security engineer.
- Independent Solidity audit and contract test coverage, including fuzz/invariant, simulations and negative tests.
- Mainnet deployment runbook with monitors, contingency process and access-controlled deployer/arbiter keys.
- Jurisdiction-specific legal advice covering payment services, money transmission, escrow/custody, sanctions, and possible future token issuance.
