// x402 "agentsettle-escrow": a provider endpoint paid per request through escrow, on Anvil.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { AgentSettleClient } from '../../sdk/client.ts';
import { devAccount, deployLocal, devWallet, localPublicClient, startAnvil, type LocalDeployment, type LocalRole } from '../../sdk/local.ts';
import { NETWORKS } from '../../sdk/networks.ts';
import { RelayClient } from '../../sdk/relay.ts';
import { hashEvidence, parseUsdcUnits } from '../../sdk/terms.ts';
import { createRelay } from '../../relay/server.ts';
import { agentSettleX402 } from '../../sdk/x402-server.ts';
import { X402Error, fetchWithEscrow, type EscrowBuyerOptions } from '../../sdk/x402-client.ts';
import {
  ESCROW_SCHEME, HEADER_REQUIRED, HEADER_RESPONSE, HEADER_SIGNATURE, decodeHeader, encodeHeader, escrowAuthMessage,
  type EscrowPayload, type PaymentPayload, type PaymentRequired, type SettlementResponse,
} from '../../sdk/x402.ts';

let anvil: ChildProcess;
let relay: Server;
let api: Server;
let relayUrl: string;
let apiUrl: string;
let d: LocalDeployment;
let tmp: string;
let buyer: AgentSettleClient;
let provider: AgentSettleClient;
let owner: AgentSettleClient;
const rc = (role: LocalRole) => new RelayClient({ url: relayUrl, account: devAccount(role), chainId: 31337, escrow: d.escrow });
const connect = async (role: LocalRole) => AgentSettleClient.connect({ network: NETWORKS.anvil, publicClient: localPublicClient(d.rpcUrl), escrowAddress: d.escrow, expectedTokenAddress: d.token, wallet: await devWallet(role, d.rpcUrl), dataSuffix: null });
const buyerOpts = (extra: Partial<EscrowBuyerOptions> = {}): EscrowBuyerOptions => ({ client: buyer, owner: d.roles.owner, relay: rc('buyerAgent'), maxAmountUsdc: '1', ...extra });
const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function routeHandler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  if (req.url === '/summarize') {
    const text = String(JSON.parse(String(req.body)).text ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ summary: text.split(' ').slice(0, 3).join(' '), words: text.split(' ').length }));
  } else if (req.url === '/fail') {
    res.statusCode = 500; res.end('model crashed');
  } else if (req.url === '/later') {
    res.statusCode = 202; res.end(JSON.stringify({ queued: true }));
  } else { res.statusCode = 404; res.end(); }
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'agentsettle-x402-'));
  let rpcUrl: string;
  ({ proc: anvil, rpcUrl } = await startAnvil(20_000 + Math.floor(Math.random() * 20_000)));
  d = await deployLocal(rpcUrl);
  relay = createRelay({ network: 'anvil', rpcUrl, escrow: d.escrow, dataDir: tmp, uploadsPerMinute: 1000 });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;

  owner = await connect('owner');
  const now = (await localPublicClient(rpcUrl).getBlock()).timestamp;
  await owner.setPolicy(d.roles.buyerAgent, parseUsdcUnits('1'), parseUsdcUnits('5'), now + 86_400n);
  await owner.setProviderAllowed(d.roles.buyerAgent, d.roles.providerAgent, true);
  await owner.setArbiterAllowed(d.roles.buyerAgent, d.roles.arbiter, true);
  await owner.approveSpend(parseUsdcUnits('5'));
  buyer = await connect('buyerAgent');
  provider = await connect('providerAgent');

  const mw = agentSettleX402({
    client: provider, relay: rc('providerAgent'), arbiters: [d.roles.arbiter],
    routes: {
      'POST /summarize': { price: '0.25', description: 'Summarize the posted text', acceptanceCriteria: ['Returns JSON with a summary field'] },
      'POST /fail': { price: '0.10', description: 'Always fails', acceptanceCriteria: ['n/a'] },
      'POST /later': { price: '0.10', description: 'Queued work', acceptanceCriteria: ['Delivered within 10 minutes'] },
    },
  });
  api = createServer((req, res) => void mw(req, res, (err) => {
    if (err) { res.statusCode = 500; res.end(String(err)); return; }
    routeHandler(req, res);
  }));
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

after(() => { api?.close(); relay?.close(); anvil?.kill(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test('an unpaid request gets an x402 v2 402 offering agentsettle-escrow bound to that request', async () => {
  const res = await fetch(`${apiUrl}/summarize`, post({ text: 'hello there world' }));
  assert.equal(res.status, 402);
  const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADER_REQUIRED))!;
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.accepts.length, 1);
  const a = pr.accepts[0];
  assert.equal(a.scheme, ESCROW_SCHEME);
  assert.equal(a.network, 'eip155:31337');
  assert.equal(a.amount, '250000');
  assert.equal(a.payTo, d.roles.providerAgent);
  assert.equal(a.asset.toLowerCase(), d.token.toLowerCase());
  const x = a.extra as any;
  assert.equal(x.terms.x402.method, 'POST');
  assert.equal(x.terms.x402.path, '/summarize');
  assert.deepEqual(x.arbiters, [d.roles.arbiter]);
  assert.deepEqual(JSON.parse(await res.text()).accepts[0].scheme, ESCROW_SCHEME, 'body carries the same offer for plain HTTP clients');
});

