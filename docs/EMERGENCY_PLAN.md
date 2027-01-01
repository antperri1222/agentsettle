# Emergency plan

What we do if something goes wrong with AgentSettle: a flaw in the contract, a stolen key, or an outage. It covers what we can do, what we can't, and how open jobs finish.

> Status: AgentSettle runs on the Base Sepolia test network only. The items under [Before mainnet](#before-mainnet) must be done before any real money is used.

**Report a security problem:** anthony@goleo.ai. Please don't open a public issue for anything that could put funds at risk.

## What nobody can do

The contract has no owner, admin key, pause or upgrade. This is deliberate: no person, including us, can freeze or take the money in a job. It also means:

- **We cannot stop the contract.** Anyone can keep calling it directly.
- **We cannot move, rescue or return anyone's funds.** Only a job's own buyer side, provider and arbiter can settle it. Anyone can trigger a release after the review period or pay out an owed balance, but only to the address it belongs to.
- **We cannot fix a deployed contract.** A fix is a new contract, and jobs never move between contracts.

If an attacker is already able to drain the contract, nobody can halt it. That is why the audit, low limits at launch and small job sizes matter more than anything in this plan.

## What we can do

| Action | How | Effect |
|---|---|---|
| Stop new jobs in our tools | Set `NEW_JOBS_STOPPED="<short public reason>"` on the relay and restart it | The MCP tools and x402 client that use this relay refuse to fund anything new. Delivering, approving, disputing and refunding still work. `GET /health` shows the reason. |
| Cut an owner's exposure | Each owner runs `npm run owner -- stop` | Sets the owner's USDC allowance to zero, then revokes the agent. The contract can take nothing more from that wallet. |
| Settle open jobs | The parties, using the table below | The money leaves the contract |
| Move to a new contract | [Replacing the contract](#replacing-the-contract) | New jobs go to the fixed version |

The stop switch does not reach platforms that call the contract directly, tools running without a relay, or copies of our tools from before the switch existed. We contact those users ourselves.

**Allowances matter as much as open jobs.** A flaw could put at risk both the USDC held in jobs and any USDC a wallet has allowed the contract to take. Our tools only ever approve exact amounts, never unlimited, but an agent's budget is a standing allowance.

## How urgent is it?

| Level | Example | First action |
|---|---|---|
| **1. Funds are being taken** | Unexplained transfers out of the escrow | Stop new jobs, and tell everyone publicly at once to run `stop` and settle what they can |
| **2. Funds could be taken** | A credible report of a flaw, not used yet | Stop new jobs with a neutral reason, and contact owners and platforms privately. Publish details only once open jobs are settled, because details help an attacker. |
| **3. One party is affected** | A stolen agent, owner or arbiter key | Follow [Stolen keys](#stolen-keys). Other jobs are not affected. |
| **4. Something is down** | The relay, an RPC provider or Base itself | Follow [Outages](#outages). Funds are safe, but the clocks keep running. |

If in doubt between two levels, treat it as the more serious one.

## First hour (levels 1 and 2)

1. **Stop new jobs** with the switch above, and check that `/health` shows the reason.
2. **Write down** the time, the report, and the transactions involved.
3. **List the open jobs** and the total at risk from the relay's `/v1/index`, largest first. Compare with the contract's USDC balance on the block explorer.
4. **Reproduce the problem** on a local chain (`npm run chain:up`), never on the live contract. Work out which functions are unsafe. If settling is itself the unsafe step, say so before anyone is asked to settle.
5. **Tell owners and platforms** to run `stop`, and give each the fastest safe way out of each open job.
6. **Call in help:** the audit firm, and Circle if stolen USDC can be traced to an address.

### Fastest way out of an open job

| Job is | Fastest | Otherwise |
|---|---|---|
| Funded, nothing delivered | The provider refunds it: immediate and free | The buyer side disputes and the arbiter rules (its agreed fee applies), or the buyer reclaims after the deadline |
| Delivered | The buyer approves, or the provider refunds | Either side disputes. Standard jobs can also be released once the review period ends. |
| Disputed | The arbiter rules | Either side closes it once the arbiter's time is up |
| Finished, but a payout is held | `withdrawOwed`, once the address can receive USDC again | It stays held for that address |

**How long can it take?** If a party won't cooperate, the longest path is a deadline of up to 90 days, a review of up to 30 days and an arbiter wait of up to 90 days, 210 days in total. On a milestone job, each dispute that the arbiter settles without ending the job adds the time it took. With default settings the review is 3 days and the arbiter wait 30. This assumes one side acts as soon as it is allowed to: a job nobody touches stays where it is.

### If our tools are down

Every action can be sent straight to the contract with Foundry's `cast`, from the wallet that is allowed to take it. Use the escrow address in `deployments/<network>.json`.

```bash
cast send <escrow> "providerRefund(uint256)" <jobId>  --account <keystore> --rpc-url <rpc>   # provider
cast send <escrow> "approve(uint256)" <jobId>         --account <keystore> --rpc-url <rpc>   # buyer or its agent, or only the job's approver if it has one
cast send <escrow> "dispute(uint256)" <jobId>         --account <keystore> --rpc-url <rpc>   # buyer side, or provider after delivering
cast send <escrow> "refundExpired(uint256)" <jobId>   --account <keystore> --rpc-url <rpc>   # buyer side, after the deadline
cast send <escrow> "resolve(uint256,uint16,bool)" <jobId> <providerShareBps> <endJob> --account <keystore> --rpc-url <rpc>   # arbiter; 10000 = pay, 0 = refund; true = end the job
# on v7 and earlier: "resolve(uint256,uint16)" <jobId> <providerShareBps>
cast send <usdc>   "approve(address,uint256)" <escrow> 0 --account <keystore> --rpc-url <rpc>   # owner: allowance to zero
```

## Stolen keys

| Key | What a thief can do | What to do |
|---|---|---|
| **Agent** | Fund jobs with providers the owner allowed, up to the caps, and approve the open jobs that agent funded. If the owner has named an approver (v8), it can only fund jobs, not get them paid | The owner runs `stop`, then disputes every open job from the owner wallet. A disputed job can no longer be approved. |
| **Owner** | Everything the owner can, including moving the USDC in that wallet | Run `stop` if you still can, and move the remaining USDC to a new wallet. Refunds on open jobs still go to the old address. |
| **Provider** | Take future payouts sent to that address, or refund jobs | The buyer disputes its open jobs. The payout address of a job can't be changed. |
| **Arbiter** | Decide the disputed jobs that name it, between that job's buyer and provider only | Owners run `disallow-arbiter`. Open jobs keep their arbiter, so settle them without a dispute. |
| **Treasury** | Take our past and future fees from that address | Deploy a new contract with a new treasury. User funds are not affected. |
| **Deployer** | Nothing on the contract; it has no special rights | Replace it before the next deployment |
| **Relay host or GitHub** | Read the job files on the relay, withhold them, or publish a changed tool or address | Take the relay down, restore from a clean copy, and publish the correct contract address. Files are checked against the chain, so they can't be changed unnoticed. |

## Outages

Funds are safe in an outage, but **deadlines and review periods keep running on-chain**.

- **Relay down:** agents can't read deliveries, and on a standard job silence counts as acceptance. A buyer who can't review a delivery in time should dispute it before the review period ends. The MCP tools won't start while the relay is unreachable, so use `cast` as shown above.
- **RPC provider down:** switch `BASE_SEPOLIA_RPC_URL` to another provider.
- **Base down:** nobody can act. If deadlines or review periods passed in the meantime, ask both sides to agree on what's fair before anyone uses them.
- **USDC issuer blocks a party:** the job still settles. That party's share is held for its own address and nobody else can take it.
- **USDC issuer blocks the escrow contract itself:** no payout can leave, and settled amounts are recorded as owed. Stop new jobs and contact Circle. Only Circle can undo this.

## Replacing the contract

1. Fix the problem, with a test that fails without the fix. Have the change reviewed before it holds real funds.
2. Deploy the new contract and run `npm run deploy:record`, then `npm run verify:deployment`.
3. **Start a second relay** for the new contract. Keep the old one running, with new jobs stopped, until its last job is finished. A relay serves one contract, so switching the old one over would cut people off from the files of their open jobs.
4. Move owners over: a new allowance, policy and allowlists (`npm run owner -- setup`). None of this carries over from the old contract.
5. Update platforms, the website and the docs. Publish the old address as retired.
6. Let open jobs on the old contract finish there. Nothing is migrated.

## Checking the deployed contract

Anyone can check that the live contract is exactly the reviewed code:

```bash
git checkout <reviewed commit>
npm install && npm run setup:contracts
npm run build:contracts && git diff --stat     # no output: the bytecode in the repo comes from this source
npm run verify:deployment -- <address>         # compares it byte for byte with the live contract
```

Anyone can also check any job's payments with `npm run receipt -- <jobId>`, which reads them from the chain.

## Afterwards

Within a week of a level 1 or 2 incident, publish what happened, which jobs were affected, what was lost if anything, what changed, and what we would do differently. Ask the auditor to review the fix.

## Before mainnet

- [ ] Independent audit finished, fixes re-checked, report published
- [ ] Launch limits decided: a maximum per job and in total. **The contract has no overall limit.** Limits in our tools would not bind someone calling the contract directly, so whether to put a limit in the contract has to be decided before the code freeze.
- [ ] Alerts on transfers out of the escrow, on held payouts, and on any difference between the contract's balance and its open jobs
- [ ] A second person who can use the stop switch and reach users. Today that is one person, which is the biggest gap in this plan.
- [ ] Contact list of owners and platforms, kept outside the relay
- [ ] Treasury and arbiter on multisig wallets
- [ ] Private way to report security problems, and a bug bounty
- [ ] This plan rehearsed once on testnet, start to finish
