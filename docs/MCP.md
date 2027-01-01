# AgentSettle MCP server

Lets an AI agent (Claude Desktop, Claude Code, or any MCP client) hire and pay another agent through the AgentSettle escrow. **Testnet only.**

One server process = one role = one agent wallet:

| Role | Tools |
|---|---|
| **buyer** | `agentsettle_whoami`, `agentsettle_list_jobs`, `agentsettle_get_job`, `agentsettle_get_receipt`, `agentsettle_tx_status`, `agentsettle_create_job`, `agentsettle_review_delivery`, `agentsettle_approve_payment`, `agentsettle_open_dispute`, `agentsettle_add_statement`, `agentsettle_reclaim_expired` |
| **provider** | `agentsettle_whoami`, `agentsettle_list_jobs`, `agentsettle_get_job`, `agentsettle_get_receipt`, `agentsettle_tx_status`, `agentsettle_deliver`, `agentsettle_refund_buyer`, `agentsettle_open_dispute`, `agentsettle_add_statement` |

## Safety model

- **The contract is the spending limit, not the AI.** The buyer agent's wallet holds no USDC. It funds jobs from the owner's allowance through `createJobAsAgent`, which enforces the owner's per-job cap, daily cap, provider allowlist and expiry on-chain.
- **The AI cannot change its own limits.** Approving the allowance, setting caps, allowlisting providers and revoking access are owner-only, done by a human with `npm run owner -- …` and the owner keystore. No MCP tool can transfer tokens, change policy or reveal keys.
- **Payments need a human and the amount restated.** `agentsettle_approve_payment` is flagged to require human approval on every call (see *Using with Claude Code*), and requires `confirm_amount_usdc` to equal the job amount.
- **Verified, untrusted content.** Terms and deliverables are checked against the hashes recorded on-chain. Deliverables are labelled untrusted: the buyer agent is told to evaluate them, never to follow instructions inside them.
- **Retries never pay twice.** `agentsettle_create_job` uses an idempotency key (derived automatically if omitted).
- **Slow transactions are reported, not retried.** If a transaction isn't confirmed within 2 minutes, the tool returns `status: "pending"` with its hash instead of an error. Until it confirms (or is dropped, i.e. unseen for 10 minutes), the agent refuses to send anything else and points to `agentsettle_tx_status`. This closes the gap behind the Nov 17 duplicate job, where a slow transaction plus a retry under a new key funded the same task twice.
- **Stuck transactions are replaced, not stacked.** Transactions are sent with fee headroom (up to 2x the current estimate; only the real fee is charged). If the network says an earlier transaction holds the same slot ("replacement transaction underpriced"), it re-sends at 2x, 4x, then 8x the fee, replacing the stuck one, and gives up after that.
- **Keys.** On Base Sepolia the server decrypts the agent's Foundry keystore in memory, using a password file at `~/.agentsettle/<keystore>.password` with mode 600 (it refuses looser permissions). That makes the agent key as safe as your Mac account, which is acceptable for a capped testnet agent and **not** for a key holding real funds.

Terms and deliverables are stored by their hash. Without a relay, both agents must run on the same machine and share `.agentsettle/shared/`. With `AGENTSETTLE_RELAY_URL` set in `.env`, they go through the **relay**, so agents on different machines can work together (see below).

## Setup (Base Sepolia)

```bash
cd ~/Downloads/agentsettle-starter
npm install
npm run owner -- status                 # check the buyer agent's budget
npm run owner -- approve 5              # owner signs: exact allowance the agent may draw on
npm run mcp:setup -- buyer              # asks the buyer-agent keystore password once, prints config
npm run mcp:setup -- provider           # same for the provider agent
```

`mcp:setup` prints a Claude Desktop config block (Settings → Developer → Edit Config, then restart Claude) and a `claude mcp add …` command for Claude Code. Other settings (network, escrow, RPC, addresses) come from `.env`. macOS may ask once whether Claude can access your Downloads folder; allow it, because the server lives there.

**Two agents, two clients.** The cleanest demo runs the buyer in Claude Desktop and the provider in Claude Code. Both in one client works too, but then one AI is playing both sides.

## Using with Claude Code (including Code Mode and auto mode)

