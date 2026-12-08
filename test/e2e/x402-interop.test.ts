// Escrow next to "exact" on one endpoint, using Coinbase's own x402 packages:
//   provider: @x402/express paymentMiddleware (exact) wrapped by agentSettleX402 (escrow)
//   buyers:   @x402/fetch with ExactEvmScheme (pays exact, never sees escrow) and AgentSettle's fetchWithEscrow
// The facilitator for "exact" is a local stand-in (no network, no real funds): it records what it was asked to verify
// and settle. Everything escrow-side runs on Anvil for real.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { x402Client } from '@x402/core/client';
import { ExactEvmScheme as ExactEvmServer } from '@x402/evm/exact/server';
import { ExactEvmScheme as ExactEvmClient } from '@x402/evm/exact/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AgentSettleClient } from '../../sdk/client.ts';
import { devAccount, deployLocal, devWallet, localPublicClient, startAnvil, type LocalDeployment, type LocalRole } from '../../sdk/local.ts';
import { NETWORKS } from '../../sdk/networks.ts';
import { RelayClient } from '../../sdk/relay.ts';
import { parseUsdcUnits } from '../../sdk/terms.ts';
import { createRelay } from '../../relay/server.ts';
import { agentSettleX402 } from '../../sdk/x402-server.ts';
import { agentSettleEscrowScheme, fetchWithEscrow } from '../../sdk/x402-client.ts';
import { ESCROW_SCHEME, HEADER_REQUIRED, decodeHeader, type PaymentRequired } from '../../sdk/x402.ts';

const EXACT_NETWORK = 'eip155:84532'; // Base Sepolia; the exact payment is only signed here, never broadcast
const EXACT_ASSET = NETWORKS['base-sepolia'].usdcAddress!;

let anvil: ChildProcess; let relay: Server; let facilitator: Server; let api: Server;
let relayUrl: string; let apiUrl: string; let d: LocalDeployment; let tmp: string;
let buyer: AgentSettleClient; let provider: AgentSettleClient;
const facilitatorCalls: { path: string; scheme?: string }[] = [];
let handlerRuns = 0;
const rc = (role: LocalRole) => new RelayClient({ url: relayUrl, account: devAccount(role), chainId: 31337, escrow: d.escrow });
const connect = async (role: LocalRole) => AgentSettleClient.connect({ network: NETWORKS.anvil, publicClient: localPublicClient(d.rpcUrl), escrowAddress: d.escrow, expectedTokenAddress: d.token, wallet: await devWallet(role, d.rpcUrl), dataSuffix: null });

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'agentsettle-x402i-'));
  let rpcUrl: string;
  ({ proc: anvil, rpcUrl } = await startAnvil(20_000 + Math.floor(Math.random() * 20_000)));
  d = await deployLocal(rpcUrl);
  relay = createRelay({ network: 'anvil', rpcUrl, escrow: d.escrow, dataDir: tmp, uploadsPerMinute: 1000 });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
  const owner = await connect('owner');
  const now = (await localPublicClient(rpcUrl).getBlock()).timestamp;
  await owner.setPolicy(d.roles.buyerAgent, parseUsdcUnits('1'), parseUsdcUnits('5'), now + 86_400n);
  await owner.setProviderAllowed(d.roles.buyerAgent, d.roles.providerAgent, true);
  await owner.setArbiterAllowed(d.roles.buyerAgent, d.roles.arbiter, true);
  await owner.approveSpend(parseUsdcUnits('5'));
  buyer = await connect('buyerAgent');
  provider = await connect('providerAgent');

  // Stand-in facilitator for "exact" (Coinbase's would verify the EIP-3009 signature and broadcast the transfer).
  facilitator = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    facilitatorCalls.push({ path: req.url!, scheme: body.paymentPayload?.accepted?.scheme });
    res.setHeader('content-type', 'application/json');
    const payer = body.paymentPayload?.payload?.authorization?.from;
    if (req.url === '/supported') return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: EXACT_NETWORK }], extensions: [], signers: {} }));
    if (req.url === '/verify') return res.end(JSON.stringify({ isValid: true, payer }));
    if (req.url === '/settle') return res.end(JSON.stringify({ success: true, transaction: `0x${'ab'.repeat(32)}`, network: EXACT_NETWORK, payer }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => facilitator.listen(0, '127.0.0.1', r));
  const facilitatorUrl = `http://127.0.0.1:${(facilitator.address() as { port: number }).port}`;

  const exact = paymentMiddleware({
    'POST /summarize': {
      accepts: [{ scheme: 'exact', network: EXACT_NETWORK, payTo: d.roles.providerAgent, maxTimeoutSeconds: 60,
        price: { amount: '250000', asset: EXACT_ASSET, extra: { name: 'USDC', version: '2' } } }],
      description: 'Summarize the posted text',
    },
  }, new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl })).register(EXACT_NETWORK, new ExactEvmServer()));

  const app = express();
  app.use(express.json());
  app.use(agentSettleX402({
    client: provider, relay: rc('providerAgent'), arbiters: [d.roles.arbiter],
    routes: { 'POST /summarize': { price: '0.25', description: 'Summarize the posted text', acceptanceCriteria: ['Returns JSON with a summary field'] } },
    delegate: exact as any,
  }));
  app.post('/summarize', (req, res) => { handlerRuns++; res.json({ summary: String(req.body.text).split(' ').slice(0, 2).join(' ') }); });
  app.get('/free', (_req, res) => { res.json({ free: true }); });
  api = createServer(app);
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

