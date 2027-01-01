// Owner (human) controls for the buyer agent's budget. These are deliberately NOT available to the AI agent.
//
//   npm run owner -- status
//   npm run owner -- approve <usdc>                      exact USDC allowance the agent can draw on
//   npm run owner -- policy <perJobUsdc> <dailyUsdc> <days>
//   npm run owner -- allow <providerAddress> [more…]     add one or more providers to the agent's allowlist
//   npm run owner -- disallow <providerAddress> [more…]
//   npm run owner -- allow-marketplace <address> <maxPercent>   let the agent agree to a marketplace commission (v7; max 30)
//   npm run owner -- disallow-marketplace <address>
//   npm run owner -- allow-arbiter <arbiterAddress>      let the agent name this arbiter on its jobs (v2 contracts)
//   npm run owner -- disallow-arbiter <arbiterAddress>
//   npm run owner -- revoke                              stop the agent from funding new jobs immediately
//   npm run owner -- approver <address|me|off>           who must approve what the agent buys (see npm run approver)
//   npm run owner -- stop                                emergency: revoke the agent AND set the USDC allowance to zero
//   npm run owner -- setup <usdc> <perJob> <daily> <days>   one unlock: allowance, policy, own provider agent, default arbiter
//   npm run owner -- onboard <providerAddress> [eth]     allowlist a new provider and top up its gas (default 0.0001 ETH)
//   npm run owner -- review-period <hours>               how long you have to review deliveries on new jobs (v5; 1–720, default 72)
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, formatEther, getAddress, http, isAddress, parseEther, type Address, type Chain, type PublicClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { agentEscrowAbi } from '../sdk/artifacts.ts';
import { AgentSettleClient, AgentSettleError } from '../sdk/client.ts';
import { loadKeystoreAccount } from '../sdk/keystore.ts';
import { devAccount, localChain } from '../sdk/local.ts';
import { getNetwork } from '../sdk/networks.ts';
import { formatUsdcUnits, parseUsdcUnits } from '../sdk/terms.ts';
import { assertEnvMatchesFile } from '../sdk/env-guard.ts';
import { preferWorkingIpFamily } from '../sdk/net.ts';
preferWorkingIpFamily();

try { assertEnvMatchesFile(new URL('../.env', import.meta.url).pathname); } catch (e) { console.error(`✗ ${(e as Error).message}`); process.exit(1); }
const [cmd, ...args] = process.argv.slice(2);
const LOCAL_FILE = process.env.AGENTSETTLE_LOCAL_FILE || new URL('../.agentsettle/local.json', import.meta.url);
const network = getNetwork(process.env.AGENTSETTLE_NETWORK || 'anvil');
let chain: Chain, rpcUrl: string, escrow: Address, token: Address | undefined, owner: Address, agent: Address;
if (network.name === 'anvil') {
  const d = JSON.parse(readFileSync(LOCAL_FILE, 'utf8'));
  rpcUrl = d.rpcUrl; chain = localChain(rpcUrl); escrow = d.escrow; token = d.token; owner = d.roles.owner; agent = d.roles.buyerAgent;
} else {
  rpcUrl = process.env.BASE_SEPOLIA_RPC_URL || network.defaultRpcUrl; chain = baseSepolia;
  escrow = getAddress(process.env.ESCROW_ADDRESS!); owner = getAddress(process.env.OWNER_ADDRESS!); agent = getAddress(process.env.BUYER_AGENT_ADDRESS!);
}
const pub = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;

async function status() {
  const c = await AgentSettleClient.connect({ network, publicClient: pub, escrowAddress: escrow, expectedTokenAddress: token });
  const now = (await pub.getBlock()).timestamp;
  const [perJob, daily, expires, active] = await pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName: 'policies', args: [owner, agent] });
  const spent = await pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName: 'spentPerDay', args: [owner, agent, now / 86400n] });
  console.log(`${network.label} · escrow ${escrow}`);
  console.log(`owner ${owner}: ${formatUsdcUnits(await c.tokenBalance(owner))} USDC, allowance to escrow ${formatUsdcUnits(await c.allowance(owner))}`);
  const review = await c.reviewPeriodOf(owner).catch(() => null); // null on contracts before v5
  if (review !== null) console.log(`review period for new jobs: ${Number(review) / 3600} hours (after a delivery, approve or dispute within this time, or the provider can release the payment)`);
  console.log(`buyer agent ${agent}: policy ${active && now < expires ? 'ACTIVE' : 'INACTIVE'} · $${formatUsdcUnits(perJob)}/job · $${formatUsdcUnits(daily)}/day · spent today $${formatUsdcUnits(spent)} · expires ${expires ? new Date(Number(expires) * 1000).toLocaleString() : '—'}`);
  if (c.contractVersion >= 8) {
    const who = await c.agentApprover(owner, agent);
    console.log(`payments for the agent's new jobs are approved by: ${who ? `${who}${who === owner ? ' (you)' : ''} only` : 'the agent itself, or you'}`);
  }
  if (process.env.PROVIDER_AGENT_ADDRESS || network.name === 'anvil') {
    const p = network.name === 'anvil' ? JSON.parse(readFileSync(LOCAL_FILE, 'utf8')).roles.providerAgent : process.env.PROVIDER_AGENT_ADDRESS!;
    const ok = await pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName: 'providerAllowed', args: [owner, agent, getAddress(p)] });
    console.log(`provider agent ${p}: ${ok ? 'allowlisted' : 'NOT allowlisted'}`);
  }
  const arb = network.name === 'anvil' ? JSON.parse(readFileSync(LOCAL_FILE, 'utf8')).roles.arbiter : (process.env.AGENTSETTLE_DEFAULT_ARBITER || process.env.ARBITER_ADDRESS);
  if (arb && isAddress(arb)) {
    const ok = await pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName: 'arbiterAllowed', args: [owner, agent, getAddress(arb)] });
    console.log(`default arbiter ${getAddress(arb)}: ${ok ? 'allowlisted' : 'NOT allowlisted (run: npm run owner -- allow-arbiter ' + getAddress(arb) + ')'}`);
  }
}