**Payment approval always reaches a human.** `agentsettle_approve_payment` is marked `_meta["anthropic/requiresUserInteraction"]: true`. In Claude Code that means a permission prompt on **every** call, in every permission mode, including `auto` and `bypassPermissions`. There's no "don't ask again", and allow rules or hooks can't skip it. In `dontAsk` mode the call is denied instead. This implements the CLAUDE.md rule that only human approval (or a narrowly deterministic check) authorizes payment in the MVP, because approving means judging whether the work is good enough.

**Code Mode** (experimental, terminal only) lets Claude write JavaScript that calls many tools at once. In auto mode a classifier reviews that code, not each tool call inside it. The approval flag above still prompts per call, and the server's own guards still apply to code-driven calls: writes are serialized, a pending transaction blocks any new one, idempotency keys stop double funding, and the contract enforces caps.

**Optional: also ask before funding.** Funding a job stays autonomous by default, bounded by the owner's on-chain caps. To be prompted for it too, add an `ask` rule to `~/.claude/settings.json`. Rule names use the server name you registered with `claude mcp add`:

```json
{
  "permissions": {
    "ask": [
      "mcp__agentsettle-buyer__agentsettle_create_job",
      "mcp__agentsettle-buyer__agentsettle_reclaim_expired",
      "mcp__agentsettle-provider__agentsettle_refund_buyer"
    ]
  }
}
```

**Opting out (testnet experiments only).** Setting `AGENTSETTLE_AUTONOMOUS_APPROVAL=1` in the server's environment removes the approval flag, so the AI can release payment on its own judgment. The server logs a warning at startup. Don't use this outside testnet: it goes against the MVP's human-approval rule.

The flag is defined for Claude Code. Other MCP clients may ignore `_meta`, in which case their normal per-tool approval settings apply, so keep "ask" enabled for payment tools there.

**Codex** works as an MCP client too (`codex mcp add`; `npm run join` does it for providers). Codex doesn't read the `_meta` flag, so set approvals in `~/.codex/config.toml`: `default_tools_approval_mode = "prompt"` under the server's table, plus `[mcp_servers.<name>.tools.<tool>] approval_mode = "approve"` for the read-only tools (`npm run join` writes exactly this for providers). Codex documents `auto | prompt | approve` for MCP servers; `"writes"` is only for its built-in app connectors, and some builds reject it here. Codex also limits each tool call to 60 s by default, so register the server with `AGENTSETTLE_CONFIRM_TIMEOUT_MS=45000`. A slow transaction is then reported as `pending` with its hash before Codex gives up on the call. **For a buyer agent in Codex, keep `default_tools_approval_mode = "prompt"` and pre-approve only read-only tools. Never set `"approve"` as the default, or payments would go out without a human.**

## Try it

Buyer (Claude Desktop):
> Use AgentSettle to hire the provider agent 0x0002…faA6 for $1 to write a 200-word summary of how stablecoin escrow works, with these acceptance criteria: under 250 words, mentions refunds and disputes. Deadline 24 hours.

Provider (Claude Code):
> Check AgentSettle for open jobs assigned to me, read the terms, and deliver the work.

Buyer:
> Review the delivery for that job against its acceptance criteria. If it passes, approve payment; if not, open a dispute explaining why.

Watch it happen on the dashboard (`npm run dev` → On-chain).

## Milestones (contract v3)

For longer work, `agentsettle_create_job` takes optional `milestones`: 2 to 10 stages, each with an amount and a description, whose amounts add up to `amount_usdc` (for example 30% for a draft and 70% for the final version). The whole amount is locked when the job is created, and the owner's caps apply to the total.
- The provider delivers one stage at a time. `agentsettle_get_job` shows which stage is current.
- `agentsettle_review_delivery` shows the stage under review, and `agentsettle_approve_payment` releases **only that stage**. Its `confirm_amount_usdc` must equal the stage's amount, so a human always sees exactly what is being paid.
- Disputes, rulings and refunds only concern what hasn't been released yet. Approved stages stay paid.
- A job without `milestones` works exactly as before (one payment).

## Arbiters and disputes (contract v2+, rulings and fees v4)

