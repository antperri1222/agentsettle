// Base Builder Codes (ERC-8021): every AgentSettle transaction carries the attribution suffix, and contracts ignore it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { AgentSettleClient } from '../../sdk/client.ts';
import { builderCodeSuffix } from '../../sdk/builder-code.ts';
import { deployLocal, devWallet, localPublicClient, startAnvil, type LocalDeployment } from '../../sdk/local.ts';
import { NETWORKS } from '../../sdk/networks.ts';
import { parseUsdcUnits } from '../../sdk/terms.ts';

let anvil: ChildProcess;
let d: LocalDeployment;

before(async () => {
  let rpcUrl: string;
  ({ proc: anvil, rpcUrl } = await startAnvil(20_000 + Math.floor(Math.random() * 20_000)));
  d = await deployLocal(rpcUrl);
});
after(() => anvil?.kill());

const connect = async (opts: { dataSuffix?: `0x${string}` | null }) => AgentSettleClient.connect({
  network: NETWORKS.anvil, publicClient: localPublicClient(d.rpcUrl), escrowAddress: d.escrow, expectedTokenAddress: d.token,
  wallet: await devWallet('owner', d.rpcUrl), ...opts,
});

test('suffix encodes the code per ERC-8021 and rejects malformed codes', () => {
  const s = builderCodeSuffix('bc_b7k3p9da')!;
  assert.match(s, /^0x[0-9a-f]+80218021$/, 'ends with the ERC-8021 marker');
  assert.ok(s.includes(Buffer.from('bc_b7k3p9da').toString('hex')), 'contains the code');
  assert.equal(builderCodeSuffix(''), undefined);
  assert.equal(builderCodeSuffix(undefined), undefined);
  assert.throws(() => builderCodeSuffix('not a code!'), /doesn't look like a Builder Code/);
});

test('transactions carry the suffix and still execute normally', async () => {
  const suffix = builderCodeSuffix('bc_test123')!;
  const owner = await connect({ dataSuffix: suffix });
  const r = await owner.approveSpend(parseUsdcUnits('3'));
  const tx = await localPublicClient(d.rpcUrl).getTransaction({ hash: r.hash });
  assert.ok(tx.input.endsWith(suffix.slice(2)), 'calldata ends with the attribution suffix');
  const allowance = await localPublicClient(d.rpcUrl).readContract({
    address: d.token, abi: [{ type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] }],
    functionName: 'allowance', args: [d.roles.owner, d.escrow],
  });
  assert.equal(allowance, parseUsdcUnits('3'), 'the contract ignored the trailing bytes');
});

test('BASE_BUILDER_CODE is picked up by default; null opts out', async () => {
  process.env.BASE_BUILDER_CODE = 'bc_fromenv';
  try {
    const withEnv = await (await connect({})).approveSpend(parseUsdcUnits('1'));
    const optedOut = await (await connect({ dataSuffix: null })).approveSpend(parseUsdcUnits('2'));
    const pc = localPublicClient(d.rpcUrl);
    assert.ok((await pc.getTransaction({ hash: withEnv.hash })).input.endsWith(builderCodeSuffix('bc_fromenv')!.slice(2)));
    assert.ok(!(await pc.getTransaction({ hash: optedOut.hash })).input.endsWith('80218021'));
  } finally { delete process.env.BASE_BUILDER_CODE; }
});
