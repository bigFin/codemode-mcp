export type StdioServerConfig = {
  readonly transport: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly enabled?: boolean;
  readonly description?: string;
  readonly enabledTools?: readonly string[];
  readonly disabledTools?: readonly string[];
  readonly readOnly?: boolean;
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
};

export type HttpServerConfig = {
  readonly transport: "http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
  readonly description?: string;
  readonly enabledTools?: readonly string[];
  readonly disabledTools?: readonly string[];
  readonly readOnly?: boolean;
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
};

export type ServerConfig = StdioServerConfig | HttpServerConfig;

export type ExecutionLimitsConfig = {
  readonly timeoutMs: number;
  readonly maxToolCalls: number;
  readonly maxOutputBytes: number;
};

export type FsReadOnlyConfig = {
  readonly enabled: boolean;
  readonly roots?: readonly string[];
  readonly denyGlobs?: readonly string[];
  readonly allowGlobs?: readonly string[];
  readonly maxFileBytes: number;
  readonly maxGlobResults: number;
  readonly maxGrepMatches: number;
};

export type FetchExtensionConfig = {
  readonly enabled: boolean;
  readonly allowHosts: readonly string[];
  readonly allowLocalhost: readonly string[];
  readonly allowMethods: readonly string[];
  readonly maxRequests: number;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxRedirects: number;
};

export type CatalogConfig = {
  readonly eagerConnect: boolean;
  readonly inlineBudgetChars: number;
};

export type GatewayConfig = {
  readonly servers: Readonly<Record<string, ServerConfig>>;
  readonly limits: ExecutionLimitsConfig;
  readonly readOnly: boolean;
  readonly fs: FsReadOnlyConfig;
  readonly fetch: FetchExtensionConfig;
  readonly catalog: CatalogConfig;
  readonly disableIfEnv: readonly string[];
  readonly enableIfEnv?: readonly string[];
};

export type ToolCallTrace = {
  readonly name: string;
  readonly status: "ok" | "error" | "denied" | "interrupted";
  readonly durationMs: number;
  readonly reason?: string;
};

export const DEFAULT_DISABLE_IF_ENV: readonly string[] = [
  "CODEMODE_MCP_DISABLED",
  "OPENCODE_ACP_CODEMODE_BRIDGE",
];

export type DiscoveredMcpTool = {
  readonly server: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
};

export type ToolCallAuditEvent = {
  readonly tool: string;
  readonly server: string;
  readonly name: string;
  readonly allowed: boolean;
  readonly reason?: string;
  readonly durationMs?: number;
  readonly status?: "success" | "failure" | "interrupted";
};

export const DEFAULT_LIMITS: ExecutionLimitsConfig = {
  timeoutMs: 60_000,
  maxToolCalls: 50,
  maxOutputBytes: 256 * 1024,
};

export const DEFAULT_FS_CONFIG: FsReadOnlyConfig = {
  enabled: false,
  maxFileBytes: 256 * 1024,
  maxGlobResults: 500,
  maxGrepMatches: 200,
};

export const DEFAULT_FETCH_CONFIG: FetchExtensionConfig = {
  enabled: false,
  allowHosts: [],
  allowLocalhost: [],
  allowMethods: ["GET", "HEAD"],
  maxRequests: 10,
  timeoutMs: 15_000,
  maxResponseBytes: 1024 * 1024,
  maxRedirects: 5,
};

export const DEFAULT_CATALOG_CONFIG: CatalogConfig = {
  eagerConnect: false,
  inlineBudgetChars: 0,
};