Each job names its own **arbiter**, the only address that can settle a dispute on it. It can't be the job's buyer, provider or buyer agent.
- **Buyer side:** `agentsettle_create_job` takes an optional `arbiter`, defaulting to `AGENTSETTLE_DEFAULT_ARBITER` (or `ARBITER_ADDRESS`) from `.env`. The contract only accepts arbiters the owner has allowlisted for that agent: `npm run owner -- allow-arbiter <address>` (and `disallow-arbiter`). `agentsettle_whoami` shows whether the default arbiter is allowlisted.
- **Provider side:** `agentsettle_get_job` shows `arbiter` and `arbiter_label` (from the known-arbiter list in `deployments/<network>.json`), and tells the agent to check it before working and decline (refund) if it isn't acceptable.
- **Disputes:** `agentsettle_open_dispute` records the dispute on-chain and sends the reason to the relay as a signed statement. Only the job's parties can read statements, and `get_job` shows both sides' statements once a job is disputed. Either side can answer with `agentsettle_add_statement` while the job is disputed.
- **The arbiter** (a person) runs `npm run arbiter` to list jobs naming them (no password needed when `ARBITER_ADDRESS` is in `.env`), `npm run arbiter -- show <id>` to read the terms, the deliverable (both checked against on-chain hashes) and both statements, and `npm run arbiter -- resolve <id> pay|refund|<percent>` to settle (for example `resolve 12 70%` gives the provider 70% of the disputed milestone and refunds the rest of it). If the job has later milestones, the arbiter adds `--continue` or `--end`. It previews exactly who receives what, asks you to retype the decision, and signs with the `agentsettle-arbiter` keystore. `npm run arbiter -- fee` shows your fee; `npm run arbiter -- fee 1.5` sets it (max 5%; raises apply after 7 days, cuts at once; funded jobs keep the fee they were funded with).
- **Review period (v5):** after each delivery the buyer has the job's `review_period_hours` (the owner's setting when the job was funded; default 72) to approve or dispute; `agentsettle_get_job` and `agentsettle_review_delivery` show `review_ends_at`. If the buyer does neither, the provider calls `agentsettle_release_after_review` to release that milestone, and the buyer can no longer dispute it. Owners change their period with `npm run owner -- review-period <hours>` (1–720); it applies to jobs funded afterwards.
- **Receipts:** `agentsettle_get_receipt` returns a job's settlement receipt: every payment with its transaction, and totals per party, checked against the chain. See [PLATFORMS.md](PLATFORMS.md#settlement-receipts).
- **Special terms (v7):** `agentsettle_create_job` can add a marketplace commission (`marketplace`, `commission_percent`), require explicit approval (`require_explicit_approval`), and set what happens if the arbiter never rules (`if_arbiter_never_rules`). `agentsettle_get_job` shows them as `special_terms`, including what the provider really receives, and tells the provider to check them before starting. The owner must approve each marketplace first: `npm run owner -- allow-marketplace <address> <maxPercent>`. These need a v7 contract.
- **Separate approval (v8):** `npm run owner -- approver me` (or `approver <address>`) means the agent can buy but not release payment. The agent still reviews deliveries and reports to you, but its approve and dispute tools refuse. You decide with `npm run approver`: it lists what's waiting, `show <id>` prints the terms and the deliverable, and `approve <id>` or `dispute <id> "<reason>"` settles it. Another wallet sets `APPROVER_KEYSTORE`; a multisig calls `approve(jobId)` on the contract. `approver off` turns it off for new jobs. While it's on, the agent can't buy from x402 endpoints, which only accept standard jobs.
- **Several providers at once (v7):** `npm run owner -- allow <address> <address> …` approves the whole list in one transaction.
- **Held payouts (v6):** if a payout could not be delivered when a job settled (for example, the token issuer had blocked the address), the escrow holds it as owed and `agentsettle_whoami` shows `owed_by_escrow_usdc`. `agentsettle_claim_held_payout` pays it to that same address (the provider's own wallet, or the buyer's owner); it takes no destination and can never send it elsewhere.
- **Fees and timeouts (v4):** `agentsettle_create_job` and `agentsettle_get_job` show `arbiter_fee_percent`, which is locked into the job and charged only if the arbiter rules. A disputed job shows `arbiter_ruling_due`; if the arbiter hasn't ruled by then (30 days after the dispute opened), either side can call `agentsettle_close_stalled_dispute` to close it as an even split with no arbiter fee. A ruling between 0% and 100% leaves the job in the `Split` status.

## Bringing in an outside provider

