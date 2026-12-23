#!/usr/bin/env node
import { loadGatewayConfig, parseCliArgs } from "./config.js";
import { runStdioServer } from "./server.js";

const VERSION = "0.1.0";

const HELP_TEXT = `codemode-mcp v${VERSION} — Portable Code Mode MCP Gateway (@opencode/codemode)

Usage:
  codemode-mcp [options]

Config sources:
  -c, --config <path>            Gateway config JSON/JSONC (auto-detects native, opencode.json, or mcpServers)
      --from-opencode <path>     Import downstream servers from an opencode.json / opencode.jsonc file
      --from-mcp <path>          Import downstream servers from a standard { mcpServers } JSON file
      --server <name>            Include only the named downstream server (repeatable)
      --exclude-server <name>    Exclude the named downstream server (repeatable)

Guardrails & limits:
      --read-only                Require annotations.readOnlyHint: true on downstream MCP tools
      --timeout-ms <ms>          Per-execute wall-clock timeout in milliseconds (default: 60000)
      --max-tool-calls <n>       Maximum inner tool calls per execute run (default: 50)
      --max-output-bytes <n>     Maximum retained UTF-8 output bytes (default: 262144)
      --eager                    Connect and discover all downstream MCP servers at startup
      --disable-if-env <VAR>     Expose 0 tools when env var is truthy (repeatable; defaults include CODEMODE_MCP_DISABLED, OPENCODE_ACP_CODEMODE_BRIDGE)
      --enable-if-env <VAR>      Expose tools only if all named env vars are truthy (repeatable; opt-outs still win)

Optional sandbox capabilities (all disabled by default):
      --fs-readonly              Expose read-only tools.fs.{read,glob,grep} with root jail + .env denylist
      --root <dir>               Allowed workspace root for --fs-readonly (repeatable; defaults to MCP roots or cwd)
      --fetch-allow <host>       Enable gated fetch() for an allowed host or "*.domain.tld" (repeatable)
      --fetch-allow-localhost <host:port>
                                 Explicitly allow a local dev server for fetch() (e.g. 127.0.0.1:3000)

Other:
  -h, --help                     Show this help text
  -v, --version                  Print version

Environment:
  CODEMODE_MCP_CONFIG            Default path for --config when the flag is omitted
`;

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (cli.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const config = await loadGatewayConfig(cli);
  await runStdioServer(config);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[codemode-mcp] Fatal: ${message}\n`);
  process.exit(1);
});
