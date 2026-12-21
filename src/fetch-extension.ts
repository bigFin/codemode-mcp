import dns from "node:dns/promises";
import net from "node:net";
import { Extension, Host } from "@opencode/codemode";
import { Effect } from "effect";
import type { FetchExtensionConfig } from "./types.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type FetchInit = {
  readonly method?: string;
  readonly headers?: Record<string, string> | Array<[string, string]>;
  readonly body?: string | Uint8Array;
};

export type DnsResolver = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const defaultDnsResolver: DnsResolver = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

function parseIpv4(ip: string): number[] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return nums;
}

export function isBlockedIpv4(ip: string): boolean {
  const parts = parseIpv4(ip);
  if (!parts) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && parts[2] === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6(ip: string): number[] | undefined {
  const withoutZone = ip.split("%")[0]!.toLowerCase();
  const doubleColon = withoutZone.indexOf("::");
  let left: string[];
  let right: string[];

  if (doubleColon !== -1) {
    if (withoutZone.indexOf("::", doubleColon + 2) !== -1) return undefined;
    const leftStr = withoutZone.slice(0, doubleColon);
    const rightStr = withoutZone.slice(doubleColon + 2);
    left = leftStr ? leftStr.split(":") : [];
    right = rightStr ? rightStr.split(":") : [];
  } else {
    left = withoutZone.split(":");
    right = [];
  }

  // Handle trailing dotted IPv4 inside IPv6 (e.g. ::ffff:127.0.0.1)
  const expandV4Tail = (segments: string[]): string[] | undefined => {
    const last = segments[segments.length - 1];
    if (last && last.includes(".")) {
      const v4 = parseIpv4(last);
      if (!v4) return undefined;
      const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
      const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
      return [...segments.slice(0, -1), hi, lo];
    }
    return segments;
  };

  if (right.length > 0) {
    const nextRight = expandV4Tail(right);
    if (!nextRight) return undefined;
    right = nextRight;
  } else if (left.length > 0) {
    const nextLeft = expandV4Tail(left);
    if (!nextLeft) return undefined;
    left = nextLeft;
  }

  const missing = 8 - (left.length + right.length);
  if (doubleColon === -1 && missing !== 0) return undefined;
  if (doubleColon !== -1 && missing < 0) return undefined;

  const full = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return undefined;

  const words = full.map((seg) => Number.parseInt(seg, 16));
  if (words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)) return undefined;
  return words;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "");
  const version = net.isIP(clean);
  if (version === 4) {
    return isBlockedIpv4(clean);
  }
  if (version === 6) {
    const words = expandIpv6(clean);
    if (!words) return true;

    const allZero = words.every((w) => w === 0);
    if (allZero) return true; // ::
    if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true; // ::1 loopback

    // IPv4-mapped IPv6 ::ffff:a.b.c.d
    if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) {
      const a = words[6]! >> 8;
      const b = words[6]! & 0xff;
      const c = words[7]! >> 8;
      const d = words[7]! & 0xff;
      return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
    }

    const first = words[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (first === 0x2001 && words[1] === 0x0db8) return true; // documentation
    return false;
  }
  return true;
}

