import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  analyzeRequiredServers,
  CodeModeGateway,
  DEFAULT_CATALOG_CONFIG,
  DEFAULT_DISABLE_IF_ENV,
  DEFAULT_FETCH_CONFIG,
  DEFAULT_FS_CONFIG,
  DEFAULT_LIMITS,
  isBlockedIp,
  loadGatewayConfig,
  type GatewayConfig,
} from "../src/index.js";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const MOCK_SERVER_SCRIPT = path.join(REPO_ROOT, "test", "mock-mcp-server.ts");
const DIST_CLI = path.join(REPO_ROOT, "dist", "cli.js");

function makeMockConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    servers: {
      mock: {
        transport: "stdio",
        command: process.execPath,
        args: ["run", MOCK_SERVER_SCRIPT],
        description: "In-repo mock MCP server",
      },
    },
    limits: { ...DEFAULT_LIMITS },
    readOnly: false,
    fs: { ...DEFAULT_FS_CONFIG },
    fetch: { ...DEFAULT_FETCH_CONFIG },
    catalog: { ...DEFAULT_CATALOG_CONFIG },
    disableIfEnv: [...DEFAULT_DISABLE_IF_ENV],
    ...overrides,
  };
}

let tempDir: string;

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "codemode-mcp-test-"));
});

