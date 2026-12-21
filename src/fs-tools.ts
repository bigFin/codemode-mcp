import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Namespace, Tool, toolError } from "@opencode/codemode";
import { Effect } from "effect";
import { globToRegExp } from "./policy.js";
import type { FsReadOnlyConfig } from "./types.js";

const DEFAULT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".terraform",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "dist",
  ".direnv",
  ".cache",
  ".devenv",
  ".turbo",
  ".ruff_cache",
  ".mypy_cache",
  ".pytest_cache",
]);

const ALLOWED_ENV_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const GREP_CONCURRENCY = 12;
const READ_CHUNK_BYTES = 64 * 1024;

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
 * Extracts a literal leading directory prefix and optional max traversal depth from a glob pattern.
 * Example: `"infra/nixos/dotfiles/kitu/gemini/*.json"` -> `{ prefix: "infra/nixos/dotfiles/kitu/gemini", maxDepth: 0, exact: false }`.
 */
export function analyzeGlobPattern(pattern: string): {
  readonly prefix: string;
  readonly maxDepth: number | undefined;
  readonly exact: boolean;
} {
  const normalized = toPosixPath(pattern).replace(/^\.\//, "").replace(/^\/+/, "");
  if (!normalized) return { prefix: "", maxDepth: undefined, exact: false };

  const hasGlobMeta = (seg: string) => /[*?[\]{}]/.test(seg);
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");

  const firstWild = segments.findIndex(hasGlobMeta);
  if (firstWild === -1) {
    return {
      prefix: segments.join("/"),
      maxDepth: 0,
      exact: true,
    };
  }

  const prefix = segments.slice(0, firstWild).join("/");
  const remainder = segments.slice(firstWild);
  const hasDoubleStar = remainder.some((seg) => seg.includes("**"));
  // If pattern has no slash at all (e.g. "*.ts"), matchPathGlob matches basename at any depth.
  const isBareBasenameGlob = firstWild === 0 && segments.length === 1;
  const maxDepth = hasDoubleStar || isBareBasenameGlob ? undefined : remainder.length - 1;

  return { prefix, maxDepth, exact: false };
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

type WalkOptions = {
  readonly includeIgnoredDirs?: boolean;
  readonly maxDepth?: number;
};

/**
 * Walks a realpath-verified directory inside `rootReal`.
 * Only calls `realpath()` + `stat()` on symlinks — regular entries rely on `Dirent` types
 * since `currentDir` is already a canonical realpath inside `rootReal`.
 */
async function walkRoot(
  startReal: string,
  rootReal: string,
  config: FsReadOnlyConfig,
  onFile: (entry: { realPath: string; relPath: string }) => Promise<boolean> | boolean,
  options: WalkOptions = {},
): Promise<void> {
  const includeIgnored = options.includeIgnoredDirs ?? false;
  const maxDepth = options.maxDepth;
  const visitedDirs = new Set<string>();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: startReal, depth: 0 }];

  while (queue.length > 0) {
    const { dir: currentDir, depth } = queue.shift()!;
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

      if (isSecretOrDeniedPath(relPreliminary, config)) {
        continue;
      }

      if (entry.isSymbolicLink()) {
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
          if (!includeIgnored && DEFAULT_SKIP_DIRS.has(path.basename(realTarget))) {
            continue;
          }
          if (maxDepth === undefined || depth < maxDepth) {
            queue.push({ dir: realTarget, depth: depth + 1 });
          }
        } else if (targetStat.isFile()) {
          const keepGoing = await onFile({ realPath: realTarget, relPath: relPreliminary });
          if (!keepGoing) return;
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (!includeIgnored && DEFAULT_SKIP_DIRS.has(entry.name)) {
          continue;
        }
        if (maxDepth === undefined || depth < maxDepth) {
          queue.push({ dir: fullPath, depth: depth + 1 });
        }
        continue;
      }

      if (entry.isFile()) {
        const keepGoing = await onFile({ realPath: fullPath, relPath: relPreliminary });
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
    throw new Error(
      `File exceeds maxBytes limit (${fileStat.size} > ${maxBytes} bytes). Pass offset and limit to read a slice.`,
    );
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

/**
 * Streams a file in chunks to read a line slice (`offset` / `limit`) without loading or rejecting
 * large files that exceed `maxBytes` overall. Still caps the returned slice to `maxBytes`.
 */
async function readFileSlice(
  realPath: string,
  options: { offset?: number; limit?: number; maxBytes: number },
): Promise<{
  content: string;
  startLine: number;
  endLine: number;
  truncated: boolean;
  totalLines?: number;
}> {
  const fileStat = await stat(realPath);
  if (!fileStat.isFile()) {
    throw new Error(`"${realPath}" is not a regular file.`);
  }

  const hasSlice = options.offset !== undefined || options.limit !== undefined;
  if (!hasSlice) {
    const text = await readBoundedTextFile(realPath, options.maxBytes);
    const lines = text.split(/\r?\n/);
    return {
      content: text,
      startLine: 1,
      endLine: lines.length,
      totalLines: lines.length,
      truncated: false,
    };
  }

  const startLine = Math.max(1, options.offset ?? 1);
  const targetEndLine = options.limit !== undefined ? startLine + options.limit - 1 : Number.POSITIVE_INFINITY;

  const handle = await open(realPath, "r");
  try {
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    const collected: string[] = [];
    let collectedBytes = 0;
    let fileOffset = 0;
    let currentLine = 1;
    let pending = "";
    let probedBinary = false;
    let reachedEof = false;
    let truncated = false;

    const processLine = (rawLine: string): boolean => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const lineNumber = currentLine;
      currentLine += 1;

      if (lineNumber < startLine) {
        return true;
      }
      if (lineNumber > targetEndLine) {
        truncated = true;
        return false;
      }

      const lineBytes = Buffer.byteLength(line, "utf8") + (collected.length > 0 ? 1 : 0);
      if (collectedBytes + lineBytes > options.maxBytes) {
        if (collected.length === 0) {
          // Return prefix of a single oversized line rather than empty output
          const clipped = Buffer.from(line, "utf8").subarray(0, options.maxBytes).toString("utf8");
          collected.push(clipped);
          collectedBytes = Buffer.byteLength(clipped, "utf8");
        }
        truncated = true;
        return false;
      }

      collected.push(line);
      collectedBytes += lineBytes;
      return true;
    };

    let stopEarly = false;
    while (!stopEarly) {
      const { bytesRead } = await handle.read(chunkBuf, 0, READ_CHUNK_BYTES, fileOffset);
      if (bytesRead === 0) {
        reachedEof = true;
        break;
      }
      fileOffset += bytesRead;

      if (!probedBinary) {
        probedBinary = true;
        const probeLen = Math.min(bytesRead, 4096);
        for (let i = 0; i < probeLen; i++) {
          if (chunkBuf[i] === 0) {
            throw new Error("File appears to be binary and cannot be read as UTF-8 text.");
          }
        }
      }

      const text = pending + decoder.write(chunkBuf.subarray(0, bytesRead));
      let idx = 0;
      let nl = text.indexOf("\n", idx);
      while (nl !== -1) {
        if (!processLine(text.slice(idx, nl))) {
          stopEarly = true;
          break;
        }
        idx = nl + 1;
        nl = text.indexOf("\n", idx);
      }
      pending = text.slice(idx);
    }

    if (!stopEarly) {
      const tail = pending + decoder.end();
      if (tail.length > 0 || fileStat.size === 0 || currentLine === 1) {
        processLine(tail);
      }
    } else if (!truncated && fileOffset < fileStat.size) {
      truncated = true;
    }

    const actualEndLine = collected.length > 0 ? startLine + collected.length - 1 : startLine - 1;
    const totalLines = reachedEof && !stopEarly ? currentLine - 1 : undefined;

    return {
      content: collected.join("\n"),
      startLine,
      endLine: actualEndLine,
      truncated,
      ...(totalLines !== undefined ? { totalLines } : {}),
    };
  } finally {
    await handle.close();
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
}

export function createFsNamespace(config: FsReadOnlyConfig, getRoots: () => readonly string[]) {
  const readTool = Tool.make({
    description:
      "Read a UTF-8 text file inside workspace roots (supports offset/limit slicing on large files; root-jailed, .env denied).",
    input: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to workspace root (or absolute inside a root)." },
        offset: { type: "integer", minimum: 1, description: "1-based starting line number (optional)." },
        limit: { type: "integer", minimum: 1, description: "Maximum number of lines to return (optional)." },
        maxBytes: { type: "integer", minimum: 1, description: "Optional byte cap for the returned slice." },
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
          const slice = await readFileSlice(target.realPath, {
            offset: input.offset,
            limit: input.limit,
            maxBytes: cap,
          });
          return {
            path: target.relPath,
            ...slice,
          };
        },
        catch: (error) => toolError(error instanceof Error ? error.message : String(error)),
      }),
  });

  const globTool = Tool.make({
    description:
      "Find files matching a glob pattern inside workspace roots with static prefix pruning. Skips heavy dirs (.git, node_modules, .terraform, target, .venv, etc.), symlink escapes, and .env secrets.",
    input: {
      type: "object",
      properties: {
        pattern: { type: "string", description: 'Glob pattern such as "**/*.ts" or "src/*.json".' },
        path: { type: "string", description: "Optional subdirectory within workspace roots." },
        cwd: { type: "string", description: "Alias for path (optional subdirectory within workspace roots)." },
        includeIgnored: {
          type: "boolean",
          description: "If true, also traverse default skipped directories like dist/.venv/.terraform.",
        },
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
          const input = (rawInput ?? {}) as {
            pattern: string;
            path?: string;
            cwd?: string;
            includeIgnored?: boolean;
            maxResults?: number;
          };
          if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
            throw new Error("pattern must be a non-empty string.");
          }
          const roots = await resolveAllowedRoots(getRoots());
          const limit = Math.min(input.maxResults ?? config.maxGlobResults, config.maxGlobResults);
          const matches: string[] = [];
          let truncated = false;

          const subPath = input.path ?? input.cwd;
          const baseTargets = subPath
            ? [await resolveJailedPath(subPath, roots, config)]
            : roots.map((root) => ({ realPath: root, root, relPath: "" }));

          const plan = analyzeGlobPattern(input.pattern);

          for (const base of baseTargets) {
            let walkStart = base.realPath;

            if (plan.prefix) {
              const joinedPrefix = base.relPath ? `${base.relPath}/${plan.prefix}` : plan.prefix;
              let resolvedPrefix;
              try {
                resolvedPrefix = await resolveJailedPath(joinedPrefix, [base.root], config);
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                if (msg.startsWith("Path not found:")) {
                  continue;
                }
                throw error;
              }
              const prefixStat = await stat(resolvedPrefix.realPath);
              if (prefixStat.isFile()) {
                const subject = base.relPath
                  ? toPosixPath(path.posix.relative(base.relPath, resolvedPrefix.relPath))
                  : resolvedPrefix.relPath;
                if (matchPathGlob(subject, input.pattern)) {
                  if (matches.length >= limit) {
                    truncated = true;
                    break;
                  }
                  matches.push(resolvedPrefix.relPath);
                }
                continue;
              }
              if (!prefixStat.isDirectory()) {
                continue;
              }
              walkStart = resolvedPrefix.realPath;
            }

            await walkRoot(
              walkStart,
              base.root,
              config,
              ({ relPath }) => {
                const matchSubject = base.relPath
                  ? toPosixPath(path.posix.relative(base.relPath, relPath))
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
              {
                includeIgnoredDirs: input.includeIgnored === true,
                maxDepth: plan.maxDepth,
              },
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
      "Search text files inside workspace roots with a regular expression using bounded parallel reads. Skips binary files, heavy dirs (.git, node_modules, .terraform, target, etc.), and .env secrets.",
    input: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression pattern to search for." },
        path: { type: "string", description: "Optional file or subdirectory to search." },
        glob: { type: "string", description: 'Optional file glob filter, e.g. "**/*.ts".' },
        caseInsensitive: { type: "boolean", description: "Case-insensitive regex match." },
        includeIgnored: {
          type: "boolean",
          description: "If true, also search default skipped directories like dist/.venv/.terraform.",
        },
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
            includeIgnored?: boolean;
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
          const candidates: Array<{ realPath: string; relPath: string }> = [];

          if (input.path) {
            const target = await resolveJailedPath(input.path, roots, config);
            const targetStat = await stat(target.realPath);
            if (targetStat.isFile()) {
              if (!input.glob || matchPathGlob(target.relPath, input.glob)) {
                candidates.push({ realPath: target.realPath, relPath: target.relPath });
              }
            } else if (targetStat.isDirectory()) {
              await walkRoot(
                target.realPath,
                target.root,
                config,
                (entry) => {
                  if (!input.glob || matchPathGlob(entry.relPath, input.glob)) {
                    candidates.push(entry);
                  }
                  return true;
                },
                { includeIgnoredDirs: input.includeIgnored === true },
              );
            }
          } else {
            const globPlan = input.glob ? analyzeGlobPattern(input.glob) : undefined;
            for (const root of roots) {
              let walkStart = root;
              if (globPlan?.prefix) {
                try {
                  const resolved = await resolveJailedPath(globPlan.prefix, [root], config);
                  const st = await stat(resolved.realPath);
                  if (st.isFile()) {
                    if (matchPathGlob(resolved.relPath, input.glob!)) {
                      candidates.push({ realPath: resolved.realPath, relPath: resolved.relPath });
                    }
                    continue;
                  }
                  if (!st.isDirectory()) continue;
                  walkStart = resolved.realPath;
                } catch {
                  continue;
                }
              }

              await walkRoot(
                walkStart,
                root,
                config,
                (entry) => {
                  if (!input.glob || matchPathGlob(entry.relPath, input.glob)) {
                    candidates.push(entry);
                  }
                  return true;
                },
                {
                  includeIgnoredDirs: input.includeIgnored === true,
                  maxDepth: globPlan?.maxDepth,
                },
              );
            }
          }

          const perFileMatches: Array<Array<{ file: string; line: number; text: string }> | undefined> = new Array(
            candidates.length,
          );
          let approxTotal = 0;

          await runWithConcurrency(candidates, GREP_CONCURRENCY, async (entry, idx) => {
            if (approxTotal >= limit) return;
            let content: string;
            try {
              content = await readBoundedTextFile(entry.realPath, config.maxFileBytes);
            } catch {
              return; // Skip binary or oversized files during grep
            }
            if (approxTotal >= limit) return;
            const lines = content.split(/\r?\n/);
            const found: Array<{ file: string; line: number; text: string }> = [];
            for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
              const lineText = lines[lineIdx]!;
              if (regex.test(lineText)) {
                found.push({ file: entry.relPath, line: lineIdx + 1, text: lineText });
                approxTotal += 1;
                if (approxTotal >= limit) break;
              }
            }
            if (found.length > 0) {
              perFileMatches[idx] = found;
            }
          });

          const matches: Array<{ file: string; line: number; text: string }> = [];
          let truncated = false;
          for (const bucket of perFileMatches) {
            if (!bucket) continue;
            for (const m of bucket) {
              if (matches.length >= limit) {
                truncated = true;
                break;
              }
              matches.push(m);
            }
            if (truncated) break;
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