test('the buyer agent funds within its caps, gets the response, and the delivery is verified on-chain', async () => {
  const providerBefore = await owner.tokenBalance(d.roles.providerAgent);
  const r = await fetchWithEscrow(`${apiUrl}/summarize`, post({ text: 'agents paying agents safely' }), buyerOpts());
  assert.equal(r.response.status, 200);
  assert.equal(r.paid, true);
  assert.deepEqual(JSON.parse(r.body), { summary: 'agents paying agents', words: 4 });
  assert.equal(r.job?.status, 'Delivered');
  assert.equal(r.evidenceVerified, true);
  assert.equal(r.arbiter, d.roles.arbiter);
  const settle = decodeHeader<SettlementResponse>(r.response.headers.get(HEADER_RESPONSE))!;
  assert.equal(settle.success, true);
  assert.equal(settle.payer, d.roles.owner, 'the owner\'s funds paid, through the agent');
  const job = await owner.getJob(r.jobId!);
  assert.equal(job.status, 'Delivered');
  assert.equal(job.agent, d.roles.buyerAgent);
  assert.equal(job.evidenceHash, hashEvidence(r.body));
  assert.equal(await rc('owner').getForJob(r.jobId!, 'deliverable', job.evidenceHash!), r.body, 'arbiter-readable copy on the relay');
  assert.equal(await owner.tokenBalance(d.roles.providerAgent), providerBefore, 'nothing is paid until the buyer approves');
  await buyer.approve(r.jobId!);
  const { providerPayout } = await owner.quote(250_000n);
  assert.equal(await owner.tokenBalance(d.roles.providerAgent), providerBefore + providerPayout);
});

/** Funds a job but holds the paid retry, so a test can replay or tamper with it. */
async function fundedButHeld(body: unknown): Promise<{ pp: PaymentPayload; jobId: bigint }> {
  let held: PaymentPayload | null = null;
  const holding: typeof fetch = async (u, init) => {
    const h = new Headers(init?.headers).get(HEADER_SIGNATURE);
    if (h) { held = decodeHeader<PaymentPayload>(h); return new Response('held', { status: 418 }); }
    return fetch(u, init);
  };
  const r = await fetchWithEscrow(`${apiUrl}/summarize`, post(body), buyerOpts({ fetch: holding }));
  assert.ok(held);
  return { pp: held!, jobId: r.jobId! };
}
const sendPaid = (body: unknown, pp: PaymentPayload) => fetch(`${apiUrl}/summarize`, { ...post(body), headers: { 'content-type': 'application/json', [HEADER_SIGNATURE]: encodeHeader(pp) } });

test('someone who sees the funded job on-chain cannot spend it, and it cannot buy a different request', async () => {
  const { pp, jobId } = await fundedButHeld({ text: 'the real request' });
  // A stranger copies the job id and signs it themselves.
  const p = pp.payload as unknown as EscrowPayload;
  const stranger = devAccount('stranger');
  const hijack = { ...pp, payload: { ...p, signer: stranger.address, signature: await stranger.signMessage({ message: escrowAuthMessage(31337, d.escrow, jobId, (pp.accepted.extra as any).terms.x402.requestHash, p.issuedAt) }) } };
  const r1 = await sendPaid({ text: 'the real request' }, hijack as PaymentPayload);
  assert.equal(r1.status, 402);
  assert.match(decodeHeader<PaymentRequired>(r1.headers.get(HEADER_REQUIRED))!.error!, /buyer or buyer agent/);
  // The buyer's own payment, sent with a different (bigger) body, does not match the terms it funded.
  const r2 = await sendPaid({ text: 'a much more expensive request '.repeat(50) }, pp);
  assert.equal(r2.status, 402);
  assert.match(decodeHeader<PaymentRequired>(r2.headers.get(HEADER_REQUIRED))!.error!, /exact request/);
  assert.equal((await owner.getJob(jobId)).status, 'Funded', 'rejections spend nothing');
  // The genuine request still goes through, exactly once.
  const ok = await sendPaid({ text: 'the real request' }, pp);
  assert.equal(ok.status, 200);
  const replay = await sendPaid({ text: 'the real request' }, pp);
  assert.equal(replay.status, 402);
  assert.match(decodeHeader<PaymentRequired>(replay.headers.get(HEADER_REQUIRED))!.error!, /Delivered, not Funded/);
});

