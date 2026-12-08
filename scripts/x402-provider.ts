// Demo: a paid API that takes AgentSettle escrow over x402 (and, with X402_EXACT=1, Coinbase's instant "exact" too).
//
//   npm run x402:provider                     # Base Sepolia, with your provider agent wallet from `npm run join`
//   AGENTSETTLE_NETWORK=anvil npm run x402:provider   # local chain from `npm run chain:up`
//
// Endpoint: POST /v1/text-report  body {"text": "..."}  → exact word/character counts and the most frequent words.
// Testnet only. The server's wallet records deliveries and refunds; it never needs USDC.

import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, getAddress, http, isAddress, type Account, type Address, type PublicClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { AgentSettleClient } from '../sdk/client.ts';
import { assertEnvMatchesFile } from '../sdk/env-guard.ts';
import { keystorePath, loadKeystoreWithPasswordFile } from '../sdk/keystore.ts';
import { devAccount, localChain } from '../sdk/local.ts';
import { getNetwork } from '../sdk/networks.ts';
import { preferWorkingIpFamily } from '../sdk/net.ts';
import { RelayClient } from '../sdk/relay.ts';
import { textStats } from '../sdk/text-stats.ts';
import { agentSettleX402, type Middleware } from '../sdk/x402-server.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url));
try { assertEnvMatchesFile(join(REPO, '.env')); } catch (e) { console.error(`✗ ${(e as Error).message}`); process.exit(1); }
preferWorkingIpFamily();
const die = (m: string): never => { console.error(`✗ ${m}`); process.exit(1); };

const network = getNetwork(process.env.AGENTSETTLE_NETWORK || 'anvil');
const port = Number(process.env.X402_PORT || 4020);
const price = process.env.X402_PRICE_USDC || '0.05';

let account!: Account; let chain; let rpcUrl: string; let escrow: Address; let token: Address | undefined; let arbiters: Address[] = [];
if (network.name === 'anvil') {
  const f = process.env.AGENTSETTLE_LOCAL_FILE || join(REPO, '.agentsettle', 'local.json');
  if (!existsSync(f)) die(`Missing ${f}. Run \`npm run chain:up\` first.`);
  const d = JSON.parse(readFileSync(f, 'utf8'));
  rpcUrl = d.rpcUrl; chain = localChain(rpcUrl); escrow = getAddress(d.escrow); token = getAddress(d.token);
  arbiters = [getAddress(d.roles.arbiter)];
  account = devAccount('providerAgent');
} else {
  rpcUrl = process.env.BASE_SEPOLIA_RPC_URL || network.defaultRpcUrl; chain = baseSepolia;
  if (!process.env.ESCROW_ADDRESS) die('ESCROW_ADDRESS is not set. Run `npm run join` first.');
  escrow = getAddress(process.env.ESCROW_ADDRESS!);
  const name = process.env.AGENTSETTLE_KEYSTORE || 'agentsettle-provider-agent';
  const pw = process.env.AGENTSETTLE_PASSWORD_FILE || join(homedir(), '.agentsettle', `${name}.password`);
  try { account = loadKeystoreWithPasswordFile(keystorePath(name), pw); } catch (e) { die(`Could not unlock ${name}: ${(e as Error).message}. Run \`npm run join\` first.`); }
  const fromEnv = (process.env.X402_ARBITERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) arbiters = fromEnv.map((a) => isAddress(a) ? getAddress(a) : die(`X402_ARBITERS: ${a} is not an address`));
  else {
    const dep = JSON.parse(readFileSync(join(REPO, 'deployments', `${network.name}.json`), 'utf8'));
    if (getAddress(dep.escrow) !== escrow) die('ESCROW_ADDRESS differs from deployments file; set X402_ARBITERS explicitly.');
    arbiters = (dep.arbiters ?? []).map((a: { address: string }) => getAddress(a.address));
  }
  if (!arbiters.length) die('No arbiters configured (X402_ARBITERS or deployments file).');
}