async function signerParts() {
  const account = network.name === 'anvil' ? devAccount('owner') : loadKeystoreAccount('agentsettle-owner');
  if (account.address !== owner) throw new Error(`Owner keystore is ${account.address}, but OWNER_ADDRESS is ${owner}`);
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const client = await AgentSettleClient.connect({ network, publicClient: pub, escrowAddress: escrow, expectedTokenAddress: token, wallet });
  return { client, wallet };
}
async function signer() { return (await signerParts()).client; }

/** Lets a new provider (e.g. a developer who ran `npm run join`) be hired by the buyer agent, and gives it gas money. */
async function onboard(provider: Address, ethTarget: string) {
  const target = parseEther(ethTarget);
  if (target > parseEther('0.01')) throw new Error('Refusing to send more than 0.01 ETH; testnet fees are tiny.');
  if (provider === owner || provider === agent) throw new Error('That is the owner or buyer agent, not a provider.');
  const { client, wallet } = await signerParts();
  const allowed = await pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName: 'providerAllowed', args: [owner, agent, provider] });
  if (allowed) console.log(`✓ ${provider} is already allowlisted`);
  else { show(await client.setProviderAllowed(agent, provider, true)); console.log(`✓ allowlisted ${provider} for buyer agent ${agent}`); }
  const bal = await pub.getBalance({ address: provider });
  if (bal >= target) { console.log(`✓ provider already has ${formatEther(bal)} ETH for fees`); return; }
  const value = target - bal;
  const mine = await pub.getBalance({ address: owner });
  if (mine < value + parseEther('0.00002')) {
    const affordable = mine - parseEther('0.00002');
    const smaller = affordable > parseEther('0.00003') ? (Number(formatEther(affordable)) * 0.9).toFixed(5) : null;
    throw new Error([
      `${provider} is allowlisted but NOT funded: the owner has only ${formatEther(mine)} ETH. Until it has gas, this provider cannot deliver.`,
      ...(smaller ? [`  Fix now with a smaller amount:  npm run owner -- onboard ${provider} ${smaller}`] : []),
      `  Or top up the owner wallet ${owner} at https://portal.cdp.coinbase.com/products/faucet (Base Sepolia, ETH), then run onboard again.`,
    ].join('\n'));
  }
  const hash = await wallet.sendTransaction({ to: provider, value, chain, account: wallet.account! });
  const r = await pub.waitForTransactionReceipt({ hash, confirmations: network.confirmations });
  if (r.status !== 'success') throw new Error(`ETH transfer reverted: ${hash}`);
  console.log(`✓ sent ${formatEther(value)} ETH for fees (now ${formatEther(target)}) ${network.explorerUrl ? `${network.explorerUrl}/tx/${hash}` : hash}`);
}

const addr = (s: string | undefined) => { if (!s || !isAddress(s)) throw new Error('Expected a 0x address'); return getAddress(s); };
const show = (r: { hash: string; explorerUrl: string | null }) => console.log(`✓ confirmed ${r.explorerUrl ?? r.hash}`);

