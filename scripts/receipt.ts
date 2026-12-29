// Settlement receipts: where a job's money went, checked against the chain. Read-only; needs no wallet or password.
//
//   npm run receipt -- <jobId>                    print the receipt as JSON
//   npm run receipt -- <jobId> --csv              one row per payment, for a spreadsheet
//   npm run receipt -- <jobId> --out <file>       save it (.csv saves CSV)
//   npm run receipt -- verify <file>              check a receipt someone gave you against the chain
//
// Works for contracts listed in deployments/<network>.json, version 5 and later. The relay's index says which transactions to look at; to do
// without it (or for an earlier contract), pass them yourself: --tx <hash>,<hash>,…   --escrow <address>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, getAddress, http, isAddress, type Address, type Chain, type Hex, type PublicClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { EscrowIndexer } from '../sdk/indexer.ts';
import { localChain } from '../sdk/local.ts';
import { getNetwork } from '../sdk/networks.ts';
import { preferWorkingIpFamily } from '../sdk/net.ts';
import { buildReceipt, receiptCsv, txHashesFromRelay, verifyReceipt, type SettlementReceipt } from '../sdk/receipt.ts';
preferWorkingIpFamily();

const USAGE = 'Usage: npm run receipt -- <jobId> [--csv] [--out <file>] [--tx <hash>,…] [--escrow <address>]\n       npm run receipt -- verify <file>';
const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${name} needs a value\n${USAGE}`);
  args.splice(i, 2);
  return v;
};
const flag = (name: string) => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };

try {
  const csv = flag('--csv');
  const out = opt('--out');
  const tx = opt('--tx');
  const escrowArg = opt('--escrow');
  const [cmd, file] = args;
  if (!cmd || (cmd !== 'verify' && !/^[1-9]\d{0,20}$/.test(cmd)) || (cmd === 'verify' && !file)) throw new Error(USAGE);

  const REPO = new URL('..', import.meta.url).pathname;
  const network = getNetwork(process.env.AGENTSETTLE_NETWORK || 'base-sepolia');
  let chain: Chain, rpcUrl: string, known: Address[], token: Address | undefined, relayUrl: string | undefined, deployBlock: bigint | null = null;
  if (network.name === 'anvil') {
    const d = JSON.parse(readFileSync(process.env.AGENTSETTLE_LOCAL_FILE || join(REPO, '.agentsettle', 'local.json'), 'utf8'));
    rpcUrl = d.rpcUrl; chain = localChain(rpcUrl); known = [getAddress(d.escrow)]; token = getAddress(d.token); deployBlock = BigInt(d.deployBlock);
  } else {
    const d = JSON.parse(readFileSync(join(REPO, 'deployments', `${network.name}.json`), 'utf8'));
    rpcUrl = process.env.BASE_SEPOLIA_RPC_URL || network.defaultRpcUrl; chain = baseSepolia; relayUrl = d.relayUrl;
    known = [d.escrow, ...(d.previous ?? []).filter((p: { version: number }) => p.version >= 5).map((p: { escrow: string }) => p.escrow)].map(getAddress); // earlier versions emit different events
  }
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  const trusted = (a: string): Address => {
    if (!isAddress(a)) throw new Error(`${a} is not a valid address`);
    if (!known.includes(getAddress(a))) throw new Error(`${a} is not a known AgentSettle contract on ${network.label}. A different contract can claim anything, so this receipt can't be trusted.`);
    return getAddress(a);
  };

  if (cmd === 'verify') {
    if (!existsSync(file)) throw new Error(`${file} does not exist`);
    let given: SettlementReceipt;
    try { given = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`${file} is not a JSON receipt (a CSV can't be verified; ask for the JSON)`); }
    const r = await verifyReceipt({ publicClient, network, escrow: trusted(String(given.escrow)), token }, given);
    console.log(`✓ genuine: job #${r.jobId} on ${network.label}, ${r.status}${r.final ? '' : ' (still open, so this receipt can change)'}`);
    console.log(`  ${r.amount} USDC in · provider ${r.totals.providerNet} · marketplace ${r.totals.marketplaceCommission} · protocol fee ${r.totals.protocolFee} · arbiter ${r.totals.arbiterFee} · refunded ${r.totals.buyerRefund}${r.final ? '' : ` · still held ${r.totals.stillInEscrow}`}`);
  } else {
    const escrow = trusted(escrowArg ?? known[0]);
    const id = BigInt(cmd);
    let hashes: Hex[];
    if (tx) {
      hashes = tx.split(',').map((h) => h.trim()) as Hex[];
      if (!hashes.every((h) => /^0x[0-9a-fA-F]{64}$/.test(h))) throw new Error('--tx takes full transaction hashes separated by commas');
    } else if (deployBlock !== null) {
      const idx = new EscrowIndexer(publicClient, network, escrow, deployBlock);
      await idx.sync();
      hashes = (idx.jobs().find((j) => j.id === cmd)?.events ?? []).map((e) => e.txHash);
      if (!hashes.length) throw new Error(`Job ${cmd} does not exist`);
    } else if (relayUrl && escrow === known[0]) hashes = await txHashesFromRelay(relayUrl, escrow, id);
    else throw new Error('For an earlier contract, pass the job\'s transactions with --tx <hash>,<hash>,…');
    const r = await buildReceipt({ publicClient, network, escrow, token }, id, hashes);
    const text = csv || out?.endsWith('.csv') ? receiptCsv(r) : `${JSON.stringify(r, null, 2)}\n`;
    if (out) { writeFileSync(out, text); console.log(`✓ saved ${out} (job #${r.jobId}, ${r.status}, ${r.amount} USDC)`); } else process.stdout.write(text);
  }
} catch (e) { console.error(`✗ ${(e as Error).message}`); process.exit(1); }
