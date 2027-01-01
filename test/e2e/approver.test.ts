// v8 end to end: an agent that can buy but not release payment, rulings on one milestone, and the earlier v7 contract.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getAddress, type Address, type Hex } from 'viem';
import { createRelay } from '../../relay/server.ts';
import { agentEscrowAbi } from '../../sdk/artifacts.ts';
import { AgentSettleClient } from '../../sdk/client.ts';
import { EscrowIndexer } from '../../sdk/indexer.ts';
import { deployLocal, devAccount, devWallet, localPublicClient, startAnvil, type LocalDeployment, type LocalRole } from '../../sdk/local.ts';
import { NETWORKS } from '../../sdk/networks.ts';
import { buildReceipt } from '../../sdk/receipt.ts';
import { RelayClient, RelayError } from '../../sdk/relay.ts';
import { canonicalTerms, hashEvidence, hashTerms, parseUsdcUnits, type TaskTermsV1 } from '../../sdk/terms.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const MARKET = getAddress('0x00000000000000000000000000000000000A11CE');
const U = parseUsdcUnits;
let anvil: ChildProcess;
let relay: Server;
let relayUrl: string;
let d: LocalDeployment;
let tmp: string;
let c: Record<'owner' | 'provider' | 'arbiter' | 'agent', AgentSettleClient>;
let buyerMcp: Client;
let providerMcp: Client;
const pub = () => localPublicClient(d.rpcUrl);
const now = async () => (await pub().getBlock()).timestamp;
const connect = async (role: LocalRole, escrow = d.escrow) => AgentSettleClient.connect({ network: NETWORKS.anvil, publicClient: pub(), escrowAddress: escrow, expectedTokenAddress: d.token, wallet: await devWallet(role, d.rpcUrl), dataSuffix: null });
const rc = (role: LocalRole) => new RelayClient({ url: relayUrl, account: devAccount(role), chainId: 31337, escrow: d.escrow });
const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? '', AGENTSETTLE_NETWORK: 'anvil', AGENTSETTLE_LOCAL_FILE: join(tmp, 'local.json'), AGENTSETTLE_RELAY_URL: relayUrl, AGENTSETTLE_DATA_DIR: join(tmp, 'unused'), ...extra });
const cli = (script: string, args: string[], extra: Record<string, string> = {}) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const p = spawn(process.execPath, [join(REPO, 'scripts', script), ...args], { env: env(extra), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (b) => (out += b)); p.stderr.on('data', (b) => (out += b)); p.stdin.end();
  p.on('close', (code) => resolve({ code, out }));
});
async function mcp(role: 'buyer' | 'provider') {
  const m = new Client({ name: `test-${role}`, version: '1.0.0' });
  await m.connect(new StdioClientTransport({ command: process.execPath, args: [join(REPO, 'mcp/server.ts')], stderr: 'ignore', env: env({ AGENTSETTLE_ROLE: role }) }));
  return m;
}
async function call(m: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await m.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  try { return { isError: Boolean(r.isError), data: JSON.parse(r.content[0].text) }; } catch { return { isError: true, data: { protocolError: r.content[0].text } }; }
}
const history = async (escrow: Address, id: bigint) => {
  const idx = new EscrowIndexer(pub(), NETWORKS.anvil, escrow, BigInt(d.deployBlock));
  await idx.sync();
  const job = idx.jobs().find((j) => j.id === String(id))!;
  return { job, mismatches: await idx.reconcile(), receipt: await buildReceipt({ publicClient: pub(), network: NETWORKS.anvil, escrow, token: d.token }, id, job.events.map((e) => e.txHash)) };
};
let n = 0;
/** A three-milestone job paid by the owner, with its terms on the relay. */
async function staged(): Promise<bigint> {
  const deadline = (await now()) + 86_400n;
  const terms: TaskTermsV1 = {
    version: 'agentsettle.terms.v1', chainId: 31337, escrow: d.escrow, provider: d.roles.providerAgent, amountUnits: String(U('3')), deadline: Number(deadline),
    description: `Three part report ${++n}`, acceptanceCriteria: ['Complete'], milestones: [1, 2, 3].map((i) => ({ amountUnits: String(U('1')), description: `Part ${i}` })),
  };
  await rc('owner').put(canonicalTerms(terms));
  return (await c.owner.createJob({ provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U('3'), deadline, termsHash: hashTerms(terms), idempotencyKey: `staged-job-${n}`, milestones: [U('1'), U('1'), U('1')] })).jobId;
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'agentsettle-approver-'));
  let rpcUrl: string;
  ({ proc: anvil, rpcUrl } = await startAnvil(20_000 + Math.floor(Math.random() * 20_000)));
  d = await deployLocal(rpcUrl);
  writeFileSync(join(tmp, 'local.json'), JSON.stringify(d));
  relay = createRelay({ network: 'anvil', rpcUrl, escrow: d.escrow, dataDir: join(tmp, 'relay'), uploadsPerMinute: 1000 });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
  c = { owner: await connect('owner'), provider: await connect('providerAgent'), arbiter: await connect('arbiter'), agent: await connect('buyerAgent') };
  await c.owner.setPolicy(d.roles.buyerAgent, U('5'), U('50'), (await now()) + 300n * 86_400n);
  await c.owner.setProviderAllowed(d.roles.buyerAgent, d.roles.providerAgent, true);
  await c.owner.setArbiterAllowed(d.roles.buyerAgent, d.roles.arbiter, true);
  await c.owner.approveSpend(U('100'));
  buyerMcp = await mcp('buyer');
  providerMcp = await mcp('provider');
});
after(async () => { await buyerMcp?.close(); await providerMcp?.close(); relay?.close(); relay?.closeAllConnections(); anvil?.kill(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

const jobArgs = (key: string, extra = {}) => ({ provider: d.roles.providerAgent, amount_usdc: '2', description: 'Write a product description', acceptance_criteria: ['Under 100 words'], idempotency_key: key, ...extra });

test('owner turns it on; the agent buys and reviews but cannot pay; the owner reads the work and approves', async () => {
  const on = await cli('owner.ts', ['approver', 'me']);
  assert.equal(on.code, 0, on.out);
  assert.match(on.out, /only 0x\w+ \(you\) can release payment/);
  const who = await call(buyerMcp, 'agentsettle_whoami');
  assert.equal(who.data.payments_approved_by.address, d.roles.owner);

  const made = await call(buyerMcp, 'agentsettle_create_job', jobArgs('approver-job-1'));
  assert.equal(made.isError, false, JSON.stringify(made.data));
  assert.equal(made.data.special_terms.approved_only_by, d.roles.owner);
  assert.match(made.data.review_note, /cannot approve or dispute/);
  const id = Number(made.data.job_id);
  assert.equal((await call(buyerMcp, 'agentsettle_create_job', jobArgs('approver-job-1'))).data.idempotent_retry, true);
  assert.equal((await call(providerMcp, 'agentsettle_get_job', { job_id: id })).data.special_terms.approved_only_by, d.roles.owner, 'the provider can see it before starting');

  assert.equal((await call(providerMcp, 'agentsettle_deliver', { job_id: id, content: 'A fine product.' })).isError, false);
  const review = await call(buyerMcp, 'agentsettle_review_delivery', { job_id: id });
  assert.equal(review.data.deliverable, 'A fine product.');
  for (const [tool, args] of [['agentsettle_approve_payment', { job_id: id, confirm_amount_usdc: '2' }], ['agentsettle_open_dispute', { job_id: id, reason: 'I would like to dispute this' }]] as const) {
    const r = await call(buyerMcp, tool, args);
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.data), /ApproverOnly/);
  }
  await assert.rejects(c.agent.approve(BigInt(id)), { code: 'Forbidden' }, 'the contract refuses too, not just the tool');
  await assert.rejects(c.agent.dispute(BigInt(id)), { code: 'Forbidden' });

  const list = await cli('approver.ts', []);
  assert.match(list.out, new RegExp(`Waiting for you \\(1\\):\\s+#${id} `));
  const show = await cli('approver.ts', ['show', String(id)]);
  assert.match(show.out, /Under 100 words/);
  assert.match(show.out, /A fine product\./);
  assert.match((await cli('approver.ts', ['approve', String(id)])).out, /Not confirmed; nothing was sent/);
  const paid = await cli('approver.ts', ['approve', String(id), '--yes']);
  assert.equal(paid.code, 0, paid.out);
  assert.equal((await c.owner.getJob(BigInt(id))).status, 'Paid');
  const h = await history(d.escrow, BigInt(id));
  assert.equal(h.receipt.parties.approver, d.roles.owner);
  assert.equal(h.receipt.entries.at(-1)!.by, d.roles.owner);
  assert.equal(h.job.options!.approver, d.roles.owner);
});

test('a separate approver (not the owner) can read the files and dispute; nobody else can', async () => {
  const on = await cli('owner.ts', ['approver', d.roles.stranger]);
  assert.equal(on.code, 0, on.out);
  const id = Number((await call(buyerMcp, 'agentsettle_create_job', jobArgs('approver-job-2'))).data.job_id);
  await call(providerMcp, 'agentsettle_deliver', { job_id: id, content: 'Too short.' });
  assert.equal(await rc('stranger').getForJob(BigInt(id), 'deliverable', hashEvidence('Too short.')), 'Too short.');
  assert.match((await cli('approver.ts', ['approve', String(id), '--yes'])).out, /You \(0x\w+\) are not the approver/);
  const as = { APPROVER_LOCAL_ROLE: 'stranger' };
  assert.equal((await cli('approver.ts', ['dispute', String(id), 'short'], as)).code, 1, 'needs a real reason');
  const r = await cli('approver.ts', ['dispute', String(id), 'It does not describe the product at all.'], as);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /reason was sent to the arbiter/);
  assert.equal((await rc('arbiter').getStatements(BigInt(id)))[0].by, d.roles.stranger);
  await c.arbiter.resolve(BigInt(id), false);

  const off = await cli('owner.ts', ['approver', 'off']);
  assert.match(off.out, /can approve its own jobs again/);
  const normal = Number((await call(buyerMcp, 'agentsettle_create_job', jobArgs('approver-job-3'))).data.job_id);
  await call(providerMcp, 'agentsettle_deliver', { job_id: normal, content: 'Good work.' });
  await assert.rejects(rc('stranger').getForJob(BigInt(normal), 'deliverable', hashEvidence('Good work.')), (e: unknown) => e instanceof RelayError && e.status === 403);
  assert.equal((await call(buyerMcp, 'agentsettle_approve_payment', { job_id: normal, confirm_amount_usdc: '2' })).isError, false);
});