const publicClient = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
const client = await AgentSettleClient.connect({
  network, publicClient, escrowAddress: escrow, expectedTokenAddress: token,
  wallet: createWalletClient({ account, chain, transport: http(rpcUrl) }),
}).catch((e) => die(`Connection refused: ${(e as Error).message}`));
const relayUrl = process.env.AGENTSETTLE_RELAY_URL;
const relay = relayUrl ? new RelayClient({ url: relayUrl, account, chainId: network.chainId, escrow }) : undefined;
if (network.name !== 'anvil' && !relay) console.warn('! AGENTSETTLE_RELAY_URL is not set: arbiters will not be able to read deliveries.');

const ROUTE = { price, description: 'Exact word and character counts and the 10 most frequent words of the posted text', acceptanceCriteria: ['JSON with words, characters and top_words computed from the posted text'] };

// Optional: Coinbase's "exact" scheme on the same endpoint (instant payment, settled by the x402.org testnet facilitator).
let delegate: Middleware | undefined;
if (process.env.X402_EXACT === '1') {
  if (network.name !== 'base-sepolia') die('X402_EXACT=1 is for Base Sepolia (the facilitator does not know your local chain).');
  const { paymentMiddleware, x402ResourceServer } = await import('@x402/express');
  const { HTTPFacilitatorClient } = await import('@x402/core/server');
  const { ExactEvmScheme } = await import('@x402/evm/exact/server');
  const facilitator = new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL || 'https://x402.org/facilitator' });
  const units = String(Math.round(Number(price) * 1e6));
  delegate = paymentMiddleware({
    'POST /v1/text-report': {
      accepts: [{ scheme: 'exact', network: 'eip155:84532', payTo: account.address, maxTimeoutSeconds: 60, price: { amount: units, asset: network.usdcAddress!, extra: { name: 'USDC', version: '2' } } }],
      description: ROUTE.description,
    },
  }, new x402ResourceServer(facilitator).register('eip155:84532', new ExactEvmScheme())) as unknown as Middleware;
}

const mw = agentSettleX402({ client, relay, arbiters, routes: { 'POST /v1/text-report': ROUTE }, delegate, log: (m) => console.log(m) });

function report(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ service: 'AgentSettle x402 demo', endpoint: 'POST /v1/text-report', price_usdc: price, schemes: ['agentsettle-escrow', ...(delegate ? ['exact'] : [])], network: network.label, provider: account.address }));
  }
  if (req.method !== 'POST' || req.url !== '/v1/text-report') { res.statusCode = 404; return res.end(); }
  let text = '';
  try { text = String(JSON.parse(String(req.body ?? '')).text ?? ''); } catch { /* handled below */ }
  if (!text.trim()) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'Send JSON {"text": "..."}' })); }
  const counts = new Map<string, number>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}'-]+/gu) ?? []) counts.set(w, (counts.get(w) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([word, count]) => ({ word, count }));
  const s = textStats(text);
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ words: s.words, characters: s.characters, lines: s.lines, paragraphs: s.paragraphs, top_words: top }));
}

createServer((req, res) => void mw(req, res, (err) => {
  if (err) { console.error(err); res.statusCode = 500; return res.end('internal error'); }
  report(req, res);
})).listen(port, () => {
  console.log(`✓ x402 demo on http://localhost:${port}  (POST /v1/text-report, ${price} USDC)`);
  console.log(`  network ${network.label}, escrow ${escrow}, provider ${account.address}`);
  console.log(`  payment options: agentsettle-escrow${delegate ? ' + exact (x402.org facilitator)' : ''}; arbiters ${arbiters.join(', ')}`);
  console.log('  Ask your buyer agent: "Use agentsettle_pay_x402_request to POST {\\"text\\":\\"...\\"} to that URL, max 0.10 USDC."');
});
