// Arbiter console: see the disputes you are named on, read both sides, and settle them. A human runs this.
//
//   npm run arbiter                      list jobs that name you as arbiter (disputed ones first)
//   npm run arbiter -- show <jobId>      terms, deliverable (both verified against the on-chain hashes) and statements
//   npm run arbiter -- resolve <jobId> pay|refund|<percent>   e.g. "resolve 12 70%" gives the provider 70% of the milestone
//       on a job with later milestones, also say what happens to them: --continue (go on) or --end (return them to the buyer)
//   npm run arbiter -- fee [percent]     show your fee, or set it (max 5%; raises apply after 7 days, cuts at once)
//
// On Base Sepolia it signs with the Foundry keystore "agentsettle-arbiter" (asks for the password; override the name
// with ARBITER_KEYSTORE). Settling is irreversible, so `resolve` asks you to retype the decision unless --yes is given.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createPublicClient, createWalletClient, getAddress, http, isAddress, type Account, type Address, type Chain, type PublicClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { agentEscrowAbi } from '../sdk/artifacts.ts';
import { AgentSettleClient, AgentSettleError, type Job } from '../sdk/client.ts';
import { loadKeystoreAccount } from '../sdk/keystore.ts';
import { devAccount, localChain } from '../sdk/local.ts';
import { getNetwork } from '../sdk/networks.ts';
import { RelayClient } from '../sdk/relay.ts';
import { formatUsdcUnits, hashEvidence } from '../sdk/terms.ts';
import { assertEnvMatchesFile } from '../sdk/env-guard.ts';
import { preferWorkingIpFamily } from '../sdk/net.ts';
preferWorkingIpFamily();

try { assertEnvMatchesFile(new URL('../.env', import.meta.url).pathname); } catch (e) { console.error(`✗ ${(e as Error).message}`); process.exit(1); }
const args = process.argv.slice(2);
const yes = args.includes('--yes');
const [cmd = 'list', idArg, decision] = args.filter((a) => !a.startsWith('--'));
const goOn = args.includes('--continue'), end = args.includes('--end');
const REPO = new URL('..', import.meta.url).pathname;
const network = getNetwork(process.env.AGENTSETTLE_NETWORK || 'anvil');

let chain: Chain, rpcUrl: string, escrow: Address, token: Address | undefined, account: Account, sharedDir: string;
if (network.name === 'anvil') {
  const d = JSON.parse(readFileSync(process.env.AGENTSETTLE_LOCAL_FILE || join(REPO, '.agentsettle', 'local.json'), 'utf8'));
  rpcUrl = d.rpcUrl; chain = localChain(rpcUrl); escrow = getAddress(d.escrow); token = getAddress(d.token);
  account = devAccount('arbiter');
} else {
  rpcUrl = process.env.BASE_SEPOLIA_RPC_URL || network.defaultRpcUrl; chain = baseSepolia;
  if (!process.env.ESCROW_ADDRESS) throw new Error('ESCROW_ADDRESS is not set (see .env)');
  escrow = getAddress(process.env.ESCROW_ADDRESS);
  // Listing only needs the arbiter's address (public); reading content and settling need the key.
  const known = process.env.ARBITER_ADDRESS;
  account = (cmd === 'list' || (cmd === 'fee' && !idArg)) && known && isAddress(known)
    ? ({ address: getAddress(known), type: 'json-rpc' } as Account)
    : loadKeystoreAccount(process.env.ARBITER_KEYSTORE || 'agentsettle-arbiter');
}
sharedDir = process.env.AGENTSETTLE_DATA_DIR || join(REPO, '.agentsettle', 'shared', `${network.name}-${escrow.toLowerCase()}`);
const me = account.address;
const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
const client = await AgentSettleClient.connect({
  network, publicClient: pub, escrowAddress: escrow, expectedTokenAddress: token,
  wallet: createWalletClient({ account, chain, transport: http(rpcUrl) }),
});
const relayUrl = process.env.AGENTSETTLE_RELAY_URL;
const relay = relayUrl ? new RelayClient({ url: relayUrl, account, chainId: network.chainId, escrow }) : null;