after(() => { api?.close(); facilitator?.close(); relay?.close(); anvil?.kill(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

const post = (text: string) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });

test('one 402 offers both: Coinbase\'s exact entry and the AgentSettle escrow entry', async () => {
  const res = await fetch(`${apiUrl}/summarize`, post('hello world'));
  assert.equal(res.status, 402);
  const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADER_REQUIRED))!;
  assert.deepEqual(pr.accepts.map((a) => a.scheme), ['exact', ESCROW_SCHEME]);
  assert.equal(pr.accepts[0].network, EXACT_NETWORK);
  assert.equal(pr.accepts[1].network, 'eip155:31337');
});

test('Coinbase\'s client pays with exact and never touches escrow', async () => {
  const before = { facilitator: facilitatorCalls.length, runs: handlerRuns };
  const payer = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client().register(EXACT_NETWORK, new ExactEvmClient(payer));
  const paidFetch = wrapFetchWithPayment(fetch, client);
  const res = await paidFetch(`${apiUrl}/summarize`, post('instant payment works too'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { summary: 'instant payment' });
  assert.equal(handlerRuns, before.runs + 1);
  const calls = facilitatorCalls.slice(before.facilitator).filter((c) => c.path !== '/supported');
  assert.deepEqual(calls.map((c) => [c.path, c.scheme]), [['/verify', 'exact'], ['/settle', 'exact']]);
  assert.ok(res.headers.get('payment-response'), 'exact settlement header from Coinbase\'s middleware');
});

test('AgentSettle\'s client pays the same endpoint through escrow, without the exact facilitator', async () => {
  const before = facilitatorCalls.length;
  const r = await fetchWithEscrow(`${apiUrl}/summarize`, post('escrow for bigger jobs'), { client: buyer, owner: d.roles.owner, relay: rc('buyerAgent'), maxAmountUsdc: '0.25' });
  assert.equal(r.response.status, 200);
  assert.deepEqual(JSON.parse(r.body), { summary: 'escrow for' });
  assert.equal(r.job?.status, 'Delivered');
  assert.equal(r.evidenceVerified, true, 'express.json() re-serialised the body; the request binding still matched');
  assert.equal(facilitatorCalls.slice(before).filter((c) => c.path !== '/supported').length, 0);
  await buyer.approve(r.jobId!);
  assert.equal((await provider.getJob(r.jobId!)).status, 'Paid');
});

test('escrow as a plug-in scheme for Coinbase\'s x402Client, registered next to exact', async () => {
  // The client\'s default spend controls only allow assets a registered scheme vouches for; ours vouches for the
  // escrow\'s own USDC on its own network and nothing else.
  const payer = privateKeyToAccount(generatePrivateKey());
  const preferEscrow = (_v: number, reqs: any[]) => reqs.find((r) => r.scheme === ESCROW_SCHEME) ?? reqs[0];
  const client = new x402Client(preferEscrow)
    .register(EXACT_NETWORK, new ExactEvmClient(payer))
    .register('eip155:31337', agentSettleEscrowScheme({ client: buyer, owner: d.roles.owner, relay: rc('buyerAgent'), maxAmountUsdc: '0.25' }) as any);
  const before = facilitatorCalls.length;
  const res = await wrapFetchWithPayment(fetch, client)(`${apiUrl}/summarize`, post('plugged into the official client'));
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(JSON.parse(text), { summary: 'plugged into' });
  assert.ok(res.headers.get('x-agentsettle-job'), 'paid through escrow, not exact');
  const job = JSON.parse(res.headers.get('x-agentsettle-job')!);
  assert.equal(job.status, 'Delivered');
  assert.equal((await provider.getJob(BigInt(job.jobId))).status, 'Delivered');
  assert.equal(facilitatorCalls.slice(before).filter((c) => c.path !== '/supported').length, 0);
});

test('routes without a price pass straight through', async () => {
  const res = await fetch(`${apiUrl}/free`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { free: true });
});