afterAll(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

describe("Code Mode execution & MCP bridging", () => {
  test("chains two downstream MCP calls with Promise.allSettled in a single execute script", async () => {
    const gateway = new CodeModeGateway(makeMockConfig());
    try {
      const { result, connectionErrors } = await gateway.execute(`
        const items = await tools.mock.list_items({ status: "active" });
        const lookups = await Promise.allSettled(
          items.map((item) => tools.mock.get_item({ id: item.id }))
        );
        const details = lookups
          .filter((r) => r.status === "fulfilled")
          .map((r) => r.value);
        return {
          count: details.length,
          names: details.map((d) => d.name),
          totalPriority: details.reduce((sum, d) => sum + d.priority, 0),
        };
      `);

      expect(connectionErrors).toEqual({});
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.message);

      expect(result.value).toEqual({
        count: 2,
        names: ["Alpha", "Gamma"],
        totalPriority: 4,
      });
      expect(result.toolCalls.map((c) => c.name)).toEqual([
        "mock.list_items",
        "mock.get_item",
        "mock.get_item",
      ]);
    } finally {
      await gateway.close();
    }
  });

  test("search(...) returns exact callable paths and TypeScript signatures", async () => {
    const gateway = new CodeModeGateway(makeMockConfig());
    try {
      const { result } = await gateway.execute(`
        const found = search({ namespace: "mock" });
        return found.items.map((item) => ({ path: item.path, signature: item.signature }));
      `);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.message);

      const items = result.value as Array<{ path: string; signature: string }>;
      expect(items.some((i) => i.path === "tools.mock.list_items")).toBe(true);
      expect(items.some((i) => i.path === "tools.mock.get_item" && i.signature.includes("id: string"))).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  test("lazy connection does not spawn unreferenced downstream MCP servers", async () => {
    const unusedMarker = path.join(tempDir, "unused-server-spawned.txt");
    const usedMarker = path.join(tempDir, "used-server-spawned.txt");

    const config = makeMockConfig({
      servers: {
        mock: {
          transport: "stdio",
          command: process.execPath,
          args: ["run", MOCK_SERVER_SCRIPT],
          env: { MOCK_SPAWN_MARKER: usedMarker },
        },
        unused: {
          transport: "stdio",
          command: process.execPath,
          args: ["run", MOCK_SERVER_SCRIPT],
          env: { MOCK_SPAWN_MARKER: unusedMarker },
        },
      },
    });

    const gateway = new CodeModeGateway(config);
    try {
      await gateway.warmup();
      // Neither server should spawn during warmup in lazy mode
      expect(existsSync(usedMarker)).toBe(false);
      expect(existsSync(unusedMarker)).toBe(false);

      const { result } = await gateway.execute(`return await tools.mock.list_items({});`);
      expect(result.ok).toBe(true);
      expect(existsSync(usedMarker)).toBe(true);
      expect(existsSync(unusedMarker)).toBe(false);
    } finally {
      await gateway.close();
    }
  });

  test("AST analyzer resolves targeted vs broad server demand", () => {
    const configured = new Set(["mock", "browse", "insights"]);
    const targeted = analyzeRequiredServers(`await tools.insights.query({});`, configured);
    expect(targeted.needAll).toBe(false);
    expect([...targeted.servers]).toEqual(["insights"]);

    const scopedSearch = analyzeRequiredServers(`return search({ namespace: "browse" });`, configured);
    expect(scopedSearch.needAll).toBe(false);
    expect([...scopedSearch.servers]).toEqual(["browse"]);

    const globalSearch = analyzeRequiredServers(`return search("query");`, configured);
    expect(globalSearch.needAll).toBe(true);
  });
  test("bridges a downstream Streamable HTTP MCP server with custom headers", async () => {
    let observedAuth: string | undefined;

    const httpServer = http.createServer(async (req, res) => {
      observedAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const parsedBody = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;

      const mcpServer = new Server(
        { name: "http-mock-mcp", version: "0.1.0" },
        { capabilities: { tools: {} } },
      );
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: "ping",
            description: "Echo a value over Streamable HTTP.",
            inputSchema: {
              type: "object",
              properties: { msg: { type: "string" } },
              required: ["msg"],
            },
            annotations: { readOnlyHint: true },
          },
        ],
      }));
      mcpServer.setRequestHandler(CallToolRequestSchema, async (callReq) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({ pong: (callReq.params.arguments as { msg: string }).msg }),
          },
        ],
      }));

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void mcpServer.close();
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind HTTP MCP test server");

    const gateway = new CodeModeGateway(
      makeMockConfig({
        servers: {
          remote: {
            transport: "http",
            url: `http://127.0.0.1:${address.port}/mcp`,
            headers: { Authorization: "Bearer test-token" },
          },
        },
      }),
    );

    try {
      const { result } = await gateway.execute(`return await tools.remote.ping({ msg: "hello-http" });`);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toEqual({ pong: "hello-http" });
      }
      expect(observedAuth).toBe("Bearer test-token");
    } finally {
      await gateway.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

describe("Policy guardrails, confinement, and execution limits", () => {
  test("disabledTools hides tool from search and blocks execution without invoking downstream server", async () => {
    const config = makeMockConfig({
      servers: {
        mock: {
          transport: "stdio",
          command: process.execPath,
          args: ["run", MOCK_SERVER_SCRIPT],
          disabledTools: ["delete_*"],
        },
      },
    });
    const gateway = new CodeModeGateway(config);
    try {
      const searchRes = await gateway.execute(`return search({ namespace: "mock" }).items.map((i) => i.path);`);
      expect(searchRes.result.ok).toBe(true);
      if (searchRes.result.ok) {
        expect(searchRes.result.value as string[]).not.toContain("tools.mock.delete_item");
      }

      const callRes = await gateway.execute(`return await tools.mock.delete_item({ id: "item-1" });`);
      expect(callRes.result.ok).toBe(false);

      const countsRes = await gateway.execute(`return await tools.mock.call_counts({});`);
      expect(countsRes.result.ok).toBe(true);
      if (countsRes.result.ok) {
        expect((countsRes.result.value as Record<string, number>).delete_item).toBeUndefined();
      }
    } finally {
      await gateway.close();
    }
  });

  test("hooks.tool.before blocks an exposed tool before touching the downstream MCP server", async () => {
    const deniedAudits: string[] = [];
    const gateway = new CodeModeGateway(makeMockConfig(), {
      beforeToolCall: (call) => {
        if (call.path === "mock.delete_item") {
          return { allowed: false, reason: "Denied by runtime policy hook" };
        }
        return { allowed: true };
      },
      onAudit: (event) => {
        if (!event.allowed) deniedAudits.push(event.tool);
      },
    });

    try {
      const blocked = await gateway.execute(`return await tools.mock.delete_item({ id: "item-1" });`);
      expect(blocked.result.ok).toBe(false);
      if (!blocked.result.ok) {
        expect(blocked.result.error.message).toContain("Denied by runtime policy hook");
      }
      expect(deniedAudits).toEqual(["mock.delete_item"]);

      // Confirm downstream server never received delete_item
      const counts = await gateway.execute(`return await tools.mock.call_counts({});`);
      expect(counts.result.ok).toBe(true);
      if (counts.result.ok) {
        expect((counts.result.value as Record<string, number>).delete_item).toBeUndefined();
      }
    } finally {
      await gateway.close();
    }
  });

  test("readOnly mode blocks tools without annotations.readOnlyHint: true", async () => {
    const gateway = new CodeModeGateway(makeMockConfig({ readOnly: true }));
    try {
      const res = await gateway.execute(`return search({ namespace: "mock" }).items.map((i) => i.path);`);
      expect(res.result.ok).toBe(true);
      if (res.result.ok) {
        const paths = res.result.value as string[];
        expect(paths).toContain("tools.mock.list_items");
        expect(paths).not.toContain("tools.mock.delete_item");
      }
    } finally {
      await gateway.close();
    }
  });

  test("confinement blocks process, timers, imports, and fetch (when disabled)", async () => {
    const gateway = new CodeModeGateway(makeMockConfig());
    try {
      expect(gateway.buildExecuteToolDescription()).toContain("`fetch` is disabled");

      const procRes = await gateway.execute(`return process.env;`);
      expect(procRes.result.ok).toBe(false);

      const timerRes = await gateway.execute(`return setTimeout(() => {}, 10);`);
      expect(timerRes.result.ok).toBe(false);

      const importRes = await gateway.execute(`import fs from "node:fs"; return fs;`);
      expect(importRes.result.ok).toBe(false);

      const fetchRes = await gateway.execute(`return await fetch("https://example.com");`);
      expect(fetchRes.result.ok).toBe(false);
    } finally {
      await gateway.close();
    }
  });

  test("enforces maxToolCalls and timeoutMs limits", async () => {
    const limitedCallsGateway = new CodeModeGateway(
      makeMockConfig({ limits: { ...DEFAULT_LIMITS, maxToolCalls: 2 } }),
    );
    try {
      const res = await limitedCallsGateway.execute(`
        await tools.mock.list_items({});
        await tools.mock.list_items({});
        await tools.mock.list_items({});
        return "unreachable";
      `);
      expect(res.result.ok).toBe(false);
      if (!res.result.ok) {
        expect(res.result.error.kind).toBe("ToolCallLimitExceeded");
      }
    } finally {
      await limitedCallsGateway.close();
    }

    const shortTimeoutGateway = new CodeModeGateway(
      makeMockConfig({ limits: { ...DEFAULT_LIMITS, timeoutMs: 120 } }),
    );
    try {
      const res = await shortTimeoutGateway.execute(`return await tools.mock.slow_op({ ms: 2000 });`);
      expect(res.result.ok).toBe(false);
      if (!res.result.ok) {
        expect(res.result.error.kind).toBe("TimeoutExceeded");
      }
    } finally {
      await shortTimeoutGateway.close();
    }
  });
});

describe("Opt-in read-only fs tools", () => {
  test("glob, grep, and read work inside root while blocking .env secrets and symlink escapes", async () => {
    const workspace = path.join(tempDir, "ws");
    const outside = path.join(tempDir, "outside");
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await mkdir(outside, { recursive: true });

    await writeFile(path.join(workspace, "src", "app.ts"), 'export const key = "alpha-token";\nexport const n = 42;\n');
    await writeFile(path.join(workspace, ".env"), "SECRET_KEY=super-secret-value\n");
    await writeFile(path.join(workspace, ".env.local"), "LOCAL_SECRET=hidden\n");
    await writeFile(path.join(workspace, ".env.example"), "SECRET_KEY=replace-me\n");
    await writeFile(path.join(outside, "secret.txt"), "OUTSIDE_DATA\n");
    await symlink(path.join(outside, "secret.txt"), path.join(workspace, "escape-link.txt"));

    const config = makeMockConfig({
      servers: {},
      fs: { ...DEFAULT_FS_CONFIG, enabled: true, roots: [workspace] },
    });
    const gateway = new CodeModeGateway(config);

    try {
      const happy = await gateway.execute(`
        const files = await tools.fs.glob({ pattern: "**/*" });
        const matches = await tools.fs.grep({ pattern: "SECRET_KEY|alpha-token" });
        const example = await tools.fs.read({ path: ".env.example" });
        return { files: files.files, matches: matches.matches, example: example.content.trim() };
      `);

      expect(happy.result.ok).toBe(true);
      if (!happy.result.ok) throw new Error(happy.result.error.message);

      const data = happy.result.value as {
        files: string[];
        matches: Array<{ file: string; line: number; text: string }>;
        example: string;
      };

      expect(data.files).toContain("src/app.ts");
      expect(data.files).toContain(".env.example");
      expect(data.files).not.toContain(".env");
      expect(data.files).not.toContain(".env.local");
      expect(data.files).not.toContain("escape-link.txt");
      expect(data.example).toBe("SECRET_KEY=replace-me");
      expect(data.matches.some((m) => m.file === ".env")).toBe(false);
      expect(data.matches.some((m) => m.file === "src/app.ts")).toBe(true);

      // Direct read of .env must fail
      const envRead = await gateway.execute(`return await tools.fs.read({ path: ".env" });`);
      expect(envRead.result.ok).toBe(false);

      // Direct read of .env.local must fail
      const envLocalRead = await gateway.execute(`return await tools.fs.read({ path: ".env.local" });`);
      expect(envLocalRead.result.ok).toBe(false);

      // Path traversal must fail
      const traversal = await gateway.execute(`return await tools.fs.read({ path: "../outside/secret.txt" });`);
      expect(traversal.result.ok).toBe(false);

      // Symlink escape must fail
      const symlinkRead = await gateway.execute(`return await tools.fs.read({ path: "escape-link.txt" });`);
      expect(symlinkRead.result.ok).toBe(false);
    } finally {
      await gateway.close();
    }
  });

  test("refuses filesystem root '/' in fs jail", async () => {
    const gateway = new CodeModeGateway(
      makeMockConfig({
        servers: {},
        fs: { ...DEFAULT_FS_CONFIG, enabled: true, roots: ["/"] },
      }),
    );
    try {
      const res = await gateway.execute(`return await tools.fs.read({ path: "etc/hosts" });`);
      expect(res.result.ok).toBe(false);
      if (!res.result.ok) {
        expect(res.result.error.message).toContain("Refusing to mount filesystem root");
      }
    } finally {
      await gateway.close();
    }
  });

  test("fs.glob prunes literal prefix and skips heavy dirs, fs.read slices oversized files, and execute description inlines fs signatures", async () => {
    const perfWs = path.join(tempDir, "ws-perf");
    await mkdir(path.join(perfWs, "infra", "nixos", "kitu", "gemini"), { recursive: true });
    await mkdir(path.join(perfWs, ".terraform", "providers"), { recursive: true });
    await mkdir(path.join(perfWs, "target", "debug"), { recursive: true });

    await writeFile(path.join(perfWs, "infra", "nixos", "kitu", "gemini", "hooks.json"), '{"ok":true}\n');
    await writeFile(path.join(perfWs, ".terraform", "providers", "huge.json"), '{"ignored":true}\n');
    await writeFile(path.join(perfWs, "target", "debug", "artifact.json"), '{"ignored":true}\n');

    // Create a file larger than maxFileBytes (512 bytes) to verify offset/limit slicing
    const bigLines = Array.from({ length: 100 }, (_, i) => `line-${String(i + 1).padStart(3, "0")}-${"x".repeat(20)}`);
    await writeFile(path.join(perfWs, "large.log"), bigLines.join("\n") + "\n");

    const gateway = new CodeModeGateway(
      makeMockConfig({
        servers: {},
        fs: { ...DEFAULT_FS_CONFIG, enabled: true, roots: [perfWs], maxFileBytes: 512 },
      }),
    );

    try {
      const desc = gateway.buildExecuteToolDescription();
      expect(desc).toContain("tools.fs.glob");
      expect(desc).toContain("tools.fs.grep");
      expect(desc).toContain("tools.fs.read");

      const res = await gateway.execute(`
        const prefixed = await tools.fs.glob({ pattern: "infra/nixos/kitu/gemini/*.json" });
        const byPath = await tools.fs.glob({ pattern: "*.json", path: "infra/nixos/kitu/gemini" });
        const allJson = await tools.fs.glob({ pattern: "**/*.json" });
        const slice = await tools.fs.read({ path: "large.log", offset: 10, limit: 3 });
        return {
          prefixed: prefixed.files,
          byPath: byPath.files,
          allJson: allJson.files,
          slice,
        };
      `);

      expect(res.result.ok).toBe(true);
      if (!res.result.ok) throw new Error(res.result.error.message);

      const val = res.result.value as {
        prefixed: string[];
        byPath: string[];
        allJson: string[];
        slice: { content: string; startLine: number; endLine: number; truncated: boolean };
      };
      expect(val.prefixed).toEqual(["infra/nixos/kitu/gemini/hooks.json"]);
      expect(val.byPath).toEqual(["infra/nixos/kitu/gemini/hooks.json"]);
      expect(val.allJson).toEqual(["infra/nixos/kitu/gemini/hooks.json"]);
      expect(val.slice.startLine).toBe(10);
      expect(val.slice.endLine).toBe(12);
      expect(val.slice.truncated).toBe(true);
      expect(val.slice.content.split("\n")[0]).toStartWith("line-010-");
      expect(val.slice.content.split("\n")[2]).toStartWith("line-012-");

      // Reading the full oversized file without offset/limit still fails cleanly
      const fullBig = await gateway.execute(`return await tools.fs.read({ path: "large.log" });`);
      expect(fullBig.result.ok).toBe(false);
    } finally {
      await gateway.close();
    }
  });
});

describe("Opt-in gated fetch extension", () => {
  test("SSRF IP classifier blocks loopback, RFC1918, Tailscale/CGNAT, IMDS, and IPv6 private ranges", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("10.0.0.5")).toBe(true);
    expect(isBlockedIp("172.16.0.1")).toBe(true);
    expect(isBlockedIp("192.168.1.1")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("100.64.0.1")).toBe(true);
    expect(isBlockedIp("100.127.255.254")).toBe(true);
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("fe80::1")).toBe(true);
    expect(isBlockedIp("fc00::1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:169.254.169.254")).toBe(true);

    expect(isBlockedIp("93.184.216.34")).toBe(false);
    expect(isBlockedIp("1.1.1.1")).toBe(false);
    expect(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  test("enforces allowlist, methods, maxResponseBytes, redirect validation, and maxRequests per run", async () => {
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, method: req.method }));
        return;
      }
      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(4096));
        return;
      }
      if (req.url === "/redirect-evil") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind local test HTTP server");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const gateway = new CodeModeGateway(
      makeMockConfig({
        servers: {},
        fetch: {
          ...DEFAULT_FETCH_CONFIG,
          enabled: true,
          allowHosts: ["allowed.example"],
          allowLocalhost: [`127.0.0.1:${address.port}`],
          allowMethods: ["GET", "HEAD"],
          maxRequests: 2,
          maxResponseBytes: 512,
        },
      }),
      {
        fetchDnsResolver: async (hostname) => {
          if (hostname === "allowed.example") return [{ address: "127.0.0.1", family: 4 }];
          return [{ address: "93.184.216.34", family: 4 }];
        },
      },
    );

    try {
      // Allowed localhost GET succeeds
      const okRes = await gateway.execute(`
        const r = await fetch("${baseUrl}/ok");
        return { status: r.status, body: await r.json() };
      `);
      expect(okRes.result.ok).toBe(true);
      if (okRes.result.ok) {
        expect(okRes.result.value).toEqual({ status: 200, body: { ok: true, method: "GET" } });
      }

      // POST blocked by default allowMethods
      const postRes = await gateway.execute(`
        return await fetch("${baseUrl}/ok", { method: "POST", body: "hi" });
      `);
      expect(postRes.result.ok).toBe(false);

      // Oversized body blocked by maxResponseBytes
      const bigRes = await gateway.execute(`return await fetch("${baseUrl}/big");`);
      expect(bigRes.result.ok).toBe(false);

      // Redirect to metadata IP blocked
      const redirRes = await gateway.execute(`return await fetch("${baseUrl}/redirect-evil");`);
      expect(redirRes.result.ok).toBe(false);

      // DNS rebinding / SSRF to private IP blocked even for an allowlisted hostname
      const ssrfRes = await gateway.execute(`return await fetch("http://allowed.example/test");`);
      expect(ssrfRes.result.ok).toBe(false);

      // Per-run maxRequests cap (2) blocks 3rd call
      const capRes = await gateway.execute(`
        await fetch("${baseUrl}/ok");
        await fetch("${baseUrl}/ok");
        await fetch("${baseUrl}/ok");
        return "unreachable";
      `);
      expect(capRes.result.ok).toBe(false);
      if (!capRes.result.ok) {
        expect(capRes.result.error.message).toContain("budget exceeded");
      }
    } finally {
      await gateway.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

describe("Config adapters", () => {
  test("imports opencode.json (flat and mcp.servers), expands {env:VAR}, and merges native policy", async () => {
    const opencodePath = path.join(tempDir, "opencode.jsonc");
    const nativePath = path.join(tempDir, "gateway.json");

    await writeFile(
      opencodePath,
      `{
        // OpenCode config with comments and trailing comma
        "mcp": {
          "disabled_srv": { "type": "local", "command": ["echo", "nope"], "enabled": false },
          "local_srv": { "type": "local", "command": ["my-mcp", "--flag"], "enabled": true },
          "remote_srv": {
            "type": "remote",
            "url": "https://example.internal/mcp",
            "headers": { "Authorization": "Bearer {env:TEST_API_TOKEN}" },
            "enabled": true,
          },
        }
      }`,
    );

    await writeFile(
      nativePath,
      JSON.stringify({
        imports: { opencode: "./opencode.jsonc" },
        servers: {
          local_srv: {
            disabledTools: ["delete_*"],
            readOnly: true,
          },
        },
        limits: { maxToolCalls: 12 },
      }),
    );

    const cfg = await loadGatewayConfig({ configPath: nativePath }, { TEST_API_TOKEN: "secret-123" });
    expect(Object.keys(cfg.servers).sort()).toEqual(["local_srv", "remote_srv"]);
    expect(cfg.servers.local_srv).toMatchObject({
      transport: "stdio",
      command: "my-mcp",
      args: ["--flag"],
      disabledTools: ["delete_*"],
      readOnly: true,
    });
    expect(cfg.servers.remote_srv).toMatchObject({
      transport: "http",
      url: "https://example.internal/mcp",
      headers: { Authorization: "Bearer secret-123" },
    });
    expect(cfg.limits.maxToolCalls).toBe(12);
  });

  test("imports standard mcpServers JSON and skips self-recursion entries", async () => {
    const mcpPath = path.join(tempDir, "mcp_config.json");
    await writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          codemode: { command: "codemode-mcp", args: ["--config", mcpPath] },
          browse: { command: "browse-mcp", args: [] },
        },
      }),
    );

    const cfg = await loadGatewayConfig({ configPath: mcpPath });
    expect(Object.keys(cfg.servers)).toEqual(["browse"]);
  });
});

