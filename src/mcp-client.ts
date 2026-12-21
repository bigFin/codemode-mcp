import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DiscoveredMcpTool, ServerConfig } from "./types.js";

type ConnectedServer = {
  readonly name: string;
  readonly config: ServerConfig;
  readonly client: Client;
  readonly transport: Transport;
  readonly tools: readonly DiscoveredMcpTool[];
  readonly toolByName: ReadonlyMap<string, DiscoveredMcpTool>;
};

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

export function formatMcpCallResult(
  result: CallToolResult,
  outputSchema?: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false; message: string } {
  const parts = Array.isArray(result.content) ? result.content : [];
  const textParts: string[] = [];
  const nonTextParts: unknown[] = [];

  for (const part of parts) {
    if (part.type === "text") {
      textParts.push(part.text);
    } else if (part.type === "resource") {
      if ("text" in part.resource && typeof part.resource.text === "string") {
        textParts.push(part.resource.text);
      } else {
        nonTextParts.push(part);
      }
    } else if (part.type === "resource_link") {
      textParts.push(part.uri);
    } else {
      nonTextParts.push(part);
    }
  }

  const joinedText = textParts.join("\n");

  if (result.isError) {
    return {
      ok: false,
      message: joinedText.trim() || "Downstream MCP tool returned an error.",
    };
  }

  if (result.structuredContent !== undefined) {
    return { ok: true, value: result.structuredContent };
  }

  if (nonTextParts.length > 0) {
    return {
      ok: true,
      value: {
        ...(joinedText.length > 0 ? { text: joinedText } : {}),
        content: parts,
      },
    };
  }

  if (joinedText === "") {
    return { ok: true, value: null };
  }

  // Match OpenCode's MCP adapter: agents expect JSON text payloads to arrive parsed as JS objects/arrays
  // when the downstream server does not declare a structured outputSchema.
  const trimmed = joinedText.trim();
  if (outputSchema === undefined && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: true, value: joinedText };
    }
  }

  return { ok: true, value: joinedText };
}

function mergeProcessEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) merged[key] = value;
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      merged[key] = value;
    }
  }
  return merged;
}

export class McpClientManager {
  private readonly connections = new Map<string, ConnectedServer>();
  private readonly connecting = new Map<string, Promise<ConnectedServer>>();
  private readonly errors = new Map<string, string>();
  private closed = false;

  constructor(
    private readonly servers: Readonly<Record<string, ServerConfig>>,
    private readonly onDiagnostic?: (message: string) => void,
  ) {}

  serverNames(): string[] {
    return Object.keys(this.servers);
  }

  isConnected(name: string): boolean {
    return this.connections.has(name);
  }

  getConnectedTools(name: string): readonly DiscoveredMcpTool[] | undefined {
    return this.connections.get(name)?.tools;
  }

  getTool(serverName: string, toolName: string): DiscoveredMcpTool | undefined {
    return this.connections.get(serverName)?.toolByName.get(toolName);
  }

  getConnectionError(name: string): string | undefined {
    return this.errors.get(name);
  }

  async ensureConnected(name: string): Promise<ConnectedServer> {
    if (this.closed) {
      throw new Error("MCP client manager is closed.");
    }
    const existing = this.connections.get(name);
    if (existing) return existing;

    const inflight = this.connecting.get(name);
    if (inflight) return inflight;

    const config = this.servers[name];
    if (!config) {
      throw new Error(`Unknown MCP server "${name}".`);
    }

    const promise = this.connectServer(name, config)
      .then((connected) => {
        this.connections.set(name, connected);
        this.errors.delete(name);
        return connected;
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.errors.set(name, message);
        this.onDiagnostic?.(`[codemode-mcp] Failed to connect to "${name}": ${message}`);
        throw error;
      })
      .finally(() => {
        this.connecting.delete(name);
      });

    this.connecting.set(name, promise);
    return promise;
  }

  async ensureManyConnected(names: Iterable<string>): Promise<{
    connected: string[];
    failed: Record<string, string>;
  }> {
    const unique = [...new Set(names)].filter((name) => this.servers[name] !== undefined);
    const results = await Promise.allSettled(unique.map((name) => this.ensureConnected(name)));
    const connected: string[] = [];
    const failed: Record<string, string> = {};

    for (let i = 0; i < unique.length; i++) {
      const name = unique[i]!;
      const result = results[i]!;
      if (result.status === "fulfilled") {
        connected.push(name);
      } else {
        failed[name] = result.reason instanceof Error ? result.reason.message : String(result.reason);
      }
    }

    return { connected, failed };
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const conn = await this.ensureConnected(serverName);
    const timeoutMs = conn.config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const rawResult = (await conn.client.callTool(
      { name: toolName, arguments: args },
      undefined,
      {
        timeout: timeoutMs,
        ...(signal ? { signal } : {}),
      },
    )) as CallToolResult;

    const tool = conn.toolByName.get(toolName);
    const formatted = formatMcpCallResult(rawResult, tool?.outputSchema);
    if (!formatted.ok) {
      throw new Error(formatted.message);
    }
    return formatted.value;
  }

  private async connectServer(name: string, config: ServerConfig): Promise<ConnectedServer> {
    const client = new Client(
      { name: "codemode-mcp", version: "0.1.0" },
      { capabilities: {} },
    );

    let transport: Transport;
    if (config.transport === "stdio") {
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args ? [...config.args] : [],
        env: mergeProcessEnv(config.env),
        ...(config.cwd ? { cwd: config.cwd } : {}),
        stderr: "pipe",
      });
      const stderrStream = (transport as StdioClientTransport).stderr;
      if (stderrStream) {
        stderrStream.on("data", (chunk: Buffer | string) => {
          const text = String(chunk).trim();
          if (text.length > 0) {
            this.onDiagnostic?.(`[${name}] ${text}`);
          }
        });
      }
    } else {
      transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: config.headers ? { headers: { ...config.headers } } : undefined,
      });
    }

    const connectTimeoutMs = config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${connectTimeoutMs}ms`)), connectTimeoutMs);

    try {
      await client.connect(transport, { signal: controller.signal, timeout: connectTimeoutMs });
      const tools = await this.listAllTools(name, client, connectTimeoutMs, controller.signal);
      const toolByName = new Map<string, DiscoveredMcpTool>(tools.map((t) => [t.name, t]));
      return { name, config, client, transport, tools, toolByName };
    } catch (error) {
      await this.safeClose(client, transport);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async listAllTools(
    serverName: string,
    client: Client,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<DiscoveredMcpTool[]> {
    const discovered: DiscoveredMcpTool[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 100; page++) {
      const response = await client.listTools(
        cursor ? { cursor } : undefined,
        { timeout: timeoutMs, signal },
      );

      for (const tool of response.tools) {
        discovered.push({
          server: serverName,
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: (tool.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema as Record<string, unknown> } : {}),
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        });
      }

      if (!response.nextCursor) break;
      cursor = response.nextCursor;
    }

    return discovered;
  }

  private async safeClose(client: Client, transport: Transport): Promise<void> {
    try {
      await client.close();
    } catch {
      try {
        await transport.close();
      } catch {
        // Ignore teardown errors
      }
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const active = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(active.map((conn) => this.safeClose(conn.client, conn.transport)));
  }
}
