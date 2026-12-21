# codemode-mcp

A portable stdio MCP gateway that brings OpenCode-style programmatic tool calling (`execute` + `search(...)` in a confined JS runtime powered by [`@opencode/codemode`](https://www.npmjs.com/package/@opencode/codemode)) to Google Antigravity (`agy`) and any other MCP-capable client.

## Why

- **Multi-step tool calls in one turn:** Run JS scripts that call downstream MCP tools sequentially or in parallel (`Promise.allSettled`), filter or join results in memory, and return only the final summary.
- **Lazy downstream connections:** Configured downstream MCP servers are not spawned at gateway startup. Only the namespaces referenced by an `execute` script (or all configured servers on an unscoped `search()`) are connected on demand.
- **Inner-call guardrails:** Client-side hooks only see the outer `execute` call. `codemode-mcp` enforces per-server allowlists/denylists, optional read-only mode, `timeoutMs`, `maxToolCalls`, and `maxOutputBytes` inside `@opencode/codemode`'s `hooks.tool.before` before any downstream MCP server is touched.
- **Opt-in read-only workspace inspection (`--fs-readonly`):** Exposes `tools.fs.glob`, `tools.fs.grep`, and `tools.fs.read` with strict root-jail + `realpath` symlink checks and a default `.env` secret denylist (`.env.example` allowed). Never exposes writes or shell commands.
- **Opt-in gated `fetch()` (`--fetch-allow <host>`):** Off by default. When enabled, requires explicit host allowlists, defaults to `GET`/`HEAD`, blocks private/loopback/Tailscale/metadata IPs after DNS resolution and across redirects, and caps per-run requests, timeouts, and response bytes.
- **ACP visibility & coexistence:** Emits MCP `notifications/progress` per inner call (e.g. `[1] insights.list_devices ok 140ms`) when `_meta.progressToken` is present, returns structured inner `toolCalls` (`{ name, status, durationMs }`), and exposes zero tools when `CODEMODE_MCP_DISABLED=1`, `OPENCODE_ACP_CODEMODE_BRIDGE=1`, or a custom `--disable-if-env <VAR>` variable is set so host ACP bridges never see a duplicate `execute` tool.

## Quick start

### Run directly from GitHub

```bash
bunx github:bigFin/codemode-mcp --config /path/to/servers.json
# or with Node 22+:
npx github:bigFin/codemode-mcp --config /path/to/servers.json
```

### Wire into Google Antigravity (`~/.gemini/config/mcp_config.json`)

Mark `execute` eager so Antigravity loads the Code Mode tool description immediately without an extra schema read:

```json
{
  "mcpServers": {
    "codemode": {
      "command": "codemode-mcp",
      "args": ["--config", "/path/to/codemode.json"],
      "tools": {
        "execute": { "eager": true }
      }
    }
  }
}
```

### Reuse an existing `opencode.json` or `mcp_config.json`

You can point `--config` directly at an `opencode.json` / `opencode.jsonc` or standard `{ "mcpServers": ... }` file, or layer policy rules on top using a native gateway config:

```json
{
  "imports": {
    "opencode": "/path/to/opencode.json"
  },
  "servers": {
    "insights": {
      "disabledTools": ["delete_*", "*_mutate"],
      "readOnly": true
    }
  },
  "limits": {
    "timeoutMs": 60000,
    "maxToolCalls": 50,
    "maxOutputBytes": 262144
  },
  "fs": {
    "enabled": false
  },
  "fetch": {
    "enabled": false
  }
}
```

Or pass flags directly:

```bash
codemode-mcp --from-opencode ~/.config/opencode/opencode.json --exclude-server browse --fs-readonly --root ~/projects/app
```

### Nix flake

Add `github:bigFin/codemode-mcp` as a flake input and install `codemode-mcp.packages.${system}.default` (provides both `codemode-mcp` and `agy-codemode-mcp`).

```bash
nix run github:bigFin/codemode-mcp -- --help
```

## Development

```bash
bun install
bun run typecheck
bun run build
bun test
```

## License

MIT
