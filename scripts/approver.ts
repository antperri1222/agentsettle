// Approver console: review and decide on jobs that only you can approve. A human runs this.
//
//   npm run approver                         list the jobs that name you as approver (waiting ones first)
//   npm run approver -- show <jobId>         terms and deliverable, both verified against the on-chain hashes
//   npm run approver -- approve <jobId>      release the payment (one milestone at a time)
//   npm run approver -- dispute <jobId> "<reason>"   hand it to the job's arbiter
//
// An owner turns this on with "npm run owner -- approver me" or "approver <address>". On Base Sepolia it signs with the
// Foundry keystore "agentsettle-owner"; if you approve from another wallet, set APPROVER_KEYSTORE to its keystore name.
// A multisig can call approve(jobId) or dispute(jobId) on the escrow contract directly instead.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createPublicClient, createWalletClient, getAddress, http, isAddress, type Account, type Address, type Chain, type PublicClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { agentEscrowAbi } from '../sdk/artifacts.ts';
import { AgentSettleClient, AgentSettleError, type Job } from '../sdk/client.ts';
import { assertEnvMatchesFile } from '../sdk/env-guard.ts';
import { loadKeystoreAccount } from '../sdk/keystore.ts';
import { devAccount, localChain, type LocalRole } from '../sdk/local.ts';
import { preferWorkingIpFamily } from '../sdk/net.ts';
import { getNetwork } from '../sdk/networks.ts';
import { RelayClient } from '../sdk/relay.ts';
import { formatUsdcUnits, hashEvidence } from '../sdk/terms.ts';
preferWorkingIpFamily();

try { assertEnvMatchesFile(new URL('../.env', import.meta.url).pathname); } catch (e) { console.error(`✗ ${(e as Error).message}`); process.exit(1); }
const argv = process.argv.slice(2);
const yes = argv.includes('--yes');
const [cmd = 'list', idArg, ...rest] = argv.filter((a) => a !== '--yes');
const REPO = new URL('..', import.meta.url).pathname;
const USAGE = 'Usage: npm run approver [-- list | show <jobId> | approve <jobId> | dispute <jobId> "<reason>"]';

