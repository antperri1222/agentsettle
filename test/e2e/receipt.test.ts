// Settlement receipts: rebuilt from the chain, matched to real USDC transfers, and useless to forge.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, parseAbi, zeroHash, type Address, type Hex } from 'viem';
import { agentEscrowAbi, agentEscrowBytecode, mockUsdcAbi } from '../../sdk/artifacts.ts';
import { AgentSettleClient, type JobOptions } from '../../sdk/client.ts';
import { EscrowIndexer } from '../../sdk/indexer.ts';
import { deployLocal, devWallet, localPublicClient, startAnvil, type LocalDeployment, type LocalRole } from '../../sdk/local.ts';
import { NETWORKS } from '../../sdk/networks.ts';
import { buildReceipt, hashReceipt, receiptCsv, txHashesFromRelay, verifyReceipt, type SettlementReceipt } from '../../sdk/receipt.ts';
import { hashEvidence, parseUsdcUnits } from '../../sdk/terms.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const MARKET = getAddress('0x00000000000000000000000000000000000A11CE');
const U = parseUsdcUnits;
let anvil: ChildProcess;
let d: LocalDeployment;
let tmp: string;
let c: Record<'owner' | 'provider' | 'arbiter', AgentSettleClient>;
const pub = () => localPublicClient(d.rpcUrl);
const now = async () => (await pub().getBlock()).timestamp;
const connect = async (role: LocalRole, escrow: Address, token: Address) => AgentSettleClient.connect({ network: NETWORKS.anvil, publicClient: pub(), escrowAddress: escrow, expectedTokenAddress: token, wallet: await devWallet(role, d.rpcUrl), dataSuffix: null });
const clients = async (escrow: Address, token: Address) => ({ owner: await connect('owner', escrow, token), provider: await connect('providerAgent', escrow, token), arbiter: await connect('arbiter', escrow, token) });
const jump = async (secs: number) => { await pub().request({ method: 'evm_increaseTime' as any, params: [secs] as any }); await pub().request({ method: 'evm_mine' as any, params: [] as any }); };
const src = (escrow = d.escrow, token = d.token) => ({ publicClient: pub(), network: NETWORKS.anvil, escrow, token });
const hashesOf = async (id: bigint, escrow = d.escrow): Promise<Hex[]> => {
  const idx = new EscrowIndexer(pub(), NETWORKS.anvil, escrow, BigInt(d.deployBlock));
  await idx.sync();
  return idx.jobs().find((j) => j.id === String(id))!.events.map((e) => e.txHash);
};
const receiptOf = async (id: bigint) => buildReceipt(src(), id, await hashesOf(id));
let n = 0;
const fund = async (amount: string, options?: Partial<JobOptions>, milestones?: string[], by = c) => (await by.owner.createJob({
  provider: d.roles.providerAgent, arbiter: d.roles.arbiter, amount: U(amount), deadline: (await now()) + 86_400n,
  termsHash: hashEvidence(`receipt terms ${++n}`), idempotencyKey: `receipt-${n}`, options, milestones: milestones?.map(U),
})).jobId;
const cli = (args: string[], cwd = tmp) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const p = spawn(process.execPath, [join(REPO, 'scripts/receipt.ts'), ...args], { cwd, env: { PATH: process.env.PATH ?? '', AGENTSETTLE_NETWORK: 'anvil', AGENTSETTLE_LOCAL_FILE: join(tmp, 'local.json') } });
  let out = '', err = ''; p.stdout.on('data', (b) => (out += b)); p.stderr.on('data', (b) => (err += b));
  p.on('close', (code) => resolve({ code, out, err }));
});
const usdc = (r: SettlementReceipt) => { const t = r.totals; return [t.providerNet, t.marketplaceCommission, t.protocolFee, t.arbiterFee, t.buyerRefund, t.stillInEscrow, t.deferred]; };

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'agentsettle-receipt-'));
  let rpcUrl: string;
  ({ proc: anvil, rpcUrl } = await startAnvil(20_000 + Math.floor(Math.random() * 20_000)));
  d = await deployLocal(rpcUrl, { mintToOwner: U('5000') });
  writeFileSync(join(tmp, 'local.json'), JSON.stringify(d));
  c = await clients(d.escrow, d.token);
  await c.owner.approveSpend(U('2000'));
});
after(() => { anvil?.kill(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test('a simple job: open receipt first, final and stable once paid', async () => {
  const id = await fund('2');
  const open = await receiptOf(id);
  assert.equal(open.final, false);
  assert.equal(open.totals.stillInEscrow, '2');
  await c.provider.deliver(id, hashEvidence('work'));
  await c.owner.approve(id);
  const r = await receiptOf(id);
  assert.deepEqual(r.entries.map((e) => e.type), ['funded', 'delivered', 'released']);
  assert.deepEqual([r.status, r.final, ...usdc(r)], ['Paid', true, '1.98', '0', '0.02', '0', '0', '0', '0']);
  assert.equal(r.receiptHash, hashReceipt(r));
  await jump(1000);
  await fund('1'); // unrelated activity
  assert.deepEqual(await receiptOf(id), r, 'rebuilding gives the same receipt');
  const hashes = await hashesOf(id);
  assert.deepEqual(await buildReceipt(src(), id, [...hashes].reverse().concat(hashes)), r, 'order and duplicates do not matter');
});

test('the worked example a partner asked for: milestone 1 approved, 2 split 60/40, 3 canceled', async () => {
  await c.arbiter.setArbiterFee(200);
  await jump(7 * 86_400 + 1); // a raise takes a week to apply
  const id = await fund('300', { marketplace: MARKET, commissionBps: 1000, requireApproval: true }, ['100', '100', '100']);
  await c.provider.deliver(id, hashEvidence('m1'));
  await c.owner.approve(id);
  await c.provider.deliver(id, hashEvidence('m2'));
  await c.owner.dispute(id);
  await c.arbiter.resolve(id, 6000);
  const r = await receiptOf(id);
  assert.deepEqual([r.status, ...usdc(r)], ['Split', '141.332', '15.88', '1.588', '2', '139.2', '0', '0']);
  assert.deepEqual(r.entries.map((e) => e.type), ['funded', 'delivered', 'milestone_released', 'delivered', 'dispute_opened', 'dispute_settled']);
  assert.deepEqual(r.entries[5].ruling, { providerSharePercent: '60', timedOut: false });
  assert.equal(r.entries[5].milestone, 2);
  assert.equal(r.commissionPercent, '10');
  assert.equal(r.parties.marketplace, MARKET);
  const csv = receiptCsv(r).trim().split('\n');
  assert.equal(csv.length, 1 + 1 + 3 + 5, 'header, funding, first milestone, ruling');
  const out = csv.slice(2).reduce((s, row) => s + U(row.split(',')[7]), 0n);
  assert.equal(out, U('300'), 'the spreadsheet rows add up to the job');
});

test('release on silence, refund and an unanswered dispute are each recorded as what they were', async () => {
  const silent = await fund('1');
  await c.provider.deliver(silent, hashEvidence('x'));
  await jump(3 * 86_400 + 1);
  await c.provider.releaseAfterReview(silent);
  const s = await receiptOf(silent);
  assert.equal(s.entries.at(-1)!.afterReviewPeriod, true);

  const refunded = await fund('1');
  await c.provider.providerRefund(refunded);
  assert.deepEqual([(await receiptOf(refunded)).status, (await receiptOf(refunded)).totals.buyerRefund], ['Refunded', '1']);

  const stalled = await fund('10');
  await c.provider.deliver(stalled, hashEvidence('y'));
  await c.owner.dispute(stalled);
  await jump(30 * 86_400 + 1);
  await c.provider.resolveTimedOut(stalled);
  const t = await receiptOf(stalled);
  assert.equal(t.entries.at(-1)!.ruling!.timedOut, true);
  assert.deepEqual([t.totals.providerNet, t.totals.buyerRefund, t.totals.arbiterFee], ['4.95', '5', '0']);
});

test('a payout the issuer blocks is shown as held, not as paid', async () => {
  const { bytecode } = JSON.parse(readFileSync(new URL('../fixtures/blocklist-usdc.json', import.meta.url), 'utf8')) as { bytecode: Hex };
  const w = await devWallet('deployer', d.rpcUrl);
  const mined = async (hash: Hex) => pub().waitForTransactionReceipt({ hash });
  const token = (await mined(await w.deployContract({ abi: mockUsdcAbi, bytecode }))).contractAddress!;
  const escrow = (await mined(await w.deployContract({ abi: agentEscrowAbi, bytecode: agentEscrowBytecode, args: [token, d.roles.treasury, 100] }))).contractAddress!;
  await mined(await w.writeContract({ address: token, abi: mockUsdcAbi, functionName: 'mint', args: [d.roles.owner, U('10')] }));
  const b = await clients(escrow, token);
  await b.owner.approveSpend(U('10'));
  const id = await fund('10', undefined, undefined, b);
  await b.provider.deliver(id, hashEvidence('z'));
  await mined(await w.writeContract({ address: token, abi: parseAbi(['function setBlocked(address,bool)']), functionName: 'setBlocked', args: [d.roles.providerAgent, true] }));
  await b.owner.approve(id);
  const r = await buildReceipt(src(escrow, token), id, await hashesOf(id, escrow));
  assert.deepEqual(r.entries.at(-1)!.payments!.map((p) => [p.role, p.amount, p.deferred]), [['provider', '9.9', true], ['treasury', '0.1', false]]);
  assert.equal(r.totals.deferred, '9.9');
});

test('missing, unrelated or made-up transactions are refused, never guessed around', async () => {
  const id = await fund('3', undefined, ['1', '2']);
  await c.provider.deliver(id, hashEvidence('a'));
  await c.owner.approve(id);
  await c.provider.deliver(id, hashEvidence('b'));
  await c.owner.approve(id);
  const all = [...new Set(await hashesOf(id))];
  assert.equal(all.length, 5);
  for (let i = 0; i < all.length; i++) await assert.rejects(buildReceipt(src(), id, all.filter((_, k) => k !== i)), /incomplete|missing|Unexpected/i, `without transaction ${i + 1}`);
  await assert.rejects(buildReceipt(src(), id, []), /No transactions/);
  await assert.rejects(buildReceipt(src(), id, [...all, zeroHash]), /was not found/);
  const other = await hashesOf(await fund('1'));
  await assert.rejects(buildReceipt(src(), id, [...all, ...other]), /nothing to do with job/);
});

test('verify: a genuine receipt passes, any edit fails, even with a recomputed hash', async () => {
  const id = await fund('2');
  await c.provider.deliver(id, hashEvidence('v'));
  await c.owner.approve(id);
  const r = await receiptOf(id);
  assert.deepEqual(await verifyReceipt(src(), JSON.parse(JSON.stringify(r))), r);
  const forge = (edit: (x: any) => void) => { const x = JSON.parse(JSON.stringify(r)); edit(x); x.receiptHash = hashReceipt(x); return x as SettlementReceipt; };
  for (const edit of [
    (x: any) => { x.totals.providerNet = '19.8'; },
    (x: any) => { x.entries[2].payments[0].to = MARKET; },
    (x: any) => { x.entries[0].at = '2020-01-01T00:00:00.000Z'; },
    (x: any) => { x.parties.provider = MARKET; },
    (x: any) => { x.parties.approver = MARKET; },
    (x: any) => { x.note = 'also paid in cash'; },
  ]) await assert.rejects(verifyReceipt(src(), forge(edit)), /does not match the chain/);
  await assert.rejects(verifyReceipt(src(), { ...r, receiptHash: zeroHash }), /receiptHash/);
  await assert.rejects(verifyReceipt(src(), forge((x) => { x.entries.pop(); })), /incomplete/);
  await assert.rejects(verifyReceipt(src(), forge((x) => { x.jobId = '-1'; })), /Malformed/);
  await assert.rejects(verifyReceipt(src(), forge((x) => { x.chainId = 8453; })), /for chain 8453/);
});

test('verify: a receipt from a look-alike contract is refused, also when it claims to be from the real one', async () => {
  const w = await devWallet('stranger', d.rpcUrl);
  const hash = await w.deployContract({ abi: agentEscrowAbi, bytecode: agentEscrowBytecode, args: [d.token, d.roles.stranger, 100] });
  const fake = (await pub().waitForTransactionReceipt({ hash })).contractAddress!;
  const f = await clients(fake, d.token);
  await f.owner.approveSpend(U('5'));
  const id = await fund('5', undefined, undefined, f);
  const r = await buildReceipt(src(fake), id, await hashesOf(id, fake));
  await assert.rejects(verifyReceipt(src(), r), /not the AgentSettle escrow/);
  await assert.rejects(verifyReceipt(src(), { ...r, escrow: d.escrow }), /nothing to do with job/);
  writeFileSync(join(tmp, 'fake.json'), JSON.stringify(r));
  const v = await cli(['verify', 'fake.json']);
  assert.equal(v.code, 1);
  assert.match(v.err, /not a known AgentSettle contract/);
});

test('a relay is only a hint: it can fail to help, but it cannot change a receipt', async () => {
  const id = await fund('2');
  await c.provider.deliver(id, hashEvidence('r'));
  await c.owner.approve(id);
  const real = await hashesOf(id);
  let body: any;
  const server: Server = createServer((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as any).port}/`;
  try {
    const jobs = (events: Hex[]) => [{ id: String(id), amount: '999000000', status: 'Refunded', events: events.map((txHash) => ({ txHash })) }];
    body = { escrow: d.escrow, jobs: jobs(real) };
    assert.equal((await buildReceipt(src(), id, await txHashesFromRelay(url, d.escrow, id))).amount, '2', 'amounts come from the chain, not the relay');
    body = { escrow: d.escrow, jobs: jobs(real.slice(0, 2)) };
    await assert.rejects(txHashesFromRelay(url, d.escrow, id).then((h) => buildReceipt(src(), id, h)), /incomplete/);
    body = { escrow: MARKET, jobs: jobs(real) };
    await assert.rejects(txHashesFromRelay(url, d.escrow, id), /indexes/);
    body = { escrow: d.escrow, jobs: [], sync: { syncing: true } };
    await assert.rejects(txHashesFromRelay(url, d.escrow, id), /still catching up/);
  } finally { server.close(); }
});

test('command line: print, save, verify, and clear errors', async () => {
  const id = String(await fund('4'));
  const printed = await cli([id]);
  assert.equal(printed.code, 0, printed.err);
  assert.equal(JSON.parse(printed.out).totals.stillInEscrow, '4');
  assert.equal((await cli([id, '--out', 'r.json'])).code, 0);
  const good = await cli(['verify', 'r.json']);
  assert.equal(good.code, 0, good.err);
  assert.match(good.out, /genuine: job #\d+ .*still open/);
  const edited = JSON.parse(readFileSync(join(tmp, 'r.json'), 'utf8'));
  edited.amount = '400';
  writeFileSync(join(tmp, 'r2.json'), JSON.stringify(edited));
  const bad = await cli(['verify', 'r2.json']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /does not match the chain \(different: amount\)/);
  assert.equal((await cli([id, '--out', 'r.csv'])).code, 0);
  assert.match(readFileSync(join(tmp, 'r.csv'), 'utf8'), /^job_id,date,type/);
  for (const [args, why] of [[['99999'], /does not exist/], [['abc'], /Usage/], [[id, '--escrow', MARKET], /not a known/], [['verify', 'r.csv'], /not a JSON receipt/], [[id, '--tx', '0x12'], /full transaction hashes/]] as [string[], RegExp][]) {
    const r = await cli(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, why);
  }
});

test('verify:deployment accepts exactly this contract and nothing else', async () => {
  const run = (...args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, [join(REPO, 'scripts/verify-deployment.ts'), ...args], { env: { PATH: process.env.PATH ?? '', AGENTSETTLE_NETWORK: 'anvil', AGENTSETTLE_LOCAL_FILE: join(tmp, 'local.json') } });
    let out = ''; p.stdout.on('data', (b) => (out += b)); p.stderr.on('data', (b) => (out += b));
    p.on('close', (code) => resolve({ code, out }));
  });
  const good = await run();
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /exactly the contract in this repository/);
  const { bytecode } = JSON.parse(readFileSync(new URL('../fixtures/escrow-v5.json', import.meta.url), 'utf8')) as { bytecode: Hex };
  const w = await devWallet('deployer', d.rpcUrl);
  const deploy = async (data: { abi: any; bytecode: Hex; args?: any[] }) => (await pub().waitForTransactionReceipt({ hash: await w.deployContract(data) })).contractAddress!;
  const old = await run(await deploy({ abi: agentEscrowAbi, bytecode, args: [d.token, d.roles.treasury, 100] }));
  assert.equal(old.code, 1);
  assert.match(old.out, /is version 5, and this repository is at version 8/);
  const token = await deploy({ abi: mockUsdcAbi, bytecode: (await import('../../sdk/artifacts.ts')).mockUsdcBytecode });
  assert.match((await run(await deploy({ abi: agentEscrowAbi, bytecode: agentEscrowBytecode, args: [token, d.roles.treasury, 100] }))).out, /not the verified USDC/);
  assert.match((await run(d.token)).out, /not an AgentSettle escrow/);
  assert.match((await run(d.roles.stranger)).out, /no contract/);
});