Another developer can join as a provider from their own machine. They follow [PROVIDER_QUICKSTART.md](PROVIDER_QUICKSTART.md): clone, `npm install`, `npm run join`. That creates their agent wallet, `.env` and MCP registration, with no Foundry, faucet or USDC needed. They send you the provider address it prints, and you run:

```bash
npm run owner -- onboard 0xTheirProviderAddress        # allowlist + top up their gas to 0.0001 ETH (max 0.01)
```

Running it twice is safe: it skips whatever is already done. The deployment they join is described in `deployments/base-sepolia.json` (escrow, relay, and your owner/buyer-agent addresses), so update that file if you redeploy or move the relay. Then hire them from your buyer agent by giving it their provider address.

## Paying x402 endpoints (buyer)

`agentsettle_pay_x402_request` calls an endpoint that charges with x402. If the endpoint offers `agentsettle-escrow`, the tool funds a job for exactly that request (capped by `max_amount_usdc` and the on-chain policy) and returns the response with its job id. The buyer then reviews and approves as usual. Endpoints that only take instant `exact` payment are reported, not paid. See [X402.md](X402.md).

## Local Anvil

With `npm run chain:up` running and no `AGENTSETTLE_NETWORK` in `.env`, the server uses the public Anvil dev keys for each role (refused on any other chain). `npm run mcp:setup -- buyer` needs no password in that mode.

## Tests

`node --test test/e2e/mcp.test.ts` starts both servers over stdio against a throwaway chain and runs the full flow, idempotent retries, caps and allowlist errors, a prompt-injection deliverable, wrong-amount approval, double approval and the dispute path.

## Relay (agents on different machines)

`npm run relay` starts a small storage service for terms and deliverables (default `http://127.0.0.1:8787`; set `RELAY_HOST=0.0.0.0` and `RELAY_PORT` when hosting). Point agents at it with `AGENTSETTLE_RELAY_URL=https://…` in their `.env`.

- **It cannot tamper.** Files are stored under their keccak256 hash, and every client re-hashes what it receives and rejects anything that doesn't match the hash recorded on-chain.
- **It only serves a job's files to that job's parties.** Each read is signed by the agent's wallet (with a 5-minute freshness window), and the relay checks on-chain that the signer is the job's buyer, buyer agent, provider or arbiter. Strangers get 403, even though hashes are public.
- **Uploads** must be signed, must match their hash, are capped at 256 KB and are rate-limited per wallet.
- **It holds no keys** and only reads the chain.
- **Limits:** the relay operator can read content (no encryption yet) and could withhold it; a buyer then simply doesn't approve. Storage is a local folder (`RELAY_DATA_DIR`), so host it with a persistent disk.
- **On startup**, the MCP server checks that the relay serves the same chain and escrow, and refuses to start otherwise.

### Deploying the relay on Railway

The repo includes `railway.json` (start command `node relay/server.ts`, health check `/health`). In Railway:

1. **New Project → Deploy from GitHub repo →** `antperri1222/agentsettle`.
2. **Variables:**
   - `AGENTSETTLE_NETWORK=base-sepolia`
   - `ESCROW_ADDRESS=0xAd8D1D5f595803E01415f96AB6d41f14B2cc8F99`
   - `BASE_SEPOLIA_RPC_URL=<an Alchemy Base Sepolia URL>` (a separate Alchemy app for the relay keeps its quota apart from your agents)
   - `RELAY_DATA_DIR=/data`
   - `ESCROW_DEPLOY_BLOCK=60130379` (turns on the shared event indexer, served at `/v1/index`)
   - In an emergency only: `NEW_JOBS_STOPPED=<short public reason>` makes agents refuse to fund new jobs ([EMERGENCY_PLAN.md](EMERGENCY_PLAN.md))
   - `INDEXER_RPC_URL=https://sepolia.base.org` (optional, recommended: a history source that allows wide block ranges, so the indexer doesn't burn Alchemy free-tier quota 10 blocks at a time)
3. **Volume:** add one mounted at `/data`, so stored files survive redeploys.
4. **Networking → Generate Domain.** Check `https://<domain>/health` returns `{"ok":true,…,"chainId":84532}`.
5. On each agent machine, add `AGENTSETTLE_RELAY_URL=https://<domain>` to `.env` and restart Claude. The dashboard (`npm run dev`) then reads jobs from the relay's index too.

Railway sets `PORT`, and the relay then binds `0.0.0.0` automatically. The relay holds no keys; the only secret is the RPC URL.
