import { parse as parseAcorn } from "acorn";
import {
  CodeMode,
  Namespace,
  searchSignature,
  Tool,
  toolError,
} from "@opencode/codemode";
import { Effect } from "effect";
import { createGatedFetchExtension, type DnsResolver } from "./fetch-extension.js";
import { createFsNamespace } from "./fs-tools.js";
import { McpClientManager } from "./mcp-client.js";
import { PolicyEngine, type PolicyDecision } from "./policy.js";
import type { DiscoveredMcpTool, GatewayConfig, ToolCallAuditEvent, ToolCallTrace } from "./types.js";

export type BeforeToolCallHook = (call: {
  readonly path: string;
  readonly server: string;
  readonly name: string;
  readonly input: unknown;
  readonly key: string;
}) => PolicyDecision | Promise<PolicyDecision>;

export type GatewayOptions = {
  readonly onDiagnostic?: (message: string) => void;
  readonly onAudit?: (event: ToolCallAuditEvent) => void;
  readonly beforeToolCall?: BeforeToolCallHook;
  readonly fetchDnsResolver?: DnsResolver;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly getDynamicRoots?: () => readonly string[];
};

export type ExecuteProgressEvent = {
  readonly index: number;
  readonly tool: string;
  readonly status: ToolCallTrace["status"];
  readonly durationMs: number;
  readonly message: string;
};

export type ExecuteCallOptions = {
  readonly onProgress?: (event: ExecuteProgressEvent) => void;
};

type AstNode = {
  type: string;
  [key: string]: unknown;
};

/**
 * Inspects a Code Mode program's AST to determine which downstream MCP servers need to be
 * connected before running it. Avoids spawning unrelated stateful MCP servers (like `browse`).
 */
export function analyzeRequiredServers(
  code: string,
  configuredServers: ReadonlySet<string>,
): { needAll: boolean; servers: Set<string> } {
  if (configuredServers.size === 0) {
    return { needAll: false, servers: new Set() };
  }

  let ast: AstNode;
  try {
    ast = parseAcorn(code, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    }) as unknown as AstNode;
  } catch {
    // Let CodeMode report its normal ParseError without connecting servers unnecessarily.
    return { needAll: false, servers: new Set() };
  }

  const servers = new Set<string>();
  let needAll = false;

  const visit = (node: unknown, parent?: AstNode, parentKey?: string): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent, parentKey);
      return;
    }

    const current = node as AstNode;
    if (typeof current.type !== "string") return;

    // Inspect `search(...)` calls
    if (
      current.type === "CallExpression" &&
      (current.callee as AstNode | undefined)?.type === "Identifier" &&
      (current.callee as AstNode).name === "search"
    ) {
      const args = (current.arguments as AstNode[] | undefined) ?? [];
      if (args.length === 1 && args[0]?.type === "ObjectExpression") {
        const props = (args[0].properties as AstNode[] | undefined) ?? [];
        let foundLiteralNamespace: string | undefined;
        let hasSpread = false;

        for (const prop of props) {
          if (prop.type === "SpreadElement") {
            hasSpread = true;
            break;
          }
          if (prop.type === "Property" && !prop.computed) {
            const key = prop.key as AstNode;
            const keyName =
              key.type === "Identifier"
                ? (key.name as string)
                : key.type === "Literal"
                  ? String(key.value)
                  : undefined;
            if (keyName === "namespace") {
              const val = prop.value as AstNode;
              if (val.type === "Literal" && typeof val.value === "string") {
                foundLiteralNamespace = val.value;
              }
            }
          }
        }

        if (!hasSpread && foundLiteralNamespace !== undefined) {
          if (configuredServers.has(foundLiteralNamespace)) {
            servers.add(foundLiteralNamespace);
          }
        } else {
          needAll = true;
        }
      } else {
        needAll = true;
      }
    }

    // Inspect `tools.<ns>` or `tools["<ns>"]`
    if (
      current.type === "MemberExpression" &&
      (current.object as AstNode | undefined)?.type === "Identifier" &&
      (current.object as AstNode).name === "tools"
    ) {
      const prop = current.property as AstNode;
      if (!current.computed && prop.type === "Identifier" && typeof prop.name === "string") {
        if (configuredServers.has(prop.name)) {
          servers.add(prop.name);
        }
      } else if (current.computed && prop.type === "Literal" && typeof prop.value === "string") {
        if (configuredServers.has(prop.value)) {
          servers.add(prop.value);
        }
      } else {
        needAll = true;
      }
      // Visit property only if computed (avoid re-visiting `tools` identifier as bare use)
      if (current.computed) visit(current.property, current, "property");
      return;
    }

    // Bare `tools` identifier outside MemberExpression.object (e.g. `Object.keys(tools)` or `const t = tools`)
    if (
      current.type === "Identifier" &&
      current.name === "tools" &&
      !(parent?.type === "MemberExpression" && parentKey === "property" && !parent.computed) &&
      !(parent?.type === "Property" && parentKey === "key" && !parent.computed)
    ) {
      needAll = true;
    }

    for (const [key, value] of Object.entries(current)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      visit(value, current, key);
    }
  };

  visit(ast);
  return { needAll, servers };
}

