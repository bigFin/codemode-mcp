import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Namespace, Tool, toolError } from "@opencode/codemode";
import { Effect } from "effect";
import { globToRegExp } from "./policy.js";
import type { FsReadOnlyConfig } from "./types.js";

const DEFAULT_SKIP_DIRS = new Set([".git", "node_modules"]);
const ALLOWED_ENV_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

/**
 * Matches a POSIX-style glob supporting `**`, `*`, and `?` against a relative POSIX path.
 */
export function matchPathGlob(relPath: string, pattern: string): boolean {
  const normalizedPath = toPosixPath(relPath).replace(/^\.\//, "");
  const normalizedPattern = toPosixPath(pattern).replace(/^\.\//, "");

  // If the pattern has no slash, match against basename or full relative path
  if (!normalizedPattern.includes("/")) {
    const base = path.posix.basename(normalizedPath);
    const re = globToRegExp(normalizedPattern);
    return re.test(base) || re.test(normalizedPath);
  }

  let regexStr = "^";
  for (let i = 0; i < normalizedPattern.length; i++) {
    const ch = normalizedPattern[i]!;
    if (ch === "*" && normalizedPattern[i + 1] === "*") {
      if (normalizedPattern[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 2;
      } else {
        regexStr += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regexStr += "[^/]*";
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr).test(normalizedPath);
}

/**
 * Checks whether a relative path is blocked by the default secret denylist or configured denyGlobs.
 * Blocks `.env` and `.env.*` (allowing `.env.example`, `.env.sample`, `.env.template`).
 */
export function isSecretOrDeniedPath(relPath: string, config: FsReadOnlyConfig): boolean {
  const posix = toPosixPath(relPath).replace(/^\.\//, "");
  const base = path.posix.basename(posix);

  if (config.allowGlobs?.some((glob) => matchPathGlob(posix, glob))) {
    return false;
  }

  if (base === ".env" || (base.startsWith(".env.") && !ALLOWED_ENV_BASENAMES.has(base))) {
    return true;
  }

  if (config.denyGlobs?.some((glob) => matchPathGlob(posix, glob))) {
    return true;
  }

  return false;
}

function isFilesystemRoot(dir: string): boolean {
  const parsed = path.parse(dir);
  return dir === parsed.root;
}

function isInsideRoot(targetReal: string, rootReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveAllowedRoots(rawRoots: readonly string[]): Promise<string[]> {
  const source = rawRoots.length > 0 ? rawRoots : [process.cwd()];
  const resolved: string[] = [];

  for (const raw of source) {
    const abs = path.resolve(raw);
    const real = await realpath(abs);
    if (isFilesystemRoot(real)) {
      throw new Error(`Refusing to mount filesystem root "${real}" in read-only fs jail.`);
    }
    if (!resolved.includes(real)) {
      resolved.push(real);
    }
  }

  if (resolved.length === 0) {
    throw new Error("No valid workspace roots available for read-only fs tools.");
  }

  return resolved;
}

async function resolveJailedPath(
  requestedPath: string,
  roots: readonly string[],
  config: FsReadOnlyConfig,
): Promise<{ realPath: string; root: string; relPath: string }> {
  if (typeof requestedPath !== "string" || requestedPath.trim() === "") {
    throw new Error("Path must be a non-empty string.");
  }

  const candidates = path.isAbsolute(requestedPath)
    ? [requestedPath]
    : roots.map((root) => path.resolve(root, requestedPath));

  let lastError: unknown;
  for (const candidate of candidates) {
    let realTarget: string;
    try {
      realTarget = await realpath(candidate);
    } catch (error) {
      lastError = error;
      continue;
    }

    const matchingRoot = roots.find((root) => isInsideRoot(realTarget, root));
    if (!matchingRoot) {
      throw new Error(`Access denied: "${requestedPath}" resolves outside allowed workspace roots.`);
    }

    const relReal = toPosixPath(path.relative(matchingRoot, realTarget));
    const relRequested = path.isAbsolute(requestedPath)
      ? relReal
      : toPosixPath(requestedPath).replace(/^\.\//, "");

    if (isSecretOrDeniedPath(relReal, config) || isSecretOrDeniedPath(relRequested, config)) {
      throw new Error(`Access denied: "${requestedPath}" matches the secret/file denylist.`);
    }

    return { realPath: realTarget, root: matchingRoot, relPath: relReal };
  }

  const code = (lastError as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    throw new Error(`Path not found: "${requestedPath}".`);
  }
  throw new Error(
    `Unable to access "${requestedPath}": ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function walkRoot(
  startReal: string,
  rootReal: string,
  config: FsReadOnlyConfig,
  onFile: (entry: { realPath: string; relPath: string }) => Promise<boolean> | boolean,
  includeHiddenSkipDirs: boolean,
): Promise<void> {
  const visitedDirs = new Set<string>();
  const queue: string[] = [startReal];

  while (queue.length > 0) {
    const currentDir = queue.shift()!;
    if (visitedDirs.has(currentDir)) continue;
    visitedDirs.add(currentDir);

    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPreliminary = toPosixPath(path.relative(rootReal, fullPath));

      if (!includeHiddenSkipDirs && entry.isDirectory() && DEFAULT_SKIP_DIRS.has(entry.name)) {
        continue;
      }

      if (isSecretOrDeniedPath(relPreliminary, config)) {
        continue;
      }

      let realTarget: string;
      try {
        realTarget = await realpath(fullPath);
      } catch {
        continue;
      }

      if (!isInsideRoot(realTarget, rootReal)) {
        continue;
      }

      const relReal = toPosixPath(path.relative(rootReal, realTarget));
      if (isSecretOrDeniedPath(relReal, config)) {
        continue;
      }

      let targetStat;
      try {
        targetStat = await stat(realTarget);
      } catch {
        continue;
      }

      if (targetStat.isDirectory()) {
        if (!includeHiddenSkipDirs && DEFAULT_SKIP_DIRS.has(path.basename(realTarget))) {
          continue;
        }
        queue.push(realTarget);
      } else if (targetStat.isFile()) {
        const keepGoing = await onFile({ realPath: realTarget, relPath: relReal });
        if (!keepGoing) return;
      }
    }
  }
}

async function readBoundedTextFile(realPath: string, maxBytes: number): Promise<string> {
  const fileStat = await stat(realPath);
  if (!fileStat.isFile()) {
    throw new Error(`"${realPath}" is not a regular file.`);
  }
  if (fileStat.size > maxBytes) {
    throw new Error(`File exceeds maxBytes limit (${fileStat.size} > ${maxBytes} bytes).`);
  }

  const handle = await open(realPath, "r");
  try {
    const length = Math.min(fileStat.size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = buffer.subarray(0, offset);
    // Reject obvious binary files (NUL byte in first 4 KB)
    const probeLen = Math.min(slice.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (slice[i] === 0) {
        throw new Error("File appears to be binary and cannot be read as UTF-8 text.");
      }
    }
    return slice.toString("utf8");
  } finally {
    await handle.close();
  }
}

export function createFsNamespace(config: FsReadOnlyConfig, getRoots: () => readonly string[]) {
  const readTool = Tool.make({
    description:
      "Read a UTF-8 text file inside the allowed workspace roots. Enforces root jail, symlink resolution, and secret denylist (.env files).",
    input: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to workspace root (or absolute inside a root)." },
        offset: { type: "integer", minimum: 1, description: "1-based starting line number (optional)." },
        limit: { type: "integer", minimum: 1, description: "Maximum number of lines to return (optional)." },
        maxBytes: { type: "integer", minimum: 1, description: "Optional byte limit (capped by server config)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        totalLines: { type: "integer" },
        startLine: { type: "integer" },
        endLine: { type: "integer" },
        truncated: { type: "boolean" },
      },
    },
    execute: (rawInput) =>
      Effect.tryPromise({
        try: async () => {
          const input = (rawInput ?? {}) as {
            path: string;
            offset?: number;
            limit?: number;
            maxBytes?: number;
          };
          const roots = await resolveAllowedRoots(getRoots());
          const target = await resolveJailedPath(input.path, roots, config);
          const cap = Math.min(input.maxBytes ?? config.maxFileBytes, config.maxFileBytes);
          const text = await readBoundedTextFile(target.realPath, cap);
          const lines = text.split(/\r?\n/);
          const startLine = Math.max(1, input.offset ?? 1);
          const endLine =
            input.limit !== undefined ? Math.min(lines.length, startLine + input.limit - 1) : lines.length;
          const sliced = lines.slice(startLine - 1, endLine).join("\n");
          return {
            path: target.relPath,
            content: sliced,
            totalLines: lines.length,
            startLine,
            endLine,
            truncated: endLine < lines.length,
          };
        },
        catch: (error) => toolError(error instanceof Error ? error.message : String(error)),
      }),
  });

  const globTool = Tool.make({
    description:
      "Find files matching a glob pattern inside the allowed workspace roots. Skips .git, node_modules, symlink escapes, and secret files.",
    input: {
      type: "object",
      properties: {
        pattern: { type: "string", description: 'Glob pattern such as "**/*.ts" or "src/*.json".' },
        cwd: { type: "string", description: "Optional subdirectory within workspace roots." },
        maxResults: { type: "integer", minimum: 1, description: "Maximum number of file paths to return." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" } },
        truncated: { type: "boolean" },
      },
    },
    execute: (rawInput) =>
      Effect.tryPromise({
        try: async () => {
          const input = (rawInput ?? {}) as { pattern: string; cwd?: string; maxResults?: number };
          if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
            throw new Error("pattern must be a non-empty string.");
          }
          const roots = await resolveAllowedRoots(getRoots());
          const limit = Math.min(input.maxResults ?? config.maxGlobResults, config.maxGlobResults);
          const matches: string[] = [];
          let truncated = false;

          const startTargets = input.cwd
            ? [await resolveJailedPath(input.cwd, roots, config)]
            : roots.map((root) => ({ realPath: root, root, relPath: "" }));

          for (const target of startTargets) {
            await walkRoot(
              target.realPath,
              target.root,
              config,
              ({ relPath }) => {
                const matchSubject = target.relPath
                  ? toPosixPath(path.posix.relative(target.relPath, relPath))
                  : relPath;
                if (matchPathGlob(matchSubject, input.pattern)) {
                  if (matches.length >= limit) {
                    truncated = true;
                    return false;
                  }
                  matches.push(relPath);
                }
                return true;
              },
              false,
            );
            if (truncated) break;
          }

          return { files: matches, truncated };
        },
        catch: (error) => toolError(error instanceof Error ? error.message : String(error)),
      }),
  });

  const grepTool = Tool.make({
    description:
      "Search text files inside the allowed workspace roots with a regular expression. Skips binary files, .git, node_modules, and secret files.",
    input: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression pattern to search for." },
        path: { type: "string", description: "Optional file or subdirectory to search." },
        glob: { type: "string", description: 'Optional file glob filter, e.g. "**/*.ts".' },
        caseInsensitive: { type: "boolean", description: "Case-insensitive regex match." },
        maxMatches: { type: "integer", minimum: 1, description: "Maximum number of matching lines to return." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        matches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              line: { type: "integer" },
              text: { type: "string" },
            },
          },
        },
        truncated: { type: "boolean" },
      },
    },
    execute: (rawInput) =>
      Effect.tryPromise({
        try: async () => {
          const input = (rawInput ?? {}) as {
            pattern: string;
            path?: string;
            glob?: string;
            caseInsensitive?: boolean;
            maxMatches?: number;
          };
          if (typeof input.pattern !== "string" || input.pattern.length === 0) {
            throw new Error("pattern must be a non-empty string.");
          }
          let regex: RegExp;
          try {
            regex = new RegExp(input.pattern, input.caseInsensitive ? "i" : "");
          } catch (error) {
            throw new Error(`Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`);
          }

          const roots = await resolveAllowedRoots(getRoots());
          const limit = Math.min(input.maxMatches ?? config.maxGrepMatches, config.maxGrepMatches);
          const matches: Array<{ file: string; line: number; text: string }> = [];
          let truncated = false;

          const scanFile = async (realPath: string, relPath: string): Promise<boolean> => {
            if (input.glob && !matchPathGlob(relPath, input.glob)) return true;
            let content: string;
            try {
              content = await readBoundedTextFile(realPath, config.maxFileBytes);
            } catch {
              return true; // Skip binary or oversized files during grep
            }
            const lines = content.split(/\r?\n/);
            for (let idx = 0; idx < lines.length; idx++) {
              const lineText = lines[idx]!;
              if (regex.test(lineText)) {
                if (matches.length >= limit) {
                  truncated = true;
                  return false;
                }
                matches.push({ file: relPath, line: idx + 1, text: lineText });
              }
            }
            return true;
          };

          if (input.path) {
            const target = await resolveJailedPath(input.path, roots, config);
            const targetStat = await stat(target.realPath);
            if (targetStat.isFile()) {
              await scanFile(target.realPath, target.relPath);
            } else if (targetStat.isDirectory()) {
              await walkRoot(
                target.realPath,
                target.root,
                config,
                ({ realPath, relPath }) => scanFile(realPath, relPath),
                false,
              );
            }
          } else {
            for (const root of roots) {
              await walkRoot(
                root,
                root,
                config,
                ({ realPath, relPath }) => scanFile(realPath, relPath),
                false,
              );
              if (truncated) break;
            }
          }

          return { matches, truncated };
        },
        catch: (error) => toolError(error instanceof Error ? error.message : String(error)),
      }),
  });

  return Namespace.make({
    description:
      "Read-only workspace file inspection (glob, grep, read) confined to workspace roots with .env secret denylist.",
    tools: {
      read: readTool,
      glob: globTool,
      grep: grepTool,
    },
  });
}