test('an agent retry after the owner names an approver still finds the first job', async () => {
  const p = { owner: d.roles.owner, provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U('1'), deadline: (await now()) + 86_400n, termsHash: hashEvidence('retry'), idempotencyKey: 'retry-approver-1' };
  const first = await c.agent.createJob(p);
  await c.owner.setAgentApprover(d.roles.buyerAgent, d.roles.owner);
  assert.deepEqual([(await c.agent.createJob(p)).reused, (await c.agent.createJob(p)).jobId], [true, first.jobId]);
  const second = await c.agent.createJob({ ...p, idempotencyKey: 'retry-approver-2' });
  assert.equal((await c.agent.getJob(second.jobId)).options.approver, d.roles.owner);
  assert.equal((await c.agent.createJob({ ...p, idempotencyKey: 'retry-approver-2' })).reused, true);
  await c.owner.setAgentApprover(d.roles.buyerAgent, null);
});

test('arbiter console: rules on one milestone and lets the job go on; the rest is paid normally', async () => {
  const id = await staged();
  await rc('providerAgent').put('part one');
  await c.provider.deliver(id, hashEvidence('part one'));
  await c.owner.dispute(id);
  assert.match((await cli('arbiter.ts', ['show', String(id)])).out, /Add --continue to let the job go on, or --end/);
  assert.match((await cli('arbiter.ts', ['resolve', String(id), '40%', '--yes'])).out, /Say what happens to them/, 'never guesses');
  const preview = await cli('arbiter.ts', ['resolve', String(id), '40%', '--continue']);
  assert.match(preview.out, /milestone 1 of 3: 40% of the 1 USDC in dispute/);
  assert.match(preview.out, /2 USDC for the later milestones stays in escrow/);
  const done = await cli('arbiter.ts', ['resolve', String(id), '40%', '--continue', '--yes']);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /for this milestone; the job goes on/);
  const open = await history(d.escrow, id);
  assert.deepEqual([open.job.status, open.job.milestonesPaid, open.job.remaining, open.job.payout, open.job.refunded], ['Funded', 1, '2', '0.396', '0.6']);
  assert.equal(open.job.milestones[0].rulingProviderShareBps, 4000);
  assert.equal(open.job.deadline, String((await c.owner.getJob(id)).deadline));
  assert.deepEqual([open.receipt.final, open.receipt.totals.stillInEscrow], [false, '2']);

  for (const part of ['part two', 'part three']) { await c.provider.deliver(id, hashEvidence(part)); await c.owner.approve(id); }
  const end = await history(d.escrow, id);
  assert.deepEqual([end.job.status, end.job.payout, end.job.fee, end.job.refunded, end.job.remaining], ['Paid', '2.376', '0.024', '0.6', '0']);
  assert.deepEqual(end.receipt.entries.map((e) => e.type), ['funded', 'delivered', 'dispute_opened', 'milestone_settled', 'delivered', 'milestone_released', 'delivered', 'released']);
  assert.deepEqual([end.receipt.status, end.receipt.totals.providerNet, end.receipt.totals.buyerRefund, end.receipt.totals.protocolFee], ['Paid', '2.376', '0.6', '0.024']);
  assert.deepEqual(end.mismatches, []);
});

