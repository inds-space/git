// How to connect MCP clients and agents.

import { useState } from "preact/hooks";
import { CopyButton, Segmented } from "./core";

export const ORIGIN = location.origin.includes("localhost") || location.origin.includes("127.0.0.1") ? "https://git.inds.space" : location.origin;

const CLIENTS = {
  claude: {
    label: "Claude Code",
    text: () => `claude mcp add --transport http inds-git ${ORIGIN}/mcp`,
    note: "Then run /mcp in Claude Code and sign in with your IND's Space account.",
  },
  codex: {
    label: "Codex",
    text: () => `# ~/.codex/config.toml\n[mcp_servers.inds-git]\nurl = "${ORIGIN}/mcp"`,
    note: "Then run codex mcp login inds-git to sign in with your IND's Space account.",
  },
  json: {
    label: "Other clients",
    text: () => JSON.stringify({ mcpServers: { "inds-git": { type: "http", url: `${ORIGIN}/mcp` } } }, null, 2),
    note: "Any client that supports Streamable HTTP and OAuth works. Without OAuth, send a Git token as a Bearer token.",
  },
  token: {
    label: "Bearer token",
    text: () => `curl -s ${ORIGIN}/mcp \\\n  -H "Authorization: Bearer $INDS_GIT_TOKEN" \\\n  -H "content-type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    note: "Personal Git tokens and agent task credentials work as Bearer tokens.",
  },
} as const;

export function McpSetup() {
  const [client, setClient] = useState<keyof typeof CLIENTS>("claude");
  const entry = CLIENTS[client];
  const text = entry.text();
  return (
    <div class="stack-sm">
      <Segmented label="Client" value={client} onChange={setClient} options={Object.entries(CLIENTS).map(([value, item]) => ({ value: value as keyof typeof CLIENTS, label: item.label }))} />
      <pre class="code-block">{text}<CopyButton text={text} /></pre>
      <p class="muted small">{entry.note}</p>
    </div>
  );
}
