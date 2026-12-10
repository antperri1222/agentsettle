import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FORBIDDEN_CHAIN_IDS, NETWORKS, getNetwork } from '../../sdk/networks.ts';
import { canonicalTerms, clientRefFromKey, formatUsdcUnits, hashTerms, parseUsdcUnits, type TaskTermsV1 } from '../../sdk/terms.ts';

const base: TaskTermsV1 = {
  version: 'agentsettle.terms.v1', chainId: 84532, escrow: '0xAbC0000000000000000000000000000000000001',
  provider: '0xDEF0000000000000000000000000000000000002', amountUnits: '5000000', deadline: 1_800_000_000,
  description: 'Research brief', acceptanceCriteria: ['a', 'b'],
};

test('no mainnet network is registered and lookups refuse unknown networks', () => {
  for (const n of Object.values(NETWORKS)) {
    assert.equal(n.isTestnet, true);
    assert.ok(!FORBIDDEN_CHAIN_IDS.has(n.chainId));
  }
  assert.throws(() => getNetwork('base'), /unsupported/i);
  assert.throws(() => getNetwork('mainnet'), /unsupported/i);
  assert.equal(NETWORKS['base-sepolia'].chainId, 84532);
  assert.equal(NETWORKS['base-sepolia'].usdcAddress, '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
  assert.equal(NETWORKS['base-sepolia'].allowsDevKeys, false);
});

test('terms hashing is canonical: key order and address case do not matter', () => {
  const reordered = Object.fromEntries(Object.entries(base).reverse()) as unknown as TaskTermsV1;
  assert.equal(hashTerms(reordered), hashTerms(base));
  assert.equal(hashTerms({ ...base, provider: base.provider.toLowerCase() }), hashTerms(base));
  assert.notEqual(hashTerms({ ...base, amountUnits: '5000001' }), hashTerms(base));
  assert.ok(!/[:,] /.test(canonicalTerms(base)), 'no structural whitespace');
});

test('terms reject floats and non-integer amounts', () => {
  assert.throws(() => hashTerms({ ...base, amountUnits: '5.0' }), /base-unit/);
  assert.throws(() => hashTerms({ ...base, deadline: 1.5 }), /safe integers/);
});

test('USDC parsing is exact integer math', () => {
  assert.equal(parseUsdcUnits('4.975'), 4_975_000n);
  assert.equal(parseUsdcUnits('0.000001'), 1n);
  assert.equal(formatUsdcUnits(25_000n), '0.025');
  for (const bad of ['1e3', '0.1234567', '-1', '0', '01', '', ' 1']) assert.throws(() => parseUsdcUnits(bad));
});

test('clientRef is deterministic and validates keys', () => {
  assert.equal(clientRefFromKey('order-12345'), clientRefFromKey('order-12345'));
  assert.notEqual(clientRefFromKey('order-12345'), clientRefFromKey('order-12346'));
  assert.throws(() => clientRefFromKey('short'));
});

test('keystore: encrypt → decrypt round-trips; wrong password is rejected', async () => {
  const { encryptKeystoreJson, decryptKeystoreJson } = await import('../../sdk/keystore.ts');
  const key = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
  const json = encryptKeystoreJson(key, 'correct horse');
  assert.equal(JSON.parse(json).address, '70997970c51812dc3a010c7d01b50e0d17dc79c8');
  assert.equal(decryptKeystoreJson(json, 'correct horse'), key);
  assert.throws(() => decryptKeystoreJson(json, 'wrong'), /Wrong keystore password/);
});

test('network errors name the host and cause instead of a bare "fetch failed"', async () => {
  const { describeNetworkError } = await import('../../sdk/net.ts');
  const e = new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error (attempted addresses: 2606:4700::1, timeout: 10000ms)'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
  const msg = describeNetworkError(e, 'https://agentsettle-production.up.railway.app/v1/blobs/0xabc');
  assert.match(msg!, /Could not reach agentsettle-production\.up\.railway\.app \(UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error/);
  assert.match(msg!, /nothing on-chain changed unless a transaction hash was returned/);
  assert.equal(describeNetworkError(new Error('execution reverted: InvalidState')), null, 'contract errors are not network errors');

  const { RelayClient, RelayError } = await import('../../sdk/relay.ts');
  const { privateKeyToAccount } = await import('viem/accounts');
  const rc = new RelayClient({ url: 'http://127.0.0.1:39871', account: privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'), chainId: 31337, escrow: '0x0000000000000000000000000000000000000001' });
  await assert.rejects(rc.put('hello'), (err: unknown) => err instanceof RelayError && /Could not reach 127\.0\.0\.1:39871 \(ECONNREFUSED/.test((err as Error).message));
});

test('textStats counts words, characters, lines and paragraphs exactly', async () => {
  const { textStats } = await import('../../sdk/text-stats.ts');
  const t = textStats('# Title\n\nDon\'t stop — e-mail me.\nSecond line 42 🚀\n\n\nLast para.\n');
  assert.equal(t.words, 10, 'headings marks, dashes and emoji alone are not words');
  assert.equal(t.lines, 7);
  assert.equal(t.non_empty_lines, 4);
  assert.equal(t.paragraphs, 3);
  assert.equal(textStats('🚀').characters, 1);
  assert.equal(textStats('🚀').bytes_utf8, 4);
  assert.equal(textStats('').words, 0);
  assert.equal(textStats('').lines, 0);
  assert.equal(textStats('a\r\nb').lines, 2);
  assert.equal(textStats('one two  three\tfour').words, 4);
  assert.equal(textStats('  ').characters_excluding_whitespace, 0);
});

test('Codex config: prompt by default, read-only tools pre-approved, old "writes" replaced, idempotent, CRLF kept', async () => {
  const { withAgentSettleApprovals } = await import('../../scripts/codex-config.ts');
  const tools = ['agentsettle_whoami', 'agentsettle_get_job'];
  const base = '[mcp_servers.agentsettle-provider]\ncommand = "node"\ndefault_tools_approval_mode = "writes"\n\n[mcp_servers.agentsettle-provider.env]\nAGENTSETTLE_ROLE = "provider"\n\n[mcp_servers.other]\ncommand = "x"\n';
  const out = withAgentSettleApprovals(base, 'agentsettle-provider', tools);
  assert.ok(!out.includes('"writes"'));
  assert.equal(out.match(/default_tools_approval_mode/g)!.length, 1);
  assert.match(out, /\[mcp_servers\.agentsettle-provider\]\ndefault_tools_approval_mode = "prompt"\nstartup_timeout_sec = 30\ncommand = "node"/);
  assert.match(out, /\[mcp_servers\.agentsettle-provider\.tools\.agentsettle_whoami\]\napproval_mode = "approve"/);
  assert.match(out, /\[mcp_servers\.other\]\ncommand = "x"/, 'other servers untouched');
  assert.equal(withAgentSettleApprovals(out, 'agentsettle-provider', tools), out, 'idempotent');
  assert.equal(withAgentSettleApprovals('[mcp_servers.x]\n', 'agentsettle-provider', tools), '[mcp_servers.x]\n', 'not registered: unchanged');
  const crlf = withAgentSettleApprovals(base.replace(/\n/g, '\r\n'), 'agentsettle-provider', tools);
  assert.ok(!/[^\r]\n/.test(crlf), 'Windows line endings preserved');
});