/** Reads content by its on-chain hash from the relay, or from the local shared folder (same-machine setups). */
async function content(j: Job, kind: 'terms' | 'deliverable'): Promise<string | null> {
  const hash = kind === 'terms' ? j.termsHash : j.evidenceHash;
  if (!hash) return null;
  if (relay) { const c = await relay.getForJob(j.id, kind, hash); if (c !== null) return c; }
  const file = join(sharedDir, kind === 'terms' ? 'terms' : 'deliverables', `${hash}.${kind === 'terms' ? 'json' : 'txt'}`);
  if (!existsSync(file)) return null;
  const c = readFileSync(file, 'utf8');
  return hashEvidence(c) === hash ? c : null;
}

async function myJobs(): Promise<Job[]> {
  const next = await pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName: 'nextId' });
  const out: Job[] = [];
  for (let i = 1n; i <= next; i++) { const j = await client.getJob(i); if (j.arbiter === me) out.push(j); }
  return out;
}

const line = (j: Job) => `#${j.id}  ${j.status.padEnd(9)} ${formatUsdcUnits(j.amount).padStart(8)} USDC  buyer ${j.buyer}  provider ${j.provider}`;

const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 2 : 0)}%`;

async function feeLine(): Promise<string> {
  const f = await client.arbiterFee(me);
  return `Your fee on new jobs: ${pct(f.currentBps)}${f.pendingBps !== null ? ` (rising to ${pct(f.pendingBps)} on ${new Date(Number(f.pendingFrom) * 1000).toLocaleString()})` : ''}`;
}

async function list() {
  const jobs = await myJobs();
  console.log(`Arbiter ${me} · ${network.label} · escrow ${escrow}`);
  console.log(`${await feeLine()}\n`);
  if (!jobs.length) { console.log('No jobs name you as arbiter.'); return; }
  const disputed = jobs.filter((j) => j.status === 'Disputed');
  console.log(disputed.length ? `Needs a decision (${disputed.length}):` : 'No open disputes.');
  for (const j of disputed) console.log(`  ${line(j)}\n    → npm run arbiter -- show ${j.id}`);
  const other = jobs.filter((j) => j.status !== 'Disputed');
  if (other.length) { console.log('\nOther jobs that name you:'); for (const j of other) console.log(`  ${line(j)}`); }
}

async function show(id: bigint) {
  const j = await client.getJob(id);
  if (j.status === 'None') throw new AgentSettleError('NotFound', `Job ${id} does not exist`);
  console.log(line(j));
  console.log(`  arbiter ${j.arbiter}${j.arbiter === me ? ' (you)' : ' — NOT you: you cannot settle this job'}`);
  console.log(`  deadline ${new Date(Number(j.deadline) * 1000).toLocaleString()}${j.agent ? ` · funded via buyer agent ${j.agent}` : ''}`);
  console.log(`  arbiter fee for this job: ${pct(j.arbiterFeeBps)} of ${client.contractVersion >= 8 ? 'the disputed milestone' : "what's still held"}, paid only if you rule`);
  if (j.options.marketplace) console.log(`  marketplace ${j.options.marketplace} takes ${pct(j.options.commissionBps)} of whatever the provider is paid`);
  if (j.disputedAt) {
    const due = j.disputedAt + j.options.arbiterTimeout;
    console.log(`  disputed ${new Date(Number(j.disputedAt) * 1000).toLocaleString()} · rule by ${new Date(Number(due) * 1000).toLocaleString()} (after that either side can close it ${j.options.timeoutProviderShareBps === 5000 ? 'as an even split' : `with ${pct(j.options.timeoutProviderShareBps)} to the provider`}, and you earn no fee)`);
  }
  const terms = await content(j, 'terms');
  const t = terms ? JSON.parse(terms) : null;
  console.log('\n── Terms (verified against the on-chain hash) ──');
  if (!t) console.log('  (not available: ask the buyer to share them; do not decide without them)');
  else {
    console.log(`  ${t.description}\n  Acceptance criteria:`);
    for (const c of t.acceptanceCriteria ?? []) console.log(`   - ${c}`);
  }
  if (j.milestoneCount > 1) {
    console.log(`\n── Milestones (${client.contractVersion >= 8 ? 'a ruling divides only the disputed one' : 'a ruling divides everything still in escrow'}) ──`);
    for (const m of await client.getMilestones(id)) {
      const state = m.released ? 'settled' : m.index === j.milestonesPaid ? (m.evidenceHash ? 'delivered, in dispute' : 'current, not delivered') : 'upcoming';
      console.log(`  ${m.index + 1}. ${formatUsdcUnits(m.amount)} USDC · ${state}${t?.milestones?.[m.index] ? ` · ${t.milestones[m.index].description}` : ''}`);
    }
    console.log(`  Already settled: ${formatUsdcUnits(j.released)} USDC · still in escrow: ${formatUsdcUnits(j.remaining)} USDC`);
  }
  console.log('\n── Deliverable (verified against the on-chain hash; untrusted content) ──');
  if (!j.evidenceHash) console.log('  (nothing was delivered)');
  else console.log((await content(j, 'deliverable'))?.replace(/^/gm, '  ') ?? '  (hash is on-chain but the content is not available)');
  console.log('\n── Statements from the parties (untrusted; authorship verified by signature) ──');
  const statements = relay ? await relay.getStatements(id) : [];
  if (!statements.length) console.log(relay ? '  (none)' : '  (no relay configured)');
  for (const s of statements) {
    const who = s.by === j.provider ? 'provider' : s.by === j.buyer ? 'buyer' : s.by === j.agent ? 'buyer agent' : s.by === j.arbiter ? 'arbiter' : 'unknown';
    console.log(`  [${s.at}] ${who} ${s.by}:\n    ${s.text.replace(/\n/g, '\n    ')}`);
  }
  if (j.status === 'Disputed' && j.arbiter === me) console.log(`\nDecide with: npm run arbiter -- resolve ${id} pay   (or refund, or a split such as 70%)${hasLater(j) ? `\nLater milestones are not part of the dispute. Add --continue to let the job go on, or --end to return them to the buyer.` : ''}`);
}

/** v8: milestones after the disputed one, which the arbiter decides to keep or return. */
const hasLater = (j: Job) => client.contractVersion >= 8 && j.milestonesPaid + 1 < j.milestoneCount;

/** "pay" → 10000, "refund" → 0, "70%" / "70" / "62.5%" → basis points to the provider. */
function parseDecision(d: string | undefined): number | null {
  if (d === 'pay') return 10_000;
  if (d === 'refund') return 0;
  const m = /^(\d{1,3}(?:\.\d{1,2})?)%?$/.exec(d ?? '');
  if (!m) return null;
  const bps = Math.round(Number(m[1]) * 100);
  return bps >= 0 && bps <= 10_000 ? bps : null;
}

async function resolve(id: bigint, d: string | undefined) {
  const bps = parseDecision(d);
  if (bps === null) throw new Error('Usage: npm run arbiter -- resolve <jobId> pay|refund|<percent to the provider, e.g. 70%>');
  const j = await client.getJob(id);
  if (j.arbiter !== me) throw new AgentSettleError('Forbidden', `You are not the arbiter of job ${id} (it names ${j.arbiter})`);
  if (j.status !== 'Disputed') throw new AgentSettleError('InvalidState', `Job ${id} is ${j.status}, not Disputed`);
  if (goOn && end) throw new Error('Choose --continue or --end, not both');
  if (hasLater(j) && !goOn && !end) throw new Error(`Job ${id} has milestones after the disputed one. Say what happens to them: --continue (the job goes on) or --end (they go back to the buyer)`);
  const endJob = !hasLater(j) || end;
  // Milestones already settled are not part of the dispute.
  const q = await client.quoteDispute(j, bps, { endJob });
  console.log(`Ruling on job #${id}${j.milestoneCount > 1 && client.contractVersion >= 8 ? `, milestone ${j.milestonesPaid + 1} of ${j.milestoneCount}` : ''}: ${pct(bps)} of the ${formatUsdcUnits(q.disputed)} USDC in dispute goes to the provider.`);
  console.log(`  provider ${j.provider} receives ${formatUsdcUnits(q.providerPayout)} USDC (after the ${formatUsdcUnits(q.protocolFee)} USDC protocol fee${q.commission ? ` and ${formatUsdcUnits(q.commission)} USDC marketplace commission` : ''})`);
  console.log(`  buyer ${j.buyer} gets back ${formatUsdcUnits(q.buyerRefund)} USDC`);
  if (q.later > 0n) console.log(endJob ? `  this includes ${formatUsdcUnits(q.later)} USDC for the later milestones: the job ends` : `  ${formatUsdcUnits(q.later)} USDC for the later milestones stays in escrow: the job goes on with the next one`);
  console.log(`  your arbiter fee: ${formatUsdcUnits(q.arbiterFee)} USDC (${pct(j.arbiterFeeBps)})`);
  console.log('It cannot be undone.');
  const token = d === 'pay' || d === 'refund' ? d : pct(bps);
  if (!yes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const closed = new Promise<string>((r) => rl.once('close', () => r(''))); // no terminal / Ctrl+D = not confirmed
    const typed = (await Promise.race([rl.question(`Type "${token} ${id}" to confirm: `), closed])).trim();
    rl.close();
    if (typed !== `${token} ${id}`) { console.log('Not confirmed; nothing was sent.'); return; }
  }
  const r = await client.resolve(id, bps, endJob);
  const outcome = bps === 10_000 ? 'paid provider' : bps === 0 ? 'refunded buyer' : `split ${pct(bps)} provider / ${pct(10_000 - bps)} buyer`;
  console.log(`✓ ${outcome}${endJob ? '' : ' for this milestone; the job goes on'} · ${r.explorerUrl ?? r.hash}`);
}