describe("Built dist/cli.js stdio MCP end-to-end", () => {
  test("works over stdio MCP under Node and executes a chained script", async () => {
    const cfgPath = path.join(tempDir, "e2e-config.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        servers: {
          mock: {
            command: process.execPath,
            args: ["run", MOCK_SERVER_SCRIPT],
            disabledTools: ["delete_item"],
          },
        },
      }),
    );

    const transport = new StdioClientTransport({
      command: "node",
      args: [DIST_CLI, "--config", cfgPath],
      stderr: "pipe",
    });

    const client = new Client({ name: "e2e-test-client", version: "0.1.0" }, { capabilities: {} });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(["execute"]);
      expect(listed.tools[0]?.description).toContain("mock");

      const progressEvents: Array<{ progress: number; message?: string }> = [];

      const callRes = await client.callTool(
        {
          name: "execute",
          arguments: {
            code: `
              const found = search({ namespace: "mock" });
              const list = await tools.mock.list_items({ status: "paused" });
              const detail = await tools.mock.get_item({ id: list[0].id });
              return { toolCount: found.items.length, detail };
            `,
          },
        },
        undefined,
        {
          onprogress: (p) => {
            progressEvents.push({ progress: p.progress, message: p.message });
          },
        },
      );

      expect(callRes.isError).not.toBe(true);
      const structured = callRes.structuredContent as {
        ok: boolean;
        value: { toolCount: number; detail: { id: string; name: string; status: string; priority: number } };
        toolCalls: Array<{ name: string; status: string; durationMs: number }>;
      };
      expect(structured.ok).toBe(true);
      expect(structured.value).toEqual({
        toolCount: 4, // delete_item excluded by disabledTools
        detail: { id: "item-2", name: "Beta", status: "paused", priority: 2 },
      });
      expect(structured.toolCalls.map((c) => c.name)).toEqual(["search", "mock.list_items", "mock.get_item"]);
      expect(structured.toolCalls.every((c) => c.status === "ok" && typeof c.durationMs === "number")).toBe(true);
      expect(progressEvents.length).toBe(3);
      expect(progressEvents[1]?.message).toMatch(/^\[2\] mock\.list_items ok \d+ms$/);
      expect(progressEvents[2]?.message).toMatch(/^\[3\] mock\.get_item ok \d+ms$/);
    } finally {
      await client.close();
    }
  });

  test("coexistence opt-out env var exposes 0 tools to avoid duplicate execute in ACP bridges", async () => {
    const cfgPath = path.join(tempDir, "e2e-disabled-config.json");
    await writeFile(cfgPath, JSON.stringify({ servers: {} }));

    const transport = new StdioClientTransport({
      command: "node",
      args: [DIST_CLI, "--config", cfgPath, "--disable-if-env", "MY_CUSTOM_ACP_BRIDGE"],
      env: { ...process.env, MY_CUSTOM_ACP_BRIDGE: "1" } as Record<string, string>,
      stderr: "pipe",
    });

    const client = new Client({ name: "e2e-disabled-client", version: "0.1.0" }, { capabilities: {} });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools).toEqual([]);
    } finally {
      await client.close();
    }
  });

  const optInCases: Array<{
    label: string;
    env: Record<string, string>;
    extraArgs?: string[];
    inactive?: string;
  }> = [
    { label: "unset", env: {}, inactive: "CODEMODE_MCP_ENABLED" },
    { label: "blank", env: { CODEMODE_MCP_ENABLED: "  " }, inactive: "CODEMODE_MCP_ENABLED" },
    { label: "zero", env: { CODEMODE_MCP_ENABLED: "0" }, inactive: "CODEMODE_MCP_ENABLED" },
    { label: "false", env: { CODEMODE_MCP_ENABLED: " FaLsE " }, inactive: "CODEMODE_MCP_ENABLED" },
    { label: "no", env: { CODEMODE_MCP_ENABLED: "no" }, inactive: "CODEMODE_MCP_ENABLED" },
    { label: "enabled", env: { CODEMODE_MCP_ENABLED: "1", CODEMODE_MCP_DISABLED: "0" } },
    {
      label: "default opt-out wins",
      env: { CODEMODE_MCP_ENABLED: "1", CODEMODE_MCP_DISABLED: "1" },
      inactive: "CODEMODE_MCP_DISABLED",
    },
    {
      label: "ACP bridge opt-out wins",
      env: { CODEMODE_MCP_ENABLED: "1", OPENCODE_ACP_CODEMODE_BRIDGE: "1" },
      inactive: "OPENCODE_ACP_CODEMODE_BRIDGE",
    },
    {
      label: "custom opt-out wins",
      env: { CODEMODE_MCP_ENABLED: "1", MY_CUSTOM_ACP_BRIDGE: "1" },
      inactive: "MY_CUSTOM_ACP_BRIDGE",
    },
    {
      label: "second opt-in missing",
      env: { CODEMODE_MCP_ENABLED: "1" },
      extraArgs: ["--enable-if-env", "SECOND_OPT_IN"],
      inactive: "SECOND_OPT_IN",
    },
    {
      label: "both opt-ins set",
      env: { CODEMODE_MCP_ENABLED: "1", SECOND_OPT_IN: "yes" },
      extraArgs: ["--enable-if-env", "SECOND_OPT_IN"],
    },
  ];

  test.each(optInCases)("coexistence opt-in: $label", async ({ label, env, extraArgs, inactive }) => {
    const cfgPath = path.join(tempDir, `opt-in-${label}.json`);
    const markerPath = path.join(tempDir, `opt-in-${label}.marker`);
    await writeFile(cfgPath, JSON.stringify({
      servers: {
        mock: {
          command: process.execPath,
          args: ["run", MOCK_SERVER_SCRIPT],
          env: { MOCK_SPAWN_MARKER: markerPath },
        },
      },
    }));

    const transport = new StdioClientTransport({
      command: "node",
      args: [
        DIST_CLI, "--config", cfgPath, "--eager", "--enable-if-env", "CODEMODE_MCP_ENABLED",
        "--disable-if-env", "MY_CUSTOM_ACP_BRIDGE", ...(extraArgs ?? []),
      ],
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "e2e-opt-in-client", version: "0.1.0" }, { capabilities: {} });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(inactive ? [] : ["execute"]);

      const result = await client.callTool({ name: "execute", arguments: { code: "return 42;" } });
      if (inactive) {
        expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining(inactive) }] });
      } else {
        expect(result).toMatchObject({ isError: false, structuredContent: { ok: true, value: 42 } });
      }
      expect(existsSync(markerPath)).toBe(!inactive);
    } finally {
      await client.close();
    }
  });
});