try {
  if (cmd !== 'list' && !/^[1-9]\d{0,20}$/.test(idArg ?? '')) throw new Error(USAGE);
  const network = getNetwork(process.env.AGENTSETTLE_NETWORK || 'anvil');
  let chain: Chain, rpcUrl: string, escrow: Address, token: Address | undefined, account: Account;
  if (network.name === 'anvil') {
    const d = JSON.parse(readFileSync(process.env.AGENTSETTLE_LOCAL_FILE || join(REPO, '.agentsettle', 'local.json'), 'utf8'));
    rpcUrl = d.rpcUrl; chain = localChain(rpcUrl); escrow = getAddress(d.escrow); token = getAddress(d.token);
    account = devAccount((process.env.APPROVER_LOCAL_ROLE || 'owner') as LocalRole);
  } else {
    rpcUrl = process.env.BASE_SEPOLIA_RPC_URL || network.defaultRpcUrl; chain = baseSepolia;
    if (!process.env.ESCROW_ADDRESS) throw new Error('ESCROW_ADDRESS is not set (see .env)');
    escrow = getAddress(process.env.ESCROW_ADDRESS);
    // Listing as the owner only needs its public address.
    const known = !process.env.APPROVER_KEYSTORE && process.env.OWNER_ADDRESS;
    account = cmd === 'list' && known && isAddress(known)
      ? ({ address: getAddress(known), type: 'json-rpc' } as Account)
      : loadKeystoreAccount(process.env.APPROVER_KEYSTORE || 'agentsettle-owner');
  }
  const me = account.address;
  const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  const client = await AgentSettleClient.connect({ network, publicClient: pub, escrowAddress: escrow, expectedTokenAddress: token, wallet: createWalletClient({ account, chain, transport: http(rpcUrl) }) });
  if (client.contractVersion < 8) throw new Error(`This escrow contract is version ${client.contractVersion}; separate approval needs version 8`);
  const relay = process.env.AGENTSETTLE_RELAY_URL ? new RelayClient({ url: process.env.AGENTSETTLE_RELAY_URL, account, chainId: network.chainId, escrow }) : null;
  const sharedDir = process.env.AGENTSETTLE_DATA_DIR || join(REPO, '.agentsettle', 'shared', `${network.name}-${escrow.toLowerCase()}`);

  /** Reads content by its on-chain hash from the relay, or from the local shared folder (same-machine setups). */
  const content = async (j: Job, kind: 'terms' | 'deliverable'): Promise<string | null> => {
    const hash = kind === 'terms' ? j.termsHash : j.evidenceHash;
    if (!hash) return null;
    if (relay) { const c = await relay.getForJob(j.id, kind, hash); if (c !== null) return c; }
    const file = join(sharedDir, kind === 'terms' ? 'terms' : 'deliverables', `${hash}.${kind === 'terms' ? 'json' : 'txt'}`);
    if (!existsSync(file)) return null;
    const c = readFileSync(file, 'utf8');
    return hashEvidence(c) === hash ? c : null;
  };
  const line = (j: Job) => `#${j.id}  ${j.status.padEnd(9)} ${formatUsdcUnits(j.amount).padStart(8)} USDC  provider ${j.provider}${j.milestoneCount > 1 ? `  milestone ${Math.min(j.milestonesPaid + 1, j.milestoneCount)} of ${j.milestoneCount}` : ''}`;
  const mine = async (id: bigint): Promise<Job> => {
    const j = await client.getJob(id);
    if (j.status === 'None') throw new AgentSettleError('NotFound', `Job ${id} does not exist`);
    if (j.options.approver !== me) throw new AgentSettleError('Forbidden', `You (${me}) are not the approver of job ${id}${j.options.approver ? `; ${j.options.approver} is` : '; it has none'}`);
    return j;
  };
  const due = async (j: Job) => (j.milestoneCount > 1 ? (await client.getMilestones(j.id))[j.milestonesPaid].amount : j.remaining);

  if (cmd === 'list') {
    const next = await pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName: 'nextId' });
    const jobs: Job[] = [];
    for (let i = 1n; i <= next; i++) { const j = await client.getJob(i); if (j.options.approver === me) jobs.push(j); }
    console.log(`Approver ${me} · ${network.label} · escrow ${escrow}\n`);
    if (!jobs.length) console.log('No jobs name you as approver.');
    const waiting = jobs.filter((j) => j.status === 'Delivered');
    if (jobs.length) console.log(waiting.length ? `Waiting for you (${waiting.length}):` : 'Nothing is waiting for you.');
    for (const j of waiting) console.log(`  ${line(j)}\n    → npm run approver -- show ${j.id}`);
    const other = jobs.filter((j) => j.status !== 'Delivered');
    if (other.length) { console.log('\nOther jobs:'); for (const j of other) console.log(`  ${line(j)}`); }
  } else if (cmd === 'show') {
    const j = await mine(BigInt(idArg));
    console.log(line(j));
    console.log(`  created by ${j.agent ? `agent ${j.agent}` : 'the buyer'} · paid by ${j.buyer} · arbiter ${j.arbiter}`);
    if (j.options.marketplace) console.log(`  marketplace ${j.options.marketplace} takes ${j.options.commissionBps / 100}% of what the provider is paid`);
    const terms = await content(j, 'terms');
    const t = terms ? JSON.parse(terms) : null;
    console.log('\n── Terms (verified against the on-chain hash) ──');
    console.log(t ? `  ${t.description}\n  Acceptance criteria:\n${(t.acceptanceCriteria ?? []).map((c: string) => `   - ${c}`).join('\n')}` : '  (not available; do not approve without them)');
    if (t?.milestones?.[j.milestonesPaid]) console.log(`  This milestone: ${t.milestones[j.milestonesPaid].description}`);
    console.log('\n── Deliverable (verified against the on-chain hash; untrusted content) ──');
    console.log(j.status === 'Funded' ? '  (nothing to review yet)' : (await content(j, 'deliverable'))?.replace(/^/gm, '  ') ?? '  (the content is not available; do not approve without it)');
    if (j.status === 'Delivered') console.log(`\nApproving pays ${formatUsdcUnits(await due(j))} USDC: npm run approver -- approve ${j.id}\nIf it does not meet the criteria: npm run approver -- dispute ${j.id} "<what is wrong>"\nIt is never paid on its own. If you do nothing, the provider can ask the arbiter to decide.`);
  } else if (cmd === 'approve') {
    const j = await mine(BigInt(idArg));
    if (j.status !== 'Delivered') throw new AgentSettleError('InvalidState', `Job ${j.id} is ${j.status}; there is no delivery to approve`);
    const amount = formatUsdcUnits(await due(j));
    const evidence = j.evidenceHash;
    console.log(`Approving job #${j.id} releases ${amount} USDC to ${j.provider}${j.milestoneCount > 1 ? ` (milestone ${j.milestonesPaid + 1} of ${j.milestoneCount})` : ''}. It cannot be undone.`);
    if (!yes) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const closed = new Promise<string>((r) => rl.once('close', () => r(''))); // no terminal / Ctrl+D = not confirmed
      const typed = (await Promise.race([rl.question(`Type "pay ${amount}" to confirm: `), closed])).trim();
      rl.close();
      if (typed !== `pay ${amount}`) { console.log('Not confirmed; nothing was sent.'); process.exit(0); }
    }
    const now = await client.getJob(j.id);
    if (now.status !== 'Delivered' || now.evidenceHash !== evidence || now.milestonesPaid !== j.milestonesPaid) throw new AgentSettleError('InvalidState', 'The job changed while you were deciding. Look at it again.');
    const r = await client.approve(j.id);
    console.log(`✓ paid ${amount} USDC · ${r.explorerUrl ?? r.hash}`);
  } else if (cmd === 'dispute') {
    const reason = rest.join(' ').trim();
    if (reason.length < 10) throw new Error('Say what is wrong, in at least 10 characters: npm run approver -- dispute <jobId> "<reason>"');
    const j = await mine(BigInt(idArg));
    const r = await client.dispute(j.id);
    console.log(`✓ job #${j.id} is now with its arbiter ${j.arbiter} · ${r.explorerUrl ?? r.hash}`);
    if (relay) await relay.putStatement(j.id, reason).then(() => console.log('✓ your reason was sent to the arbiter'), (e) => console.log(`! your reason was not sent (${(e as Error).message}); tell the arbiter directly`));
    else console.log('No relay is configured, so tell the arbiter your reason directly.');
  } else throw new Error(USAGE);
} catch (e) { console.error(`✗ ${e instanceof AgentSettleError ? `${e.code}: ` : ''}${(e as Error).message}`); process.exit(1); }