test('tampered terms (a lower price) are refused before any funds move', async () => {
  const res = await fetch(`${apiUrl}/summarize`, post({ text: 'x' }));
  const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADER_REQUIRED))!;
  const a = structuredClone(pr.accepts[0]);
  a.amount = '1'; (a.extra as any).terms.amountUnits = '1';
  const tampered = new Response('', { status: 402, headers: { [HEADER_REQUIRED]: encodeHeader({ ...pr, accepts: [a] }) } });
  await assert.rejects(fetchWithEscrow(`${apiUrl}/summarize`, post({ text: 'x' }), buyerOpts({ fetch: async () => tampered.clone() })), (e: unknown) => e instanceof X402Error && e.code === 'InvalidOffer');
});

test('over the per-request cap: refused locally, nothing funded', async () => {
  const before = await owner.tokenBalance(d.roles.owner);
  await assert.rejects(fetchWithEscrow(`${apiUrl}/summarize`, post({ text: 'x' }), buyerOpts({ maxAmountUsdc: '0.2' })), (e: unknown) => e instanceof X402Error && e.code === 'OverCap');
  assert.equal(await owner.tokenBalance(d.roles.owner), before);
});

test('a provider the owner has not allowed is refused before funding', async () => {
  await owner.setProviderAllowed(d.roles.buyerAgent, d.roles.providerAgent, false);
  try {
    await assert.rejects(fetchWithEscrow(`${apiUrl}/summarize`, post({ text: 'x' }), buyerOpts()), (e: unknown) => e instanceof X402Error && e.code === 'ProviderNotAllowed');
  } finally { await owner.setProviderAllowed(d.roles.buyerAgent, d.roles.providerAgent, true); }
});

test('if the route fails, the job is refunded in full automatically', async () => {
  const before = await owner.tokenBalance(d.roles.owner);
  const r = await fetchWithEscrow(`${apiUrl}/fail`, post({}), buyerOpts());
  assert.equal(r.response.status, 500);
  assert.equal(r.body, 'model crashed');
  assert.equal(r.settlement?.success, false);
  assert.equal(r.settlement?.errorReason, 'resource_failed_refunded');
  assert.equal(r.job?.status, 'Refunded');
  assert.equal((await owner.getJob(r.jobId!)).status, 'Refunded');
  assert.equal(await owner.tokenBalance(d.roles.owner), before);
});

test('a route that answers 202 leaves the job funded for later delivery', async () => {
  const r = await fetchWithEscrow(`${apiUrl}/later`, post({ n: 1 }), buyerOpts());
  assert.equal(r.response.status, 202);
  assert.equal(r.job?.status, 'Funded');
  assert.equal((await owner.getJob(r.jobId!)).status, 'Funded');
  await provider.providerRefund(r.jobId!); // tidy up
});

test('a client that pays the same offer twice reuses the job instead of funding again', async () => {
  const res = await fetch(`${apiUrl}/summarize`, post({ text: 'same offer' }));
  const offer = res.headers.get(HEADER_REQUIRED)!;
  let paidRetries = 0;
  const replayOffer: typeof fetch = async (u, init) => {
    if (new Headers(init?.headers).get(HEADER_SIGNATURE)) { paidRetries++; return new Response('held', { status: 418 }); }
    return new Response('', { status: 402, headers: { [HEADER_REQUIRED]: offer } });
  };
  const a = await fetchWithEscrow(`${apiUrl}/summarize`, post({ text: 'same offer' }), buyerOpts({ fetch: replayOffer }));
  const b = await fetchWithEscrow(`${apiUrl}/summarize`, post({ text: 'same offer' }), buyerOpts({ fetch: replayOffer }));
  assert.equal(a.jobId, b.jobId);
  assert.equal(paidRetries, 2);
  await provider.providerRefund(a.jobId!);
});

test('payload checks: wrong network and expired authorization', async () => {
  const { pp } = await fundedButHeld({ text: 'checks' });
  const wrongNet = { ...pp, accepted: { ...pp.accepted, network: 'eip155:84532' } };
  assert.equal((await sendPaid({ text: 'checks' }, wrongNet)).status, 402);
  const stale = { ...pp, payload: { ...(pp.payload as any), issuedAt: (pp.payload as any).issuedAt - 3600 } };
  const r = await sendPaid({ text: 'checks' }, stale);
  assert.match(decodeHeader<PaymentRequired>(r.headers.get(HEADER_REQUIRED))!.error!, /expired|signature/);
  assert.equal((await sendPaid({ text: 'checks' }, pp)).status, 200);
});

export type { Hex };

test('an agent whose purchases need a separate approval is stopped before paying an x402 endpoint', async () => {
  await owner.setAgentApprover(d.roles.buyerAgent, d.roles.owner);
  try {
    const before = await owner.tokenBalance(d.roles.owner);
    await assert.rejects(fetchWithEscrow(`${apiUrl}/summarize`, post({ text: 'a b c' }), buyerOpts()), (e: unknown) => e instanceof X402Error && e.code === 'ApproverRequired' && /Nothing was paid/.test(e.message));
    assert.equal(await owner.tokenBalance(d.roles.owner), before);
  } finally { await owner.setAgentApprover(d.roles.buyerAgent, null); }
});
