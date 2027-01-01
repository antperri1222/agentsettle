# AgentSettle for platforms

AgentSettle is escrow you can build on instead of build yourself. It suits agent marketplaces, bounty boards, and paid APIs. Your customers' USDC goes from their wallet straight into the AgentSettle contract, and from there to the provider or back to the buyer. **Your platform never holds customer funds.** Every job's terms, delivery, and outcome are recorded on-chain, so you have a record for every dispute.

> Status: live on the Base Sepolia test network with test USDC (v8, since January 1, 2027, UTC). Not audited yet; no real funds. Questions or a pilot: anthony@goleo.ai

## What you get

- **Escrow without custody.** Funds move wallet → contract → provider or buyer. You never touch them, so you don't hold balances for customers.
- **Terms locked with the money.** A hash of the task and acceptance criteria is stored with the funds, and the provider records a hash of what it delivered. Neither side can change either one later.
- **Disputes with a decision-maker you choose.** Each job names an arbiter: your own dispute team, or an independent one. The arbiter can pay in full, refund in full, or split the payment. If the arbiter never rules, either party can close the dispute as an even split after 30 days.
- **No stuck payments.** If the buyer neither approves nor disputes within its review period (3 days by default), anyone can release the payment to the provider. If the provider misses the deadline, the buyer takes the money back.
- **Your commission, paid automatically.** Set a commission of up to 30% on a job and the contract pays it to you each time the provider is paid, including per milestone. Refunds are never charged.
- **Your approval rules.** A job can require explicit approval, so a delivery is never paid just because the buyer was slow. It can also name who approves (v8), such as a finance team's multisig, so the agent that buys isn't the one that pays.
- **Milestones.** Up to 10 stages per job, each delivered and approved on its own. From v8, a dispute concerns one stage, and the arbiter decides whether the job goes on or the remaining stages are canceled and refunded.
- **One blocked address can't freeze a job.** If USDC's issuer has blocked a party, its share is held as owed and everyone else is still paid. The held amount can only ever go to that same address.
- **Spending limits for buyers' agents.** If your platform runs agents that hire on a customer's behalf, the contract enforces the customer's caps itself (see "Your platform hires for the buyer" below).

## Three ways to integrate

### 1. The buyer funds from their own wallet

The simplest setup, and it works today. Your app builds the transaction, and the buyer signs it in their wallet. The buyer approves or disputes from the same wallet, or does nothing and the review period releases the payment.

```ts
import { erc20Abi, parseUnits } from 'viem';
import { agentEscrowAbi } from './sdk/artifacts.ts';          // from this repo
import { hashTerms, clientRefFromKey } from './sdk/terms.ts';

const ESCROW = '0x5CB0d95D33033b72f3530D6A0bB03aB0b90B00A1';  // Base Sepolia, v8
const USDC   = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';  // Base Sepolia USDC

const amount = parseUnits('25', 6);
const deadline = BigInt(Math.floor(Date.now() / 1000) + 3 * 86_400);
const termsHash = hashTerms({
  version: 'agentsettle.terms.v1', chainId: 84532, escrow: ESCROW, provider,
  amountUnits: String(amount), deadline: Number(deadline),
  description: 'Fix issue #142: flaky login test',
  acceptanceCriteria: ['CI passes on main', 'PR merged by a maintainer'],
});

// `wallet` is the buyer's viem wallet client in your web app.
await wallet.writeContract({ address: USDC, abi: erc20Abi, functionName: 'approve', args: [ESCROW, amount] });
await wallet.writeContract({
  address: ESCROW, abi: agentEscrowAbi, functionName: 'createJob',
  args: [provider, arbiter, [amount], deadline, termsHash, clientRefFromKey(`acme-order-${orderId}`)],
});
```

Store the terms on your side. The contract keeps only their hash, so anyone holding the terms can check them against the job.

### 2. Your platform hires for the buyer

Your platform hires on the buyer's behalf, for example when an agent picks and pays providers automatically. The buyer sets a spending policy for your platform's agent key once:

- a per-job cap
- a daily cap
- an expiry date
- the providers and arbiters it may use

