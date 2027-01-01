// Checks that the deployed escrow is exactly the contract in this repository. Read-only; needs no wallet or password.
//
//   npm run verify:deployment                 check the current contract in deployments/<network>.json
//   npm run verify:deployment -- <address>    check another address
//
// It runs this repo's constructor on the same chain with the contract's own settings (a simulated call, nothing is sent)
// and compares the resulting code byte for byte with what is deployed. The bytecode comes from sdk/artifacts.ts. To know
// that file matches the Solidity source at this commit, rebuild it first: npm run build:contracts, then git diff --stat
// must show no change.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, encodeDeployData, getAddress, http, isAddress, keccak256, type Address, type Chain, type PublicClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { agentEscrowAbi, agentEscrowBytecode } from '../sdk/artifacts.ts';
import { localChain } from '../sdk/local.ts';
import { getNetwork } from '../sdk/networks.ts';
import { preferWorkingIpFamily } from '../sdk/net.ts';
preferWorkingIpFamily();

try {
  const REPO = new URL('..', import.meta.url).pathname;
  const network = getNetwork(process.env.AGENTSETTLE_NETWORK || 'base-sepolia');
  const local = network.name === 'anvil';
  const d = JSON.parse(readFileSync(local ? process.env.AGENTSETTLE_LOCAL_FILE || join(REPO, '.agentsettle', 'local.json') : join(REPO, 'deployments', `${network.name}.json`), 'utf8'));
  const rpcUrl: string = local ? d.rpcUrl : process.env.BASE_SEPOLIA_RPC_URL || network.defaultRpcUrl;
  const pub = createPublicClient({ chain: (local ? localChain(rpcUrl) : baseSepolia) as Chain, transport: http(rpcUrl) }) as PublicClient;
  if (await pub.getChainId() !== network.chainId) throw new Error(`The RPC is not on ${network.label}`);
  const arg = process.argv[2] ?? d.escrow;
  if (!isAddress(arg)) throw new Error(`${arg} is not a valid address`);
  const escrow = getAddress(arg);

  const code = await pub.getCode({ address: escrow });
  if (!code || code === '0x') throw new Error(`There is no contract at ${escrow} on ${network.label}`);
  const read = <T>(functionName: string) => pub.readContract({ address: escrow, abi: agentEscrowAbi, functionName } as any) as Promise<T>;
  const [usdc, treasury, feeBps] = await Promise.all([read<Address>('usdc'), read<Address>('treasury'), read<number>('feeBps')])
    .catch(() => { throw new Error(`The contract at ${escrow} is not an AgentSettle escrow`); });
  const version = Number(await read<number>('VERSION').catch(() => 0));
  const ours = Number(/VERSION = (\d+);/.exec(readFileSync(join(REPO, 'contracts/src/AgentEscrow.sol'), 'utf8'))?.[1]);
  if (version !== ours) throw new Error(`The contract at ${escrow} is version ${version}, and this repository is at version ${ours}. To check it, first check out the commit it was deployed from.`);
  const { data: expected } = await pub.call({ data: encodeDeployData({ abi: agentEscrowAbi, bytecode: agentEscrowBytecode, args: [usdc, treasury, feeBps] }) });
  if (!expected || keccak256(expected) !== keccak256(code)) throw new Error(`The contract at ${escrow} is NOT the one in this repository at this commit`);
  const wantUsdc = local ? d.token : network.usdcAddress;
  if (wantUsdc && getAddress(wantUsdc) !== getAddress(usdc)) throw new Error(`The code matches, but it pays in ${usdc}, which is not the verified USDC`);
  console.log(`✓ ${escrow} on ${network.label} is exactly the contract in this repository`);
  console.log(`  code hash ${keccak256(code)} · USDC ${usdc} · fees go to ${treasury} · fee ${feeBps / 100}%`);
} catch (e) { console.error(`✗ ${(e as Error).message}`); process.exit(1); }