export class CodeModeGateway {
  readonly policy: PolicyEngine;
  readonly clients: McpClientManager;
  private warmedUp = false;
  private dynamicRoots: readonly string[] = [];
  private readonly fetchExtension: ReturnType<typeof createGatedFetchExtension> | undefined;
  private readonly extensionRequestCounts = new Map<string, number>();

  constructor(
    readonly config: GatewayConfig,
    private readonly options: GatewayOptions = {},
  ) {
    this.policy = new PolicyEngine(config);
    this.clients = new McpClientManager(config.servers, options.onDiagnostic);
    this.fetchExtension = config.fetch.enabled
      ? createGatedFetchExtension(config.fetch, {
          dnsResolver: options.fetchDnsResolver,
          fetchImpl: options.fetchImpl,
        })
      : undefined;
  }

  setDynamicRoots(roots: readonly string[]): void {
    this.dynamicRoots = [...roots];
  }

  getEffectiveRoots(): readonly string[] {
    if (this.config.fs.roots && this.config.fs.roots.length > 0) {
      return this.config.fs.roots;
    }
    const provided = this.options.getDynamicRoots?.();
    if (provided && provided.length > 0) {
      return provided;
    }
    if (this.dynamicRoots.length > 0) {
      return this.dynamicRoots;
    }
    return [process.cwd()];
  }

  async warmup(): Promise<void> {
    if (this.warmedUp) return;
    await Effect.runPromise(CodeMode.warmup);
    this.warmedUp = true;

    if (this.config.catalog.eagerConnect) {
      await this.clients.ensureManyConnected(this.clients.serverNames());
    }
  }

  /**
   * Builds the description for the single eager `execute` MCP tool.
   * Mirrors OpenCode's Code Mode instructions and omits `fetch` when disabled.
   */
  buildExecuteToolDescription(): string {
    const lines: string[] = [
      "Run JavaScript in a confined Code Mode runtime to compose multiple tool calls in one turn.",
      "Send plain JavaScript without code fences or wrappers. Each call is a fresh program; nothing carries over across calls.",
      "No imports, timers (setTimeout/sleep), or process/shell access.",
      this.config.fetch.enabled
        ? `Gated \`fetch\` is enabled for allowed hosts (${[...this.config.fetch.allowHosts, ...this.config.fetch.allowLocalhost].join(", ")}; methods: ${this.config.fetch.allowMethods.join(", ")}; max ${this.config.fetch.maxRequests} requests/run).`
        : "No network access (`fetch` is disabled).",
      "Call tools only via `tools.<namespace>.<tool>(input)` or `tools.<namespace>[\"tool-name\"](input)` after checking their signature with `search(...)`.",
      "Prefer an explicit `return`; await every call whose completion matters; batch independent calls with `Promise.allSettled`.",
      "",
      "# Code Mode",
      "",
      "Before calling a tool whose signature is not shown, call `search(...)` inside `execute` to inspect its exact callable `path` and TypeScript signature. Do not guess tool names or arguments.",
      "",
      `- ${searchSignature}`,
      "",
      "## Namespaces",
      "A namespace is not a tool. Call `search({ namespace })` to inspect its tools.",
    ];

    const namespaces: Array<{ name: string; description?: string }> = [];
    for (const [name, server] of Object.entries(this.config.servers).sort(([a], [b]) => a.localeCompare(b))) {
      const connectedTools = this.clients.getConnectedTools(name);
      const countNote = connectedTools
        ? ` (${connectedTools.length} ${connectedTools.length === 1 ? "tool" : "tools"})`
        : "";
      const desc = server.description ? ` // ${server.description}` : "";
      namespaces.push({ name: `${name}${countNote}${desc}` });
    }

    if (this.config.fs.enabled) {
      namespaces.push({
        name: "fs // Read-only workspace inspection: tools.fs.glob, tools.fs.grep, tools.fs.read (root-jailed, .env denied)",
      });
    }

    if (namespaces.length === 0) {
      lines.push("- (no downstream MCP servers configured)");
    } else {
      for (const ns of namespaces) {
        lines.push(`- ${ns.name}`);
      }
    }

    if (this.config.fs.enabled) {
      lines.push(
        "",
        "## Read-only `fs` tools (ready to call directly inside `execute`)",
        "- `tools.fs.glob({ pattern: string, path?: string, includeIgnored?: boolean, maxResults?: number }): Promise<{ files: string[], truncated: boolean }>`",
        "- `tools.fs.grep({ pattern: string, path?: string, glob?: string, caseInsensitive?: boolean, maxMatches?: number }): Promise<{ matches: Array<{ file: string, line: number, text: string }>, truncated: boolean }>`",
        "- `tools.fs.read({ path: string, offset?: number, limit?: number, maxBytes?: number }): Promise<{ path: string, content: string, startLine: number, endLine: number, totalLines?: number, truncated: boolean }>`",
      );
    }

    return lines.join("\n");
  }