try {
  switch (cmd) {
    case 'status': await status(); break;
    case 'approve': show(await (await signer()).approveSpend(parseUsdcUnits(args[0]))); await status(); break;
    case 'policy': {
      const [perJob, daily, days] = args;
      if (!perJob || !daily || !days || !/^\d+$/.test(days)) throw new Error('Usage: policy <perJobUsdc> <dailyUsdc> <days>');
      const now = (await pub.getBlock()).timestamp;
      show(await (await signer()).setPolicy(agent, parseUsdcUnits(perJob), parseUsdcUnits(daily), now + BigInt(days) * 86_400n));
      await status(); break;
    }
    case 'allow':
    case 'disallow': {
      const list = [...new Set((args.length ? args : [undefined]).map(addr))];
      const c = await signer();
      // One transaction for the whole list on v7; older contracts take one at a time.
      if (list.length > 1 && c.contractVersion >= 7) show(await c.setProvidersAllowed(agent, list, cmd === 'allow'));
      else for (const p of list) show(await c.setProviderAllowed(agent, p, cmd === 'allow'));
      console.log(`✓ ${cmd === 'allow' ? 'allowed' : 'removed'} ${list.length} provider${list.length === 1 ? '' : 's'}`);
      await status(); break;
    }
    case 'allow-marketplace':
    case 'disallow-marketplace': {
      const m = addr(args[0]);
      const pct = cmd === 'allow-marketplace' ? args[1] : '0';
      if (!/^\d{1,2}(\.\d{1,2})?$/.test(pct ?? '') || Number(pct) > 30 || (cmd === 'allow-marketplace' && Number(pct) === 0)) throw new Error('Usage: allow-marketplace <address> <maxPercent, above 0 and up to 30>');
      const c = await signer();
      if (c.contractVersion < 7) throw new Error(`This escrow contract is version ${c.contractVersion}; marketplace commissions need version 7`);
      show(await c.setMarketplaceAllowed(agent, m, Math.round(Number(pct) * 100)));
      console.log(cmd === 'allow-marketplace' ? `✓ the agent may agree to a commission of up to ${pct}% for ${m}` : `✓ ${m} can no longer be paid a commission on the agent's new jobs`);
      break;
    }
    case 'approver': {
      if (!args[0]) throw new Error('Usage: approver <address | me | off>');
      const who = args[0] === 'off' ? null : args[0] === 'me' ? owner : addr(args[0]);
      show(await (await signer()).setAgentApprover(agent, who));
      console.log(who ? `✓ from now on, only ${who}${who === owner ? ' (you)' : ''} can release payment for jobs the agent creates. Review them with: npm run approver` : '✓ the agent can approve its own jobs again (jobs already funded keep their approver)');
      await status(); break;
    }
    case 'revoke': show(await (await signer()).revokePolicy(agent)); await status(); break;
    case 'stop': {
      // Allowance first: it is what lets the contract take USDC from this wallet at all.
      const c = await signer();
      show(await c.revokeSpend()); console.log('✓ allowance is zero: the contract can take no more USDC from this wallet');
      show(await c.revokePolicy(agent)); console.log('✓ the agent can fund no new jobs');
      console.log('Jobs already funded are not affected; settle or refund each one (docs/EMERGENCY_PLAN.md). To start again: npm run owner -- setup …');
      await status(); break;
    }
    case 'allow-arbiter': show(await (await signer()).setArbiterAllowed(agent, addr(args[0]), true)); await status(); break;
    case 'disallow-arbiter': show(await (await signer()).setArbiterAllowed(agent, addr(args[0]), false)); await status(); break;
    case 'setup': {
      // Everything a fresh escrow deployment needs from the owner, signed after a single keystore unlock.
      const [usdc, perJob, daily, days] = args;
      if (!usdc || !perJob || !daily || !days || !/^\d+$/.test(days)) throw new Error('Usage: setup <usdcAllowance> <perJobUsdc> <dailyUsdc> <days>');
      const c = await signer();
      show(await c.approveSpend(parseUsdcUnits(usdc))); console.log(`✓ allowance ${usdc} USDC`);
      const now = (await pub.getBlock()).timestamp;
      show(await c.setPolicy(agent, parseUsdcUnits(perJob), parseUsdcUnits(daily), now + BigInt(days) * 86_400n)); console.log(`✓ policy $${perJob}/job, $${daily}/day, ${days} days`);
      const p = process.env.PROVIDER_AGENT_ADDRESS;
      if (p && isAddress(p)) { show(await c.setProviderAllowed(agent, getAddress(p), true)); console.log(`✓ allowlisted provider ${getAddress(p)}`); }
      const a = process.env.AGENTSETTLE_DEFAULT_ARBITER || process.env.ARBITER_ADDRESS;
      if (a && isAddress(a)) { show(await c.setArbiterAllowed(agent, getAddress(a), true)); console.log(`✓ allowlisted arbiter ${getAddress(a)}`); }
      await status(); break;
    }
    case 'onboard': await onboard(addr(args[0]), args[1] ?? '0.0001'); break;
    case 'review-period': {
      const hours = Number(args[0]);
      if (!/^\d+(\.\d+)?$/.test(args[0] ?? '') || hours < 1 || hours > 720) throw new Error('Usage: review-period <hours from 1 to 720>');
      show(await (await signer()).setReviewPeriod(Math.round(hours * 3600)));
      console.log(`✓ review period ${hours} hours for jobs funded from now on (existing jobs keep theirs)`);
      await status(); break;
    }
    default:
      console.log('Usage: npm run owner -- status | approve <usdc> | policy <perJob> <daily> <days> | allow <addr> [more…] | disallow <addr> [more…] | allow-marketplace <addr> <maxPercent> | disallow-marketplace <addr> | allow-arbiter <addr> | disallow-arbiter <addr> | approver <addr|me|off> | revoke | stop | setup <usdc> <perJob> <daily> <days> | onboard <addr> [eth] | review-period <hours>');
      process.exitCode = cmd ? 1 : 0;
  }
} catch (e) {
  console.error(`✗ ${e instanceof AgentSettleError ? e.code + ': ' : ''}${(e as Error).message}`);
  process.exitCode = 1;
}
