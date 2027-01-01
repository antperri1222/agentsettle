// v7 job options end to end: marketplace commission, explicit approval, timeout outcome, batch provider approval.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getAddress, type Address, type Hex } from 'viem';
import { agentEscrowAbi } from '../../sdk/artifacts.ts';
import { AgentSettleClient, DEFAULT_JOB_OPTIONS, type JobOptions } from '../../sdk/client.ts';
import { createRelay } from '../../relay/server.ts';
import { EscrowIndexer } from '../../sdk/indexer.ts';
import { buildReceipt } from '../../sdk/receipt.ts';
import { deployLocal, devAccount, devWallet, localPublicClient, startAnvil, type LocalDeployment, type LocalRole } from '../../sdk/local.ts';
import { NETWORKS } from '../../sdk/networks.ts';
import { hashEvidence, hashTerms, parseUsdcUnits } from '../../sdk/terms.ts';
import { agentSettleX402 } from '../../sdk/x402-server.ts';
import { HEADER_REQUIRED, HEADER_SIGNATURE, decodeHeader, encodeHeader, escrowAuthMessage, type PaymentRequired } from '../../sdk/x402.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const MARKET = getAddress('0x00000000000000000000000000000000000A11CE');
const U = parseUsdcUnits;
let anvil: ChildProcess;
let d: LocalDeployment;
let tmp: string;
let owner: AgentSettleClient;
let agent: AgentSettleClient;
let provider: AgentSettleClient;
let arbiter: AgentSettleClient;
let buyerMcp: Client;
let providerMcp: Client;
const pub = () => localPublicClient(d.rpcUrl);
const now = async () => (await pub().getBlock()).timestamp;