test('arbiter console: pays one milestone in full and ends the job, so the rest goes back', async () => {
  const id = await staged();
  await c.provider.deliver(id, hashEvidence('part one'));
  await c.owner.dispute(id);
  const before = await c.owner.tokenBalance(d.roles.owner);
  const done = await cli('arbiter.ts', ['resolve', String(id), 'pay', '--end', '--yes']);
  assert.equal(done.code, 0, done.out);
  assert.equal(await c.owner.tokenBalance(d.roles.owner) - before, U('2'));
  const h = await history(d.escrow, id);
  assert.deepEqual([h.job.status, h.receipt.status, h.receipt.totals.buyerRefund], ['Split', 'Split', '2']);
  assert.deepEqual(h.mismatches, []);
});

test('compatibility: options, rulings and receipts still work on the earlier v7 contract', async () => {
  const { bytecode } = JSON.parse(readFileSync(new URL('../fixtures/escrow-v7.json', import.meta.url), 'utf8')) as { bytecode: Hex };
  const hash = await (await devWallet('deployer', d.rpcUrl)).deployContract({ abi: agentEscrowAbi, bytecode, args: [d.token, d.roles.treasury, 100] });
  const v7 = (await pub().waitForTransactionReceipt({ hash })).contractAddress!;
  const [o, p, a] = [await connect('owner', v7), await connect('providerAgent', v7), await connect('arbiter', v7)];
  assert.equal(o.contractVersion, 7);
  await o.approveSpend(U('10'));
  const base = { provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U('3'), deadline: (await now()) + 86_400n, termsHash: hashEvidence('v7'), milestones: [U('1'), U('2')] };
  await assert.rejects(o.createJob({ ...base, idempotencyKey: 'v7-compat-0', options: { requireApproval: true, approver: d.roles.owner } }), { code: 'OptionsNotSupported' });
  assert.throws(() => o.setAgentApprover(d.roles.buyerAgent, d.roles.owner), { code: 'OptionsNotSupported' });
  const { jobId } = await o.createJob({ ...base, idempotencyKey: 'v7-compat-1', options: { marketplace: MARKET, commissionBps: 1000 } });
  assert.deepEqual([(await o.getJob(jobId)).options.commissionBps, (await o.getJob(jobId)).options.approver], [1000, null]);
  await p.deliver(jobId, hashEvidence('v7 work'));
  await o.dispute(jobId);
  assert.throws(() => a.resolve(jobId, 5000, false), { code: 'OptionsNotSupported' });
  const q = await a.quoteDispute(await a.getJob(jobId), 5000);
  const before = await o.tokenBalance(d.roles.providerAgent);
  await a.resolve(jobId, 5000);
  assert.equal(await o.tokenBalance(d.roles.providerAgent) - before, q.providerPayout, 'a v7 ruling divides everything still held, and the preview says so');
  const h = await history(v7, jobId);
  assert.deepEqual([h.receipt.status, h.receipt.totals.providerNet, h.receipt.totals.marketplaceCommission, h.receipt.totals.buyerRefund], ['Split', '1.335', '0.15', '1.5']);
  assert.equal('approver' in h.receipt.parties, false, 'receipts of earlier jobs keep exactly the same fields, so their hash never changes');
  assert.equal('milestone' in h.receipt.entries.at(-1)!, false);
});
