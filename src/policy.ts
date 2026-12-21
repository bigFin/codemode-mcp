import type { DiscoveredMcpTool, GatewayConfig, ServerConfig } from "./types.js";

export type PolicyDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

/** Converts a simple glob (`*` and `?`) to a case-sensitive RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regex = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${regex}$`);
}

export function matchesAnyPattern(value: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(value));
}

export class PolicyEngine {
  constructor(private readonly config: GatewayConfig) {}

  getServerConfig(serverName: string): ServerConfig | undefined {
    return this.config.servers[serverName];
  }

  /**
   * Evaluates whether a downstream MCP tool is allowed by server/global policy.
   * Deny rules take precedence over allow rules.
   */
  evaluateMcpTool(
    serverName: string,
    toolName: string,
    annotations?: DiscoveredMcpTool["annotations"],
  ): PolicyDecision {
    const server = this.config.servers[serverName];
    if (!server) {
      return { allowed: false, reason: `MCP server "${serverName}" is not configured or enabled.` };
    }
    if (server.enabled === false) {
      return { allowed: false, reason: `MCP server "${serverName}" is disabled.` };
    }

    if (server.disabledTools && server.disabledTools.length > 0) {
      if (matchesAnyPattern(toolName, server.disabledTools)) {
        return {
          allowed: false,
          reason: `Tool "${serverName}.${toolName}" is blocked by disabledTools policy.`,
        };
      }
    }

    const explicitlyAllowed =
      server.enabledTools !== undefined &&
      server.enabledTools.length > 0 &&
      matchesAnyPattern(toolName, server.enabledTools);

    if (server.enabledTools !== undefined && !explicitlyAllowed) {
      return {
        allowed: false,
        reason: `Tool "${serverName}.${toolName}" is not in server "${serverName}" enabledTools allowlist.`,
      };
    }

    const readOnly = server.readOnly ?? this.config.readOnly;
    if (readOnly && !explicitlyAllowed && annotations?.readOnlyHint !== true) {
      return {
        allowed: false,
        reason: `Tool "${serverName}.${toolName}" is blocked by readOnly policy (missing annotations.readOnlyHint: true).`,
      };
    }

    return { allowed: true };
  }

  /**
   * Evaluates a runtime Code Mode tool invocation (`<namespace>.<tool>`) inside `hooks.tool.before`.
   */
  evaluateToolPath(
    toolPath: string,
    toolLookup?: (server: string, name: string) => DiscoveredMcpTool | undefined,
  ): PolicyDecision {
    if (toolPath === "search") {
      return { allowed: true };
    }

    const dot = toolPath.indexOf(".");
    if (dot === -1) {
      return { allowed: false, reason: `Unscoped tool "${toolPath}" is not permitted.` };
    }
    const namespace = toolPath.slice(0, dot);
    const toolName = toolPath.slice(dot + 1);

    if (namespace === "fs") {
      if (!this.config.fs.enabled) {
        return { allowed: false, reason: 'Read-only "fs" tools are disabled.' };
      }
      if (toolName === "read" || toolName === "glob" || toolName === "grep") {
        return { allowed: true };
      }
      return { allowed: false, reason: `Unknown fs tool "${toolName}".` };
    }

    const discovered = toolLookup?.(namespace, toolName);
    return this.evaluateMcpTool(namespace, toolName, discovered?.annotations);
  }
}