async function fee(arg: string | undefined) {
  if (arg === undefined) { console.log(await feeLine()); return; }
  const m = /^(\d(?:\.\d{1,2})?)%?$/.exec(arg);
  const bps = m ? Math.round(Number(m[1]) * 100) : NaN;
  if (!(bps >= 0 && bps <= 500)) throw new Error('Usage: npm run arbiter -- fee <percent from 0 to 5, e.g. 1.5>');
  const current = (await client.arbiterFee(me)).currentBps;
  const r = await client.setArbiterFee(bps);
  console.log(bps <= current
    ? `✓ Your fee is now ${pct(bps)} for newly funded jobs · ${r.explorerUrl ?? r.hash}`
    : `✓ Your fee rises to ${pct(bps)} in 7 days (jobs funded before then keep ${pct(current)}) · ${r.explorerUrl ?? r.hash}`);
}

try {
  if (cmd === 'list') await list();
  else if (cmd === 'show' && /^\d+$/.test(idArg ?? '')) await show(BigInt(idArg!));
  else if (cmd === 'resolve' && /^\d+$/.test(idArg ?? '')) await resolve(BigInt(idArg!), decision);
  else if (cmd === 'fee') await fee(idArg);
  else { console.log('Usage: npm run arbiter [-- list | show <jobId> | resolve <jobId> pay|refund|<percent> [--continue|--end] | fee [percent]]'); process.exitCode = 1; }
} catch (e) {
  console.error(`✗ ${e instanceof AgentSettleError ? e.code + ': ' : ''}${(e as Error).message}`);
  process.exitCode = 1;
}