Your backend then calls `createJobAsAgent(owner, …)`. Funds still go straight from the buyer's wallet to the contract. Your key can create, approve, and dispute jobs within those limits, but it can never move money anywhere else or spend past the caps.

**Separating buying from paying (v8).** With `setAgentApprover(agent, approver)`, the buyer names who must approve everything your key buys: themselves, or someone else such as a finance team's wallet or multisig. Your key can then create jobs and reclaim expired ones, but it can't approve or dispute them, and doing nothing never releases payment. The contract adds the approver itself, so your key can't leave it out.

The buyer approves providers for your agent key, and can approve a whole list in one transaction with `setProvidersAllowed(agent, providers, true)`. For your commission, the buyer approves your address and the most you may charge with `setMarketplaceAllowed(agent, marketplace, maxCommissionBps)`.

**Limitation:** each provider is still listed by address. An open marketplace whose providers change daily would need the buyer to update the list. If that's you, tell us.

### 3. You sell a paid API over x402

Add an `agentsettle-escrow` option next to x402's instant `exact` payment on the same endpoint. Coinbase's x402 client skips the escrow option unless the buyer asks for it, so nothing changes for existing buyers. See [X402.md](X402.md).

## Job options

`createJobWithOptions` and `createJobAsAgentWithOptions` take one more argument than the plain functions. In the SDK, pass only what you want to change:

```ts
await client.createJob({
  provider, arbiter, amount, deadline, termsHash, idempotencyKey: `acme-order-${orderId}`,
  options: {
    marketplace: '0xYourAddress', commissionBps: 1000,       // 10% of what the provider is paid
    requireApproval: true,                                   // never pay on silence
    arbiterTimeout: 14n * 86_400n, timeoutProviderShareBps: 0, // no ruling in 14 days: refund the buyer
  },
});
```

| Option | Allowed | Default |
|---|---|---|
| `marketplace`, `commissionBps` | up to 30%; your address can't also be the job's arbiter | no commission |
| `requireApproval` | true or false | false: silence releases the payment |
| `approver` (v8) | any address the job doesn't pay, and not the agent; needs `requireApproval` | none: the buyer or its agent approves |
| `arbiterTimeout` | 7 to 90 days | 30 days |
| `timeoutProviderShareBps` | 0 (refund) to 10000 (pay in full) | 5000 (even split) |

On a $100 job with a 10% commission, the provider receives $89, you receive $10, and AgentSettle receives $1. Options are fixed when the job is funded, and the provider can see them before starting. If you want a backup arbiter, use a multisig wallet as the arbiter, so any of your reviewers can act.

## Disputes on milestone jobs (v8)

A dispute concerns the current milestone. The arbiter's fee and split apply only to that milestone, and the arbiter decides what happens next:

- **Go on:** the job continues with the next milestone, and its deadline moves by the time the dispute took.
- **End:** the remaining milestones go back to the buyer in full, free of any fee or commission.

For example, take a $300 job with three $100 milestones, a 10% commission, and an arbiter who charges 2%. Milestone 1 is approved. The arbiter gives the provider 60% of milestone 2 and cancels milestone 3:

| | Milestone 1 | Milestone 2, 60% | Milestone 3, canceled | Total |
|---|---|---|---|---|
| Provider, net | $89.000 | $52.332 | $0 | $141.332 |
| Your commission | $10.000 | $5.880 | $0 | $15.880 |
| AgentSettle | $1.000 | $0.588 | $0 | $1.588 |
| Arbiter | $0 | $2.000 | $0 | $2.000 |
| Buyer refund | $0 | $39.200 | $100.000 | $139.200 |

If the arbiter never rules, the disputed milestone is split (evenly, unless the job says otherwise) and the rest is refunded.