  private buildToolsTree(connectedServers: readonly string[]): Record<string, Namespace.Namespace> {
    const tree: Record<string, Namespace.Namespace> = {};

    for (const serverName of connectedServers) {
      const serverConfig = this.config.servers[serverName];
      const discovered = this.clients.getConnectedTools(serverName) ?? [];
      const nsTools: Record<string, Tool.Tool> = {};

      for (const mcpTool of discovered) {
        // Hide tools already blocked by static server policy so search() stays clean.
        // Defense-in-depth re-evaluates policy inside hooks.tool.before on every invocation.
        const decision = this.policy.evaluateMcpTool(serverName, mcpTool.name, mcpTool.annotations);
        if (!decision.allowed) continue;

        nsTools[mcpTool.name] = Tool.make({
          description: mcpTool.description,
          input: mcpTool.inputSchema as Tool.JsonSchema,
          output: (mcpTool.outputSchema ?? {}) as Tool.JsonSchema,
          execute: (input) =>
            Effect.tryPromise({
              try: () =>
                this.clients.callTool(
                  serverName,
                  mcpTool.name,
                  (input && typeof input === "object" ? input : {}) as Record<string, unknown>,
                ),
              catch: (error) => toolError(error instanceof Error ? error.message : String(error)),
            }),
        });
      }

      tree[serverName] = Namespace.make({
        ...(serverConfig?.description ? { description: serverConfig.description } : {}),
        tools: nsTools,
      });
    }

    if (this.config.fs.enabled) {
      tree.fs = createFsNamespace(this.config.fs, () => this.getEffectiveRoots());
    }

    return tree;
  }