const connectTo = async (role: LocalRole, escrow: Address) => AgentSettleClient.connect({ network: NETWORKS.anvil, publicClient: pub(), escrowAddress: escrow, expectedTokenAddress: d.token, wallet: await devWallet(role, d.rpcUrl), dataSuffix: null });
async function mcp(role: 'buyer' | 'provider', extraEnv: Record<string, string> = {}) {
  const c = new Client({ name: `test-${role}`, version: '1.0.0' });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [join(REPO, 'mcp/server.ts')], stderr: 'ignore',
    env: { ...(process.env as Record<string, string>), AGENTSETTLE_ROLE: role, AGENTSETTLE_NETWORK: 'anvil', AGENTSETTLE_LOCAL_FILE: join(tmp, 'local.json'), AGENTSETTLE_DATA_DIR: join(tmp, 'shared'), ...extraEnv },
  }));
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  try { return { isError: Boolean(r.isError), data: JSON.parse(r.content[0].text) }; } catch { return { isError: true, data: { protocolError: r.content[0].text } }; }
}
const ownerCli = (...args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const p = spawn(process.execPath, [join(REPO, 'scripts/owner.ts'), ...args], { env: { PATH: process.env.PATH ?? '', AGENTSETTLE_NETWORK: 'anvil', AGENTSETTLE_LOCAL_FILE: join(tmp, 'local.json') } });
  let o = ''; p.stdout.on('data', (b) => (o += b)); p.stderr.on('data', (b) => (o += b));
  p.on('close', (code) => resolve({ code, out: o }));
});
const jump = async (secs: bigint) => { await pub().request({ method: 'evm_increaseTime' as any, params: [Number(secs)] as any }); await pub().request({ method: 'evm_mine' as any, params: [] as any }); };
let n = 0;
const fund = async (amount: string, options: Partial<JobOptions>, milestones?: bigint[]) => (await owner.createJob({
  provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U(amount), deadline: (await now()) + 86_400n,
  termsHash: hashEvidence(`terms ${++n}`), idempotencyKey: `options-test-${n}`, options, milestones,
})).jobId;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'agentsettle-options-'));
  let rpcUrl: string;
  ({ proc: anvil, rpcUrl } = await startAnvil(20_000 + Math.floor(Math.random() * 20_000)));
  d = await deployLocal(rpcUrl);
  writeFileSync(join(tmp, 'local.json'), JSON.stringify(d));
  owner = await connectTo('owner', d.escrow);
  agent = await connectTo('buyerAgent', d.escrow);
  provider = await connectTo('providerAgent', d.escrow);
  arbiter = await connectTo('arbiter', d.escrow);
  await owner.setPolicy(d.roles.buyerAgent, U('5'), U('50'), (await now()) + 300n * 86_400n);
  await owner.setArbiterAllowed(d.roles.buyerAgent, d.roles.arbiter, true);
  await owner.approveSpend(U('100'));
  buyerMcp = await mcp('buyer');
  providerMcp = await mcp('provider');
});
after(async () => { await buyerMcp?.close(); await providerMcp?.close(); anvil?.kill(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test('owner CLI: several providers in one transaction, and a commission limit per marketplace', async () => {
  const extra = ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'] as Address[];
  const nonce = await pub().getTransactionCount({ address: d.roles.owner });
  const r = await ownerCli('allow', d.roles.providerAgent, ...extra);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /allowed 3 providers/);
  assert.equal(await pub().getTransactionCount({ address: d.roles.owner }), nonce + 1, 'one transaction for all three');
  for (const p of [d.roles.providerAgent, ...extra]) assert.equal(await owner.isProviderAllowed(d.roles.owner, d.roles.buyerAgent, p), true);
  assert.equal((await ownerCli('disallow', ...extra)).code, 0);
  assert.equal(await owner.isProviderAllowed(d.roles.owner, d.roles.buyerAgent, extra[0]), false);
  assert.equal((await ownerCli('allow-marketplace', MARKET, '31')).code, 1, 'above the contract maximum');
  const m = await ownerCli('allow-marketplace', MARKET, '12.5');
  assert.equal(m.code, 0, m.out);
  assert.equal(await owner.marketplaceMaxBps(d.roles.owner, d.roles.buyerAgent, MARKET), 1250);
});

test('MCP: a marketplace job shows the provider its real payout, and the commission is paid on approval', async () => {
  const base = { provider: d.roles.providerAgent, amount_usdc: '2', description: 'Write a product description', acceptance_criteria: ['Under 100 words'] };
  const tooMuch = await call(buyerMcp, 'agentsettle_create_job', { ...base, marketplace: MARKET, commission_percent: 13 });
  assert.equal(tooMuch.data.error, 'MarketplaceNotAllowed', 'above the owner\'s limit');
  const half = await call(buyerMcp, 'agentsettle_create_job', { ...base, commission_percent: 10 });
  assert.equal(half.data.error, 'InvalidOptions');

  const created = await call(buyerMcp, 'agentsettle_create_job', { ...base, marketplace: MARKET, commission_percent: 10 });
  assert.equal(created.isError, false, JSON.stringify(created.data));
  assert.equal(created.data.special_terms.commission_percent, 10);
  const id = Number(created.data.job_id);
  const seen = await call(providerMcp, 'agentsettle_get_job', { job_id: id });
  assert.equal(seen.data.special_terms.marketplace, MARKET);
  assert.equal(seen.data.special_terms.provider_receives_if_paid_in_full_usdc, '1.78', '2 minus 1% fee minus 10% commission');
  assert.ok(seen.data.next_actions.some((a: string) => /special_terms/.test(a)), 'told to check them before working');

  await call(providerMcp, 'agentsettle_deliver', { job_id: id, content: 'A very good product.' });
  const paid = await call(buyerMcp, 'agentsettle_approve_payment', { job_id: id, confirm_amount_usdc: '2' });
  assert.equal(paid.data.provider_received_usdc, '1.78');
  assert.equal(paid.data.marketplace_commission_usdc, '0.2');
  assert.equal(await owner.tokenBalance(MARKET), U('0.2'));
  const receipt = await call(providerMcp, 'agentsettle_get_receipt', { job_id: id });
  assert.equal(receipt.isError, false, JSON.stringify(receipt.data));
  assert.deepEqual([receipt.data.totals.providerNet, receipt.data.totals.marketplaceCommission, receipt.data.totals.protocolFee], ['1.78', '0.2', '0.02']);
});

test('MCP: a standard job shows no special terms', async () => {
  const c = await call(buyerMcp, 'agentsettle_create_job', { provider: d.roles.providerAgent, amount_usdc: '1', description: 'A completely standard job', acceptance_criteria: ['Done'] });
  assert.equal(c.isError, false, JSON.stringify(c.data));
  assert.equal(c.data.special_terms, undefined);
  assert.match(c.data.review_period_note, /provider can release the payment/);
  assert.deepEqual((await owner.getJob(BigInt(c.data.job_id))).options, { ...DEFAULT_JOB_OPTIONS });
});

test('MCP: a provider that delivered nothing cannot dispute to block the refund', async () => {
  const c = await call(buyerMcp, 'agentsettle_create_job', { provider: d.roles.providerAgent, amount_usdc: '1', description: 'Never delivered', acceptance_criteria: ['Done'], deadline_hours: 1 });
  const id = Number(c.data.job_id);
  const seen = await call(providerMcp, 'agentsettle_get_job', { job_id: id });
  assert.ok(!seen.data.next_actions.some((a: string) => a.startsWith('agentsettle_open_dispute')), 'not offered');
  await jump(7200n);
  const tried = await call(providerMcp, 'agentsettle_open_dispute', { job_id: id, reason: 'Trying to block the refund' });
  assert.equal(tried.data.error, 'NothingDelivered');
  await assert.rejects(provider.dispute(BigInt(id)), { code: 'NothingDelivered' }, 'the contract refuses it too');
  const back = await call(buyerMcp, 'agentsettle_reclaim_expired', { job_id: id });
  assert.equal(back.data.status, 'Refunded', JSON.stringify(back.data));
});

test('MCP: with explicit approval, a silent buyer is never charged automatically; the timeout outcome is the one agreed', async () => {
  const c = await call(buyerMcp, 'agentsettle_create_job', {
    provider: d.roles.providerAgent, amount_usdc: '1', description: 'Needs a real decision', acceptance_criteria: ['Reviewed by a person'],
    require_explicit_approval: true, if_arbiter_never_rules: { after_days: 10, provider_percent: 0 },
  });
  assert.equal(c.isError, false, JSON.stringify(c.data));
  assert.match(c.data.special_terms.if_arbiter_never_rules, /after 10 days.*full refund to the buyer/);
  const id = Number(c.data.job_id);
  await call(providerMcp, 'agentsettle_deliver', { job_id: id, content: 'Work' });
  await jump(40n * 86_400n);
  const auto = await call(providerMcp, 'agentsettle_release_after_review', { job_id: id });
  assert.equal(auto.data.error, 'ApprovalRequired');
  assert.match(auto.data.hint, /open a dispute/);
  const view = await call(providerMcp, 'agentsettle_get_job', { job_id: id });
  assert.equal(view.data.review_ends_at, undefined);
  assert.match(view.data.next_actions[0], /never pays automatically/);

  await call(providerMcp, 'agentsettle_open_dispute', { job_id: id, reason: 'The buyer has not responded for 40 days' });
  const early = await call(providerMcp, 'agentsettle_close_stalled_dispute', { job_id: id });
  assert.equal(early.data.error, 'ArbiterTimeoutNotReached');
  await jump(10n * 86_400n);
  const before = await owner.tokenBalance(d.roles.owner);
  const closed = await call(buyerMcp, 'agentsettle_close_stalled_dispute', { job_id: id });
  assert.equal(closed.data.status, 'Refunded', JSON.stringify(closed.data));
  assert.equal(closed.data.buyer_refunded_usdc, '1');
  assert.equal(await owner.tokenBalance(d.roles.owner) - before, U('1'));
});

test('SDK and dashboard indexer: commission on milestones and rulings adds up to the last unit', async () => {
  const opts = { marketplace: MARKET, commissionBps: 1500, timeoutProviderShareBps: 10_000 };
  const id = await fund('3', opts, [U('1'), U('2')]);
  await provider.deliver(id, hashEvidence('stage 1'));
  await owner.approve(id);
  const idx = new EscrowIndexer(pub(), NETWORKS.anvil, d.escrow, BigInt(d.deployBlock));
  await idx.poll();
  let j = idx.jobs().find((x) => x.id === String(id))!;
  assert.deepEqual([j.payout, j.fee, j.commission, j.remaining], ['0.84', '0.01', '0.15', '2']);
  assert.deepEqual(j.options, { marketplace: MARKET, commissionBps: 1500, requireApproval: false, arbiterTimeoutDays: 30, timeoutProviderShareBps: 10_000, approver: null });

  await owner.dispute(id);
  const quote = await arbiter.quoteDispute(await arbiter.getJob(id), 5000);
  const before = await owner.tokenBalance(d.roles.providerAgent);
  await arbiter.resolve(id, 5000);
  assert.equal(await owner.tokenBalance(d.roles.providerAgent) - before, quote.providerPayout, 'the preview matches what was paid');
  await idx.poll();
  j = idx.jobs().find((x) => x.id === String(id))!;
  assert.deepEqual([j.status, j.payout, j.fee, j.commission, j.refunded, j.remaining], ['Split', '1.68', '0.02', '0.3', '1', '0']);
  assert.deepEqual(await idx.reconcile(), []);
});

test('SDK: the same idempotency key with different options is refused, never funded twice', async () => {
  const p = { provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U('1'), deadline: (await now()) + 86_400n, termsHash: hashEvidence('same'), idempotencyKey: 'options-same-key' };
  const a = await owner.createJob({ ...p, options: { requireApproval: true } });
  assert.equal((await owner.createJob({ ...p, options: { requireApproval: true } })).reused, true);
  await assert.rejects(owner.createJob(p), { code: 'IdempotencyConflict' });
  assert.equal((await owner.getJob(a.jobId)).options.requireApproval, true);
});

test('x402: a provider endpoint refuses jobs whose options would underpay it, and spends nothing', async () => {
  const mw = agentSettleX402({ client: provider, arbiters: [d.roles.arbiter], routes: { 'GET /data': { price: '1', description: 'Data', acceptanceCriteria: ['JSON'] } } });
  let served = 0;
  const api: Server = createServer((req, res) => void mw(req, res, () => { served++; res.end('{"ok":true}'); }));
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(api.address() as { port: number }).port}/data`;
    const attempt = async (options: Partial<JobOptions>) => {
      const pr = decodeHeader<PaymentRequired>((await fetch(url)).headers.get(HEADER_REQUIRED))!;
      const accepted = pr.accepts[0];
      const terms = (accepted.extra as any).terms;
      const { jobId } = await owner.createJob({ provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U('1'), deadline: BigInt(terms.deadline), termsHash: hashTerms(terms), idempotencyKey: `x402-options-${++n}`, options });
      const issuedAt = Number(await now());
      const signature = await devAccount('owner').signMessage({ message: escrowAuthMessage(31337, d.escrow, jobId, terms.x402.requestHash, issuedAt) });
      const res = await fetch(url, { headers: { [HEADER_SIGNATURE]: encodeHeader({ x402Version: 2, accepted, payload: { jobId: String(jobId), signer: d.roles.owner, issuedAt, signature } } as any) } });
      const why = res.status === 402 ? decodeHeader<PaymentRequired>(res.headers.get(HEADER_REQUIRED))!.error! : '';
      return { status: res.status, why, jobId };
    };
    // The chain's clock was moved forward above, so bring the endpoint's clock along.
    const realNow = Date.now; const shift = Number(await now()) * 1000 - realNow();
    Date.now = () => realNow() + shift;
    try {
      for (const bad of [{ marketplace: MARKET, commissionBps: 3000 }, { requireApproval: true }, { timeoutProviderShareBps: 0 }, { arbiterTimeout: 90n * 86_400n }]) {
        const r = await attempt(bad);
        assert.equal(r.status, 402, JSON.stringify(bad, (_k, v) => String(v)));
        assert.match(r.why, /custom options/);
        assert.equal((await owner.getJob(r.jobId)).status, 'Funded');
      }
      assert.equal(served, 0, 'no work was done for a rejected job');
      const good = await attempt({});
      assert.equal(good.status, 200, good.why);
      assert.equal(served, 1);
    } finally { Date.now = realNow; }
  } finally { api.close(); }
});

test('compatibility: the current client still runs a full job on the v5 contract, and refuses options there', async () => {
  const { bytecode } = JSON.parse(readFileSync(new URL('../fixtures/escrow-v5.json', import.meta.url), 'utf8')) as { bytecode: Hex };
  const hash = await (await devWallet('deployer', d.rpcUrl)).deployContract({ abi: agentEscrowAbi, bytecode, args: [d.token, d.roles.treasury, 50] });
  const v5 = (await pub().waitForTransactionReceipt({ hash })).contractAddress!;
  const o = await connectTo('owner', v5);
  const p = await connectTo('providerAgent', v5);
  assert.equal(o.contractVersion, 5);
  await o.approveSpend(U('2'));
  const args = { provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U('1'), deadline: (await now()) + 86_400n, termsHash: hashEvidence('v5'), idempotencyKey: 'v5-compat-1' };
  await assert.rejects(o.createJob({ ...args, options: { requireApproval: true } }), { code: 'OptionsNotSupported' });
  const { jobId } = await o.createJob(args);
  await p.deliver(jobId, hashEvidence('work'));
  const j = await o.getJob(jobId);
  assert.ok(j.reviewEndsAt);
  assert.deepEqual(j.options, { ...DEFAULT_JOB_OPTIONS });
  assert.deepEqual(await o.quoteRelease(j, j.amount), { providerPayout: U('0.995'), protocolFee: U('0.005'), commission: 0n });
  await o.approve(jobId);
  assert.equal((await o.getJob(jobId)).status, 'Paid');
  const idx = new EscrowIndexer(pub(), NETWORKS.anvil, v5, BigInt(d.deployBlock));
  await idx.sync();
  const receipt = await buildReceipt({ publicClient: pub(), network: NETWORKS.anvil, escrow: v5, token: d.token }, jobId, idx.jobs()[0].events.map((e) => e.txHash));
  assert.deepEqual([receipt.totals.providerNet, receipt.totals.protocolFee, receipt.commissionPercent], ['0.995', '0.005', '0'], 'receipts work for v5 jobs too');
});

test('emergency: the stop switch blocks new jobs in the tools while open jobs can still finish; owner stop cuts the budget', async () => {
  const start = async (port: number, newJobsStopped?: string) => {
    const s = createRelay({ network: 'anvil', rpcUrl: d.rpcUrl, escrow: d.escrow, dataDir: join(tmp, 'relay'), uploadsPerMinute: 1000, newJobsStopped, index: { deployBlock: BigInt(d.deployBlock), pollMs: 100 } });
    await new Promise<void>((ok) => s.listen(port, '127.0.0.1', ok));
    return { s, port: (s.address() as { port: number }).port };
  };
  const stop = (s: Server) => new Promise<void>((ok) => { s.close(() => ok()); s.closeAllConnections(); });
  await owner.approveSpend(U('20'));
  let r = await start(0);
  const b = await mcp('buyer', { AGENTSETTLE_RELAY_URL: `http://127.0.0.1:${r.port}` });
  try {
    const job = (key: string) => ({ provider: d.roles.providerAgent, amount_usdc: '1', description: 'Open during an incident', acceptance_criteria: ['Done'], idempotency_key: key });
    const c = await call(b, 'agentsettle_create_job', job('incident-0001'));
    assert.equal(c.isError, false, JSON.stringify(c.data));
    const id = Number(c.data.job_id);
    await stop(r.s);
    r = await start(r.port, 'A security problem is being fixed.');
    const before = await owner.tokenBalance(d.roles.owner);
    const refused = await call(b, 'agentsettle_create_job', job('incident-0002'));
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.data), /New jobs are stopped: A security problem is being fixed.*Nothing was paid/);
    assert.equal(await owner.tokenBalance(d.roles.owner), before);
    assert.equal((await call(b, 'agentsettle_create_job', job('incident-0001'))).data.idempotent_retry, true, 'a retry still finds the existing job');

    await provider.deliver(BigInt(id), hashEvidence('during the incident'));
    assert.equal((await call(b, 'agentsettle_approve_payment', { job_id: id, confirm_amount_usdc: '1' })).isError, false, 'open jobs still settle');
    let receipt: any;
    for (let i = 0; i < 50; i++) { receipt = await call(b, 'agentsettle_get_receipt', { job_id: id }); if (!receipt.isError) break; await new Promise((ok) => setTimeout(ok, 100)); }
    assert.equal(receipt.isError, false, JSON.stringify(receipt.data));
    assert.deepEqual([receipt.data.final, receipt.data.totals.providerNet], [true, '0.99']);
  } finally { await b.close(); await stop(r.s); }

  const out = await ownerCli('stop');
  assert.equal(out.code, 0, out.out);
  assert.equal(await owner.allowance(d.roles.owner), 0n);
  const after = await call(buyerMcp, 'agentsettle_create_job', { provider: d.roles.providerAgent, amount_usdc: '1', description: 'After the owner stopped', acceptance_criteria: ['Done'] });
  assert.equal(after.isError, true);
});