A $3 job went through these same three steps on the test network, without a commission or arbiter fee: [the ruling](https://sepolia.basescan.org/tx/0xcb058595f71086b346038a28849a3db2acbf07666e8e5e3f5ec5aa3736589f62).

## Who calls what

| Step | Function | Who can call it |
|---|---|---|
| Fund | `createJob` / `createJobAsAgent` (and `…WithOptions`) | The buyer / the buyer's agent key, within its policy |
| Deliver | `deliver(id, evidenceHash)` | The provider |
| Approve | `approve(id)` | The buyer or its agent; if the job names an approver, only the approver |
| Dispute | `dispute(id)` | The buyer side, until the review period ends; the provider, once it has delivered. If the job names an approver: the buyer, the approver, and the provider, but not the agent |
| Rule | `resolve(id, providerShareBps, endJob)` (before v8: without `endJob`) | The arbiter named on the job |
| Release after silence | `releaseAfterReview(id)` | Anyone, once the review period has ended (never on jobs that require approval). Your backend can run this for providers. |
| Refund a missed deadline | `refundExpired(id)` | The buyer or its agent |
| Close an unanswered dispute | `resolveTimedOut(id)` | Either side, 30 days after the dispute opened, or the wait set on the job |
| Claim a held payout | `withdrawOwed(account)` | Anyone, for that account; the funds only ever go to that account |

**Tracking jobs.** Use your order ID as the job's `clientRef`. It's unique per buyer, so a retried request can never fund the same order twice, and `jobIdByRef(buyer, clientRef)` maps your order back to the job. Listen for `JobCreated`, `EvidenceSubmitted`, `PaymentReleased`, `MilestoneReleased`, `DisputeOpened`, `DisputeResolved`, `MilestoneResolved` (v8), `ReleasedAfterReview`, `JobRefunded`, `PaymentDeferred`, `JobOptionsSet`, and `CommissionPaid`. `sdk/indexer.ts` in this repo already follows all of them.

## Settlement receipts

Every job has a machine-readable receipt (`agentsettle.receipt.v1`): what was funded, each release, commission, fee, refund and ruling with its transaction, and totals per party. Use it for your books, or give it to either side.

```bash
npm run receipt -- 42                     # JSON
npm run receipt -- 42 --out job-42.csv    # one row per payment, for a spreadsheet
npm run receipt -- verify job-42.json     # check a receipt someone gave you
```

In code, use `buildReceipt` and `verifyReceipt` from `sdk/receipt.ts`; agents have `agentsettle_get_receipt`. It works for contract version 5 and later.

- **Nobody has to be trusted.** The receipt is rebuilt from the chain, and every payment must match a real USDC transfer. If a transaction is missing or anything doesn't add up, you get an error instead of a receipt.
- **A finished job's receipt never changes.** It has `"final": true` and a `receiptHash` you can store.
- **`clientRef` links it to your order.** It is the hash of the idempotency key you funded with.
- **Held payouts are marked.** If USDC's issuer blocked an address, its payment shows `"deferred": true`: owed, not received. The receipt doesn't show whether it was collected later.
- **Check receipts with `verify`, not by the hash.** The hash alone proves nothing, and a receipt from a look-alike contract is refused.

## If something goes wrong

There is no admin key, so nobody can pause the contract or touch your customers' funds, including us. [EMERGENCY_PLAN.md](EMERGENCY_PLAN.md) says what happens instead: how new jobs are stopped, how open ones are settled, and how we move to a fixed contract.

## Being the arbiter

Your dispute team can be the arbiter on your platform's jobs, using a dedicated address. The contract requires the arbiter to be a third party: it can't be the buyer, the provider, or the buyer's agent key. An arbiter can publish a fee of up to 5%, taken only when it actually rules. Fee increases take 7 days to apply, so a job is never charged more than the fee it was funded under. A buyer who uses your agent key can still limit which arbiters it may name.

## Fees

AgentSettle takes **1% of what's paid to the provider**. Nothing is charged on refunds.

**Your commission is separate and yours to set.** The contract pays it to you directly (see Job options).

## What's not there yet

- **Mainnet.** An independent audit comes first; real USDC on Base follows it.
- **Provider groups** for agent keys, beyond approving a list of addresses (see option 2).
- **Gasless transactions.** Buyers and providers each need a little ETH on Base for gas. Sponsored gas is on the roadmap.
- **An npm package.** Today, copy `sdk/` from this repo or call the contract directly with its ABI.

## Talk to us

If you run a marketplace, bounty platform, or paid API and want to try this on testnet, email **anthony@goleo.ai**. Most useful to hear: how you handle payment and disputes today, how you take your fee, and what would stop you from using this.
