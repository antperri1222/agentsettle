// Codex approval settings for the AgentSettle MCP server, in ~/.codex/config.toml.
//
// For custom MCP servers Codex supports default_tools_approval_mode = auto | prompt | approve, plus per-tool
// `approval_mode` overrides ("writes" exists only for Codex's built-in app connectors, and older builds reject it).
// So: ask before every tool by default, and pre-approve only the read-only ones. That gives "ask before anything that
// sends a transaction" on every Codex version.

export const PROVIDER_READ_ONLY_TOOLS = ['agentsettle_whoami', 'agentsettle_list_jobs', 'agentsettle_get_job', 'agentsettle_tx_status'];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

/** Returns the config with AgentSettle's approval settings applied (idempotent). Unchanged if the server isn't registered. */
export function withAgentSettleApprovals(toml: string, server: string, readOnlyTools: string[]): string {
  const nl = toml.includes('\r\n') ? '\r\n' : '\n';
  const header = new RegExp(`^\\[mcp_servers\\.${esc(server)}\\][ \\t]*\\r?\\n`, 'm');
  const m = header.exec(toml);
  if (!m) return toml;
  const start = m.index + m[0].length;
  const rest = toml.slice(start);
  const next = new RegExp(`^\\[(?!mcp_servers\\.${esc(server)}\\.)`, 'm').exec(rest); // next table that isn't ours
  let own = rest.slice(0, next ? next.index : rest.length);
  const after = rest.slice(own.length);
  own = own.replace(/^[ \t]*default_tools_approval_mode[ \t]*=.*\r?\n?/gm, '');
  const add = ['default_tools_approval_mode = "prompt"'];
  if (!/^[ \t]*startup_timeout_sec[ \t]*=/m.test(own)) add.push('startup_timeout_sec = 30');
  let out = toml.slice(0, start) + add.join(nl) + nl + own + after;
  for (const tool of readOnlyTools) {
    const t = `[mcp_servers.${server}.tools.${tool}]`;
    if (out.includes(t)) continue;
    if (!out.endsWith(nl)) out += nl;
    out += `${nl}${t}${nl}approval_mode = "approve"${nl}`;
  }
  return out;
}
