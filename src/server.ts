import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { getDisabledByEnvReason } from "./config.js";
import { CodeModeGateway, type GatewayOptions } from "./runtime.js";
import type { GatewayConfig } from "./types.js";

const SERVER_NAME = "codemode-mcp";
const SERVER_VERSION = "0.1.0";

export function formatExecuteResponse(
  execution: Awaited<ReturnType<CodeModeGateway["execute"]>>,
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError: boolean;
} {
  const { result, trace, connectionErrors } = execution;
  const hasConnectionErrors = Object.keys(connectionErrors).length > 0;
  const toolCalls =
    trace.length > 0
      ? trace
      : result.toolCalls.map((call) => ({
          name: call.name,
          status: "ok" as const,
          durationMs: 0,
        }));

  const payload: Record<string, unknown> = result.ok
    ? {
        ok: true,
        value: result.value,
        ...(result.logs && result.logs.length > 0 ? { logs: result.logs } : {}),
        ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
        ...(result.truncated ? { truncated: true } : {}),
        toolCalls,
        ...(hasConnectionErrors ? { connectionErrors } : {}),
      }
    : {
        ok: false,
        error: result.error,
        ...(result.logs && result.logs.length > 0 ? { logs: result.logs } : {}),
        ...(result.truncated ? { truncated: true } : {}),
        toolCalls,
        ...(hasConnectionErrors ? { connectionErrors } : {}),
      };

  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: !result.ok,
  };
}

export function createMcpGatewayServer(
  config: GatewayConfig,
  options: GatewayOptions & { readonly env?: NodeJS.ProcessEnv } = {},
): {
  server: Server;
  gateway: CodeModeGateway;
} {
  const gateway = new CodeModeGateway(config, options);
  const env = options.env ?? process.env;

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  const refreshClientRoots = async () => {
    if (!config.fs.enabled || (config.fs.roots && config.fs.roots.length > 0)) return;
    const caps = server.getClientCapabilities();
    if (!caps?.roots) return;
    try {
      const response = await server.listRoots();
      const paths: string[] = [];
      for (const root of response.roots ?? []) {
        if (root.uri.startsWith("file://")) {
          try {
            paths.push(fileURLToPath(root.uri));
          } catch {
            // Ignore malformed file URIs
          }
        }
      }
      if (paths.length > 0) {
        gateway.setDynamicRoots(paths);
      }
    } catch (error) {
      options.onDiagnostic?.(
        `[codemode-mcp] Failed to query MCP client roots: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  server.oninitialized = () => {
    void refreshClientRoots();
  };

  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    await refreshClientRoots();
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const disabledReason = getDisabledByEnvReason(config.disableIfEnv, env);
    if (disabledReason) {
      options.onDiagnostic?.(`[codemode-mcp] ${disabledReason}; exposing 0 tools to avoid duplicate execute.`);
      return { tools: [] };
    }

    return {
      tools: [
        {
          name: "execute",
          description: gateway.buildExecuteToolDescription(),
          inputSchema: {
            type: "object",
            properties: {
              code: {
                type: "string",
                description: "Plain JavaScript program to execute in the confined Code Mode runtime.",
              },
            },
            required: ["code"],
            additionalProperties: false,
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const disabledReason = getDisabledByEnvReason(config.disableIfEnv, env);
    if (disabledReason) {
      return {
        isError: true,
        content: [{ type: "text", text: `codemode-mcp is inactive: ${disabledReason}.` }],
      };
    }

    if (request.params.name !== "execute") {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool "${request.params.name}". Only "execute" is available.` }],
      };
    }

    const args = request.params.arguments as Record<string, unknown> | undefined;
    const code = args?.code;
    if (typeof code !== "string") {
      return {
        isError: true,
        content: [{ type: "text", text: 'Invalid arguments: expected string field "code".' }],
      };
    }

    const progressToken = request.params._meta?.progressToken;
    const pendingNotifications: Promise<unknown>[] = [];

    const execution = await gateway.execute(code, {
      onProgress:
        progressToken !== undefined
          ? (event) => {
              const p = extra
                .sendNotification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: event.index,
                    message: event.message,
                  },
                })
                .catch(() => {
                  // Never fail script execution if the client drops a progress notification.
                });
              pendingNotifications.push(p);
            }
          : undefined,
    });

    if (pendingNotifications.length > 0) {
      await Promise.allSettled(pendingNotifications);
    }

    return formatExecuteResponse(execution);
  });

  return { server, gateway };
}

export async function runStdioServer(config: GatewayConfig, options: GatewayOptions = {}): Promise<void> {
  const { server, gateway } = createMcpGatewayServer(config, {
    onDiagnostic: (message) => process.stderr.write(`${message}\n`),
    ...options,
  });

  const disabledReason = getDisabledByEnvReason(config.disableIfEnv);
  if (!disabledReason) {
    await gateway.warmup();
  }

  const transport = new StdioServerTransport();
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.allSettled([gateway.close(), server.close()]);
  };

  const handleSignal = () => {
    void shutdown().finally(() => process.exit(0));
  };

  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
  process.stdin.once("end", () => {
    void shutdown();
  });
  process.stdin.once("close", () => {
    void shutdown();
  });

  await server.connect(transport);
}