  async execute(
    code: string,
    callOptions: ExecuteCallOptions = {},
  ): Promise<{
    result: CodeMode.Result;
    trace: ToolCallTrace[];
    connectionErrors: Record<string, string>;
  }> {
    if (!this.warmedUp) {
      await this.warmup();
    }

    const configuredNames = new Set(this.clients.serverNames());
    const demand = analyzeRequiredServers(code, configuredNames);
    const toConnect = demand.needAll ? [...configuredNames] : [...demand.servers];

    const failed: Record<string, string> =
      toConnect.length > 0 ? (await this.clients.ensureManyConnected(toConnect)).failed : {};

    const availableServers = this.clients.serverNames().filter((name) => this.clients.isConnected(name));
    const toolsTree = this.buildToolsTree(availableServers);
    const callStartTimes = new Map<string, number>();
    const trace: ToolCallTrace[] = [];

    const emitProgress = (entry: ToolCallTrace) => {
      trace.push(entry);
      if (callOptions.onProgress) {
        const index = trace.length;
        const message =
          entry.status === "denied"
            ? `[${index}] ${entry.name} denied${entry.reason ? ` (${entry.reason})` : ""}`
            : `[${index}] ${entry.name} ${entry.status} ${entry.durationMs}ms`;
        callOptions.onProgress({
          index,
          tool: entry.name,
          status: entry.status,
          durationMs: entry.durationMs,
          message,
        });
      }
    };

    const runtime = CodeMode.make({
      tools: toolsTree,
      ...(this.fetchExtension ? { extensions: [this.fetchExtension] as const } : {}),
      limits: {
        timeoutMs: this.config.limits.timeoutMs,
        maxToolCalls: this.config.limits.maxToolCalls,
        maxOutputBytes: this.config.limits.maxOutputBytes,
      },
      hooks: {
        "tool.before": (call) =>
          Effect.tryPromise({
            try: async () => {
              const dot = call.name.indexOf(".");
              const server = dot === -1 ? "" : call.name.slice(0, dot);
              const toolName = dot === -1 ? call.name : call.name.slice(dot + 1);

              const staticDecision = this.policy.evaluateToolPath(call.name, (s, n) => this.clients.getTool(s, n));
              if (!staticDecision.allowed) {
                this.options.onAudit?.({
                  tool: call.name,
                  server,
                  name: toolName,
                  allowed: false,
                  reason: staticDecision.reason,
                });
                emitProgress({
                  name: call.name,
                  status: "denied",
                  durationMs: 0,
                  reason: staticDecision.reason,
                });
                throw toolError(staticDecision.reason);
              }

              if (this.options.beforeToolCall) {
                const hookDecision = await this.options.beforeToolCall({
                  path: call.name,
                  server,
                  name: toolName,
                  input: call.input,
                  key: call.key,
                });
                if (!hookDecision.allowed) {
                  this.options.onAudit?.({
                    tool: call.name,
                    server,
                    name: toolName,
                    allowed: false,
                    reason: hookDecision.reason,
                  });
                  emitProgress({
                    name: call.name,
                    status: "denied",
                    durationMs: 0,
                    reason: hookDecision.reason,
                  });
                  throw toolError(hookDecision.reason);
                }
              }

              callStartTimes.set(call.key, Date.now());
            },
            catch: (error) => (error instanceof Error ? error : toolError(String(error))),
          }),
        "tool.after": (call, callResult) =>
          Effect.sync(() => {
            const started = callStartTimes.get(call.key);
            callStartTimes.delete(call.key);
            const durationMs = started !== undefined ? Date.now() - started : 0;
            const dot = call.name.indexOf(".");
            const server = dot === -1 ? "" : call.name.slice(0, dot);
            const toolName = dot === -1 ? call.name : call.name.slice(dot + 1);
            this.options.onAudit?.({
              tool: call.name,
              server,
              name: toolName,
              allowed: true,
              durationMs,
              status: callResult.status,
            });
            const status: ToolCallTrace["status"] =
              callResult.status === "success"
                ? "ok"
                : callResult.status === "interrupted"
                  ? "interrupted"
                  : "error";
            emitProgress({ name: call.name, status, durationMs });
          }),
        "extension.before": (call) =>
          Effect.sync(() => {
            if (call.extension === "fetch") {
              const runKey = call.key.slice(0, call.key.lastIndexOf(":"));
              const nextCount = (this.extensionRequestCounts.get(runKey) ?? 0) + 1;
              this.extensionRequestCounts.set(runKey, nextCount);
              if (nextCount > this.config.fetch.maxRequests) {
                throw new Error(
                  `fetch request budget exceeded: max ${this.config.fetch.maxRequests} requests per execute run.`,
                );
              }
            }
          }),
      },
    });

    const runId = crypto.randomUUID();
    try {
      const outcome = await Effect.runPromise(runtime.program(code, undefined, { runId }).run());
      if (outcome.ok === "suspended") {
        return {
          result: {
            ok: false,
            error: { kind: "ExecutionFailure", message: "Program suspended unexpectedly." },
            toolCalls: [],
          },
          trace,
          connectionErrors: failed,
        };
      }
      return { result: outcome, trace, connectionErrors: failed };
    } finally {
      this.extensionRequestCounts.delete(runId);
    }
  }

  async close(): Promise<void> {
    await this.clients.closeAll();
  }
}