function normalizedHostPort(url: URL): string {
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.hostname.toLowerCase()}:${port}`;
}

export function isExplicitLocalhostAllowed(url: URL, allowLocalhost: readonly string[]): boolean {
  const target = normalizedHostPort(url);
  return allowLocalhost.some((entry) => {
    const normalized = entry.trim().toLowerCase();
    return normalized === target;
  });
}

export function matchesAllowedHost(hostname: string, allowHosts: readonly string[]): boolean {
  const lower = hostname.toLowerCase();
  return allowHosts.some((rawPattern) => {
    const pattern = rawPattern.trim().toLowerCase();
    if (pattern === "" || pattern === "*") return false;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".example.com"
      return lower.endsWith(suffix) && lower.length > suffix.length;
    }
    return lower === pattern;
  });
}

export async function validateFetchTarget(
  url: URL,
  config: FetchExtensionConfig,
  resolveDns: DnsResolver = defaultDnsResolver,
): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`fetch only permits http: and https: URLs (got ${url.protocol}).`);
  }
  if (url.username || url.password) {
    throw new Error("fetch does not permit credentials in the URL.");
  }

  const localhostExplicit = isExplicitLocalhostAllowed(url, config.allowLocalhost);
  if (localhostExplicit) {
    return;
  }

  if (!matchesAllowedHost(url.hostname, config.allowHosts)) {
    throw new Error(`fetch blocked: host "${url.hostname}" is not in fetch.allowHosts.`);
  }

  const bareHost = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost)) {
    if (isBlockedIp(bareHost)) {
      throw new Error(`fetch blocked by SSRF protection: "${bareHost}" is a private/local/reserved IP.`);
    }
    return;
  }

  let addresses: ReadonlyArray<{ address: string; family: number }>;
  try {
    addresses = await resolveDns(bareHost);
  } catch (error) {
    throw new Error(
      `DNS lookup failed for "${bareHost}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${bareHost}".`);
  }

  for (const record of addresses) {
    if (isBlockedIp(record.address)) {
      throw new Error(
        `fetch blocked by SSRF protection: "${bareHost}" resolved to private/local/reserved IP ${record.address}.`,
      );
    }
  }
}

async function readBoundedResponseBody(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`fetch response exceeds maxResponseBytes (${declared} > ${maxBytes}).`);
    }
  }

  if (!response.body) {
    return new Uint8Array(new ArrayBuffer(0));
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`fetch response exceeded maxResponseBytes limit (${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function redirectRequest(init: FetchInit, status: number, from: URL, to: URL): FetchInit {
  const method = (init.method ?? "GET").toUpperCase();
  const toGet = status === 303 ? method !== "HEAD" : (status === 301 || status === 302) && method === "POST";
  const headers = new Headers(init.headers);
  if (toGet) {
    for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) {
      headers.delete(h);
    }
  }
  if (from.origin !== to.origin) {
    for (const h of ["authorization", "cookie", "proxy-authorization"]) {
      headers.delete(h);
    }
  }
  return {
    method: toGet ? "GET" : method,
    headers: Array.from(headers.entries()),
    body: toGet ? undefined : init.body,
  };
}

export function createGatedFetchExtension(
  config: FetchExtensionConfig,
  options?: {
    dnsResolver?: DnsResolver;
    fetchImpl?: typeof globalThis.fetch;
  },
) {
  const resolveDns = options?.dnsResolver ?? defaultDnsResolver;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const allowedMethods = new Set(config.allowMethods.map((m) => m.toUpperCase()));

  const guardedFetch = (input: unknown, rawInit?: unknown) =>
    Effect.tryPromise({
      try: async () => {
        if (typeof input !== "string" && !(input instanceof URL)) {
          throw new TypeError("fetch URL must be a string or URL.");
        }
        const init = (rawInit && typeof rawInit === "object" ? rawInit : {}) as FetchInit;
        const initialMethod = (init.method ?? "GET").toUpperCase();
        if (!allowedMethods.has(initialMethod)) {
          throw new Error(
            `fetch blocked: HTTP method "${initialMethod}" is not in allowed methods [${[...allowedMethods].join(", ")}].`,
          );
        }

        if (init.body !== undefined && typeof init.body !== "string" && !(init.body instanceof Uint8Array)) {
          throw new TypeError("fetch body must be a string or Uint8Array.");
        }

        const initialUrl = new URL(String(input).split("#")[0]!);
        await validateFetchTarget(initialUrl, config, resolveDns);

        let currentUrl = initialUrl;
        let currentInit: FetchInit = {
          method: initialMethod,
          ...(init.headers !== undefined ? { headers: init.headers } : {}),
          ...(init.body !== undefined ? { body: init.body } : {}),
        };

        const signal = AbortSignal.timeout(config.timeoutMs);

        for (let redirects = 0; ; redirects++) {
          const response = await fetchImpl(currentUrl.href, {
            method: currentInit.method,
            headers: currentInit.headers,
            body:
              currentInit.method === "GET" || currentInit.method === "HEAD"
                ? undefined
                : (currentInit.body as BodyInit | undefined),
            credentials: "omit",
            redirect: "manual",
            signal,
          });

          const location = response.headers.get("location");
          if (!REDIRECT_STATUSES.has(response.status) || location === null) {
            const boundedBody = await readBoundedResponseBody(response, config.maxResponseBytes);
            const headers = new Headers(response.headers);
            headers.delete("content-encoding");
            headers.delete("content-length");
            const bufferedResponse = new Response(
              response.status === 204 || response.status === 304 ? null : boundedBody,
              {
                status: response.status,
                statusText: response.statusText,
                headers,
              },
            );
            return new Extension.StreamingResponse(bufferedResponse, redirects > 0);
          }

          await response.body?.cancel().catch(() => {});
          if (redirects >= config.maxRedirects) {
            throw new Error(`fetch exceeded maxRedirects (${config.maxRedirects}).`);
          }

          const nextUrl = new URL(location, currentUrl);
          nextUrl.hash = "";
          await validateFetchTarget(nextUrl, config, resolveDns);
          currentInit = redirectRequest(currentInit, response.status, currentUrl, nextUrl);
          if (!allowedMethods.has((currentInit.method ?? "GET").toUpperCase())) {
            throw new Error(`fetch redirect method "${currentInit.method}" is not allowed.`);
          }
          currentUrl = nextUrl;
        }
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });

  const globals: Readonly<Record<string, unknown>> = {
    fetch: Host.fn((args) => guardedFetch(args[0], args[1]), {
      type: "async",
    }),
  };

  return Extension.make({
    name: "fetch",
    globals,
  });
}
