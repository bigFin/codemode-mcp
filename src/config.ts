import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_CATALOG_CONFIG,
  DEFAULT_DISABLE_IF_ENV,
  DEFAULT_FETCH_CONFIG,
  DEFAULT_FS_CONFIG,
  DEFAULT_LIMITS,
  type FetchExtensionConfig,
  type FsReadOnlyConfig,
  type GatewayConfig,
  type ServerConfig,
} from "./types.js";

export type CliOptions = {
  configPath?: string;
  fromOpencodePath?: string;
  fromMcpPath?: string;
  fsReadOnly?: boolean;
  roots: string[];
  fetchAllowHosts: string[];
  fetchAllowLocalhost: string[];
  readOnly?: boolean;
  eagerConnect?: boolean;
  timeoutMs?: number;
  maxToolCalls?: number;
  maxOutputBytes?: number;
  includeServers: string[];
  excludeServers: string[];
  disableIfEnv: string[];
  enableIfEnv?: string[];
  help?: boolean;
  version?: boolean;
};

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strips // line comments, /* block comments * /, and trailing commas outside string literals
 * so JSONC files like opencode.jsonc parse cleanly without adding a parser dependency.
 */
export function parseJsonc(source: string, filePath: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      if (i < source.length) out += "\n";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i++; // skip closing '/'
      continue;
    }

    out += ch;
  }

  // Strip trailing commas before '}' or ']' outside strings
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }

  try {
    return JSON.parse(cleaned);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse JSON config ${filePath}: ${message}`);
  }
}

/** Expands `{env:VAR_NAME}` placeholders using the current environment. */
export function expandEnvTemplates(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): { value: string; missing: string[] } {
  const missing: string[] = [];
  const expanded = value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const resolved = env[name];
    if (resolved === undefined) {
      missing.push(name);
      return "";
    }
    return resolved;
  });
  return { value: expanded, missing };
}

function expandStringRecord(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  if (!isRecord(input)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (typeof raw !== "string") continue;
    result[key] = expandEnvTemplates(raw, env).value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string");
  return items;
}

function positiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Config field "${field}" must be a positive integer.`);
  }
  return value;
}

function nonNegativeInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Config field "${field}" must be a non-negative integer.`);
  }
  return value;
}

function isSelfServer(command: string, args: readonly string[] = []): boolean {
  const base = path.basename(command);
  if (base === "codemode-mcp" || base === "agy-codemode-mcp") return true;
  return args.some((arg) => {
    const b = path.basename(arg);
    return b === "codemode-mcp" || b === "agy-codemode-mcp";
  });
}

function parseGenericServerEntry(
  name: string,
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig | undefined {
  if (!isRecord(raw)) {
    throw new Error(`Server "${name}" must be an object.`);
  }

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;
  if (raw.disabled === true) return undefined;

  const description = typeof raw.description === "string" ? raw.description : undefined;
  const enabledTools = stringArray(raw.enabledTools);
  const disabledTools = stringArray(raw.disabledTools);
  const readOnly = typeof raw.readOnly === "boolean" ? raw.readOnly : undefined;
  const connectTimeoutMs = positiveInt(raw.connectTimeoutMs, `servers.${name}.connectTimeoutMs`);
  const callTimeoutMs = positiveInt(raw.callTimeoutMs, `servers.${name}.callTimeoutMs`);

  const common = {
    enabled,
    ...(description !== undefined ? { description } : {}),
    ...(enabledTools !== undefined ? { enabledTools } : {}),
    ...(disabledTools !== undefined ? { disabledTools } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
    ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
  };

  // HTTP / remote server
  const rawUrl = typeof raw.url === "string" ? raw.url : typeof raw.serverUrl === "string" ? raw.serverUrl : undefined;
  if (raw.transport === "http" || raw.type === "remote" || raw.type === "http" || rawUrl !== undefined) {
    if (!rawUrl) {
      throw new Error(`HTTP server "${name}" is missing a "url" string.`);
    }
    const headers = expandStringRecord(raw.headers, env);
    return {
      transport: "http",
      url: expandEnvTemplates(rawUrl, env).value,
      ...(headers !== undefined ? { headers } : {}),
      ...common,
    };
  }

  // Stdio / local server (supports both command: string + args: string[] and opencode command: string[])
  if (Array.isArray(raw.command)) {
    const parts = stringArray(raw.command) ?? [];
    const [cmd, ...rest] = parts;
    if (!cmd) {
      throw new Error(`Local server "${name}" has an empty "command" array.`);
    }
    if (isSelfServer(cmd, rest)) return undefined;
    const serverEnv = expandStringRecord(raw.environment ?? raw.env, env);
    const cwd = typeof raw.cwd === "string" ? expandEnvTemplates(raw.cwd, env).value : undefined;
    return {
      transport: "stdio",
      command: expandEnvTemplates(cmd, env).value,
      ...(rest.length > 0 ? { args: rest.map((arg) => expandEnvTemplates(arg, env).value) } : {}),
      ...(serverEnv !== undefined ? { env: serverEnv } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...common,
    };
  }

  if (typeof raw.command === "string" && raw.command.length > 0) {
    const args = (stringArray(raw.args) ?? []).map((arg) => expandEnvTemplates(arg, env).value);
    const command = expandEnvTemplates(raw.command, env).value;
    if (isSelfServer(command, args)) return undefined;
    const serverEnv = expandStringRecord(raw.env ?? raw.environment, env);
    const cwd = typeof raw.cwd === "string" ? expandEnvTemplates(raw.cwd, env).value : undefined;
    return {
      transport: "stdio",
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(serverEnv !== undefined ? { env: serverEnv } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...common,
    };
  }

  throw new Error(`Server "${name}" must specify either "command" (stdio) or "url" (http).`);
}

export function extractOpencodeServers(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, ServerConfig> {
  if (!isRecord(raw)) {
    throw new Error("OpenCode config must be a JSON object.");
  }
  const mcp = raw.mcp;
  if (!isRecord(mcp)) return {};

  // Support both OpenCode 2 (`mcp.servers`) and OpenCode 1 (`mcp.<name>`)
  const container = isRecord(mcp.servers) ? mcp.servers : mcp;
  const servers: Record<string, ServerConfig> = {};

  for (const [name, entry] of Object.entries(container)) {
    if (!isRecord(entry)) continue;
    // Skip non-server keys inside `mcp` when using the flat layout
    if (
      entry.command === undefined &&
      entry.url === undefined &&
      entry.serverUrl === undefined &&
      entry.type !== "local" &&
      entry.type !== "remote"
    ) {
      continue;
    }
    const parsed = parseGenericServerEntry(name, entry, env);
    if (parsed !== undefined) {
      servers[name] = parsed;
    }
  }
  return servers;
}

export function extractMcpServers(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, ServerConfig> {
  if (!isRecord(raw)) {
    throw new Error("MCP config must be a JSON object.");
  }
  const container = isRecord(raw.mcpServers) ? raw.mcpServers : isRecord(raw.servers) ? raw.servers : undefined;
  if (!container) return {};

  const servers: Record<string, ServerConfig> = {};
  for (const [name, entry] of Object.entries(container)) {
    const parsed = parseGenericServerEntry(name, entry, env);
    if (parsed !== undefined) {
      servers[name] = parsed;
    }
  }
  return servers;
}

function mergeServerConfig(base: ServerConfig | undefined, override: RawRecord, name: string, env: NodeJS.ProcessEnv): ServerConfig | undefined {
  if (!base) {
    return parseGenericServerEntry(name, override, env);
  }
  // If override only specifies policy fields (enabledTools, disabledTools, enabled, readOnly, description, timeouts), merge onto base.
  const hasTransport =
    override.command !== undefined ||
    override.url !== undefined ||
    override.serverUrl !== undefined ||
    override.transport !== undefined ||
    override.type !== undefined;

  if (hasTransport) {
    return parseGenericServerEntry(name, { ...base, ...override }, env);
  }

  return {
    ...base,
    ...(typeof override.enabled === "boolean" ? { enabled: override.enabled } : {}),
    ...(typeof override.description === "string" ? { description: override.description } : {}),
    ...(Array.isArray(override.enabledTools) ? { enabledTools: stringArray(override.enabledTools) } : {}),
    ...(Array.isArray(override.disabledTools) ? { disabledTools: stringArray(override.disabledTools) } : {}),
    ...(typeof override.readOnly === "boolean" ? { readOnly: override.readOnly } : {}),
    ...(override.connectTimeoutMs !== undefined
      ? { connectTimeoutMs: positiveInt(override.connectTimeoutMs, `servers.${name}.connectTimeoutMs`) }
      : {}),
    ...(override.callTimeoutMs !== undefined
      ? { callTimeoutMs: positiveInt(override.callTimeoutMs, `servers.${name}.callTimeoutMs`) }
      : {}),
  };
}

async function readJsoncFile(filePath: string): Promise<unknown> {
  const text = await readFile(filePath, "utf8");
  return parseJsonc(text, filePath);
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    roots: [],
    fetchAllowHosts: [],
    fetchAllowLocalhost: [],
    includeServers: [],
    excludeServers: [],
    disableIfEnv: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error(`Flag "${arg}" requires a value.`);
      }
      return value;
    };

    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-v":
      case "--version":
        opts.version = true;
        break;
      case "-c":
      case "--config":
        opts.configPath = next();
        break;
      case "--from-opencode":
        opts.fromOpencodePath = next();
        break;
      case "--from-mcp":
        opts.fromMcpPath = next();
        break;
      case "--fs-readonly":
        opts.fsReadOnly = true;
        break;
      case "--root":
        opts.roots.push(next());
        break;
      case "--fetch-allow":
        opts.fetchAllowHosts.push(next());
        break;
      case "--fetch-allow-localhost":
        opts.fetchAllowLocalhost.push(next());
        break;
      case "--read-only":
        opts.readOnly = true;
        break;
      case "--eager":
        opts.eagerConnect = true;
        break;
      case "--timeout-ms":
        opts.timeoutMs = positiveInt(Number(next()), "--timeout-ms");
        break;
      case "--max-tool-calls":
        opts.maxToolCalls = nonNegativeInt(Number(next()), "--max-tool-calls");
        break;
      case "--max-output-bytes":
        opts.maxOutputBytes = positiveInt(Number(next()), "--max-output-bytes");
        break;
      case "--server":
        opts.includeServers.push(next());
        break;
      case "--exclude-server":
        opts.excludeServers.push(next());
        break;
      case "--disable-if-env":
        opts.disableIfEnv.push(next());
        break;
      case "--enable-if-env":
        (opts.enableIfEnv ??= []).push(next());
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return opts;
}

export async function loadGatewayConfig(
  options: Partial<CliOptions> = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<GatewayConfig> {
  const servers: Record<string, ServerConfig> = {};
  let limits = { ...DEFAULT_LIMITS };
  let readOnly = false;
  let fsConfig: FsReadOnlyConfig = { ...DEFAULT_FS_CONFIG };
  let fetchConfig: FetchExtensionConfig = { ...DEFAULT_FETCH_CONFIG };
  let catalogConfig = { ...DEFAULT_CATALOG_CONFIG };
  let disableIfEnv: string[] = [...DEFAULT_DISABLE_IF_ENV];

  // 1. Load explicit imported configs first
  if (options.fromOpencodePath) {
    const raw = await readJsoncFile(options.fromOpencodePath);
    Object.assign(servers, extractOpencodeServers(raw, env));
  }

  if (options.fromMcpPath) {
    const raw = await readJsoncFile(options.fromMcpPath);
    Object.assign(servers, extractMcpServers(raw, env));
  }

  // 2. Load primary --config (or CODEMODE_MCP_CONFIG)
  const configPath = options.configPath ?? env.CODEMODE_MCP_CONFIG;
  if (configPath) {
    const raw = await readJsoncFile(configPath);
    if (!isRecord(raw)) {
      throw new Error(`Config file ${configPath} must contain a JSON object.`);
    }
    const baseDir = path.dirname(path.resolve(configPath));

    // Support native config importing external opencode.json or mcp_config.json
    if (isRecord(raw.imports)) {
      if (typeof raw.imports.opencode === "string") {
        const target = path.resolve(baseDir, raw.imports.opencode);
        Object.assign(servers, extractOpencodeServers(await readJsoncFile(target), env));
      }
      if (typeof raw.imports.mcp === "string") {
        const target = path.resolve(baseDir, raw.imports.mcp);
        Object.assign(servers, extractMcpServers(await readJsoncFile(target), env));
      }
    }

    // Auto-detect opencode.json or standard mcpServers file passed directly to --config
    if (isRecord(raw.mcp) && !isRecord(raw.servers) && !isRecord(raw.mcpServers)) {
      Object.assign(servers, extractOpencodeServers(raw, env));
    } else if (isRecord(raw.mcpServers) && !isRecord(raw.servers)) {
      Object.assign(servers, extractMcpServers(raw, env));
    }

    if (isRecord(raw.servers)) {
      for (const [name, entry] of Object.entries(raw.servers)) {
        if (!isRecord(entry)) {
          throw new Error(`servers.${name} must be an object.`);
        }
        const merged = mergeServerConfig(servers[name], entry, name, env);
        if (merged === undefined) {
          delete servers[name];
        } else {
          servers[name] = merged;
        }
      }
    }

    if (typeof raw.readOnly === "boolean") {
      readOnly = raw.readOnly;
    }

    if (Array.isArray(raw.disableIfEnv)) {
      const configured = stringArray(raw.disableIfEnv) ?? [];
      disableIfEnv = [...new Set([...disableIfEnv, ...configured])];
    }

    if (isRecord(raw.limits)) {
      limits = {
        timeoutMs: positiveInt(raw.limits.timeoutMs, "limits.timeoutMs") ?? limits.timeoutMs,
        maxToolCalls: nonNegativeInt(raw.limits.maxToolCalls, "limits.maxToolCalls") ?? limits.maxToolCalls,
        maxOutputBytes: positiveInt(raw.limits.maxOutputBytes, "limits.maxOutputBytes") ?? limits.maxOutputBytes,
      };
    }

    if (isRecord(raw.catalog)) {
      catalogConfig = {
        eagerConnect:
          typeof raw.catalog.eagerConnect === "boolean" ? raw.catalog.eagerConnect : catalogConfig.eagerConnect,
        inlineBudgetChars:
          nonNegativeInt(raw.catalog.inlineBudgetChars, "catalog.inlineBudgetChars") ??
          catalogConfig.inlineBudgetChars,
      };
    }

    if (isRecord(raw.fs)) {
      fsConfig = {
        enabled: typeof raw.fs.enabled === "boolean" ? raw.fs.enabled : fsConfig.enabled,
        roots: stringArray(raw.fs.roots) ?? fsConfig.roots,
        denyGlobs: stringArray(raw.fs.denyGlobs) ?? fsConfig.denyGlobs,
        allowGlobs: stringArray(raw.fs.allowGlobs) ?? fsConfig.allowGlobs,
        maxFileBytes: positiveInt(raw.fs.maxFileBytes, "fs.maxFileBytes") ?? fsConfig.maxFileBytes,
        maxGlobResults: positiveInt(raw.fs.maxGlobResults, "fs.maxGlobResults") ?? fsConfig.maxGlobResults,
        maxGrepMatches: positiveInt(raw.fs.maxGrepMatches, "fs.maxGrepMatches") ?? fsConfig.maxGrepMatches,
      };
    }

    if (isRecord(raw.fetch)) {
      fetchConfig = {
        enabled: typeof raw.fetch.enabled === "boolean" ? raw.fetch.enabled : fetchConfig.enabled,
        allowHosts: stringArray(raw.fetch.allowHosts) ?? fetchConfig.allowHosts,
        allowLocalhost: stringArray(raw.fetch.allowLocalhost) ?? fetchConfig.allowLocalhost,
        allowMethods: (stringArray(raw.fetch.allowMethods) ?? fetchConfig.allowMethods).map((m) => m.toUpperCase()),
        maxRequests: positiveInt(raw.fetch.maxRequests, "fetch.maxRequests") ?? fetchConfig.maxRequests,
        timeoutMs: positiveInt(raw.fetch.timeoutMs, "fetch.timeoutMs") ?? fetchConfig.timeoutMs,
        maxResponseBytes:
          positiveInt(raw.fetch.maxResponseBytes, "fetch.maxResponseBytes") ?? fetchConfig.maxResponseBytes,
        maxRedirects: nonNegativeInt(raw.fetch.maxRedirects, "fetch.maxRedirects") ?? fetchConfig.maxRedirects,
      };
    }
  }

  // 3. Apply CLI overrides
  if (options.readOnly !== undefined) readOnly = options.readOnly;
  if (options.eagerConnect !== undefined) {
    catalogConfig = { ...catalogConfig, eagerConnect: options.eagerConnect };
  }
  if (options.timeoutMs !== undefined) limits = { ...limits, timeoutMs: options.timeoutMs };
  if (options.maxToolCalls !== undefined) limits = { ...limits, maxToolCalls: options.maxToolCalls };
  if (options.maxOutputBytes !== undefined) limits = { ...limits, maxOutputBytes: options.maxOutputBytes };

  if (options.fsReadOnly) {
    fsConfig = { ...fsConfig, enabled: true };
  }
  if (options.roots && options.roots.length > 0) {
    fsConfig = { ...fsConfig, roots: [...(fsConfig.roots ?? []), ...options.roots] };
  }

  const cliAllowHosts = options.fetchAllowHosts ?? [];
  const cliAllowLocalhost = options.fetchAllowLocalhost ?? [];
  if (cliAllowHosts.length > 0 || cliAllowLocalhost.length > 0) {
    fetchConfig = {
      ...fetchConfig,
      enabled: true,
      allowHosts: [...fetchConfig.allowHosts, ...cliAllowHosts],
      allowLocalhost: [...fetchConfig.allowLocalhost, ...cliAllowLocalhost],
    };
  }

  if (options.disableIfEnv && options.disableIfEnv.length > 0) {
    disableIfEnv = [...new Set([...disableIfEnv, ...options.disableIfEnv])];
  }

  // Filter servers by --server / --exclude-server
  const include = new Set(options.includeServers ?? []);
  const exclude = new Set(options.excludeServers ?? []);
  const filteredServers: Record<string, ServerConfig> = {};

  for (const [name, server] of Object.entries(servers)) {
    if (server.enabled === false) continue;
    if (include.size > 0 && !include.has(name)) continue;
    if (exclude.has(name)) continue;
    filteredServers[name] = server;
  }

  // Guardrails validation
  if (fsConfig.enabled && filteredServers.fs !== undefined) {
    throw new Error(
      'Configured MCP server "fs" conflicts with the built-in read-only "fs" namespace. Rename the server or disable --fs-readonly.',
    );
  }

  if (fetchConfig.enabled) {
    if (fetchConfig.allowHosts.length === 0 && fetchConfig.allowLocalhost.length === 0) {
      throw new Error(
        "fetch extension is enabled without any allowed hosts. Specify fetch.allowHosts or fetch.allowLocalhost (or --fetch-allow).",
      );
    }
    if (fetchConfig.allowHosts.some((host) => host.trim() === "*")) {
      throw new Error(
        'Wildcard "*" is not permitted in fetch.allowHosts. List explicit hostnames or "*.example.com" patterns.',
      );
    }
  }

  return {
    servers: filteredServers,
    limits,
    readOnly,
    fs: fsConfig,
    fetch: fetchConfig,
    catalog: catalogConfig,
    disableIfEnv,
    enableIfEnv: [...new Set(options.enableIfEnv)],
  };
}

function isTruthyEnvValue(raw: string | undefined): raw is string {
  const normalized = raw?.trim().toLowerCase() ?? "";
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

export function getDisabledByEnvReason(
  disableIfEnv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const name of disableIfEnv) {
    const raw = env[name];
    if (isTruthyEnvValue(raw)) {
      return `Disabled by environment variable ${name}=${raw}`;
    }
  }
  return undefined;
}

export function getGatewayInactiveReason(
  config: GatewayConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const disabledReason = getDisabledByEnvReason(config.disableIfEnv, env);
  if (disabledReason) return disabledReason;

  for (const name of config.enableIfEnv ?? []) {
    if (!isTruthyEnvValue(env[name])) {
      return `Environment variable ${name} must be truthy to enable tools`;
    }
  }
  return undefined;
}
