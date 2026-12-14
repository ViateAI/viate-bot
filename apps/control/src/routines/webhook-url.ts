import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import https from "node:https";

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

export function privateWebhooksAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VB_ALLOW_PRIVATE_ALERT_WEBHOOKS === "1";
}

/** 保存和发送前都要过。默认拒绝环回、私网、链路本地和元数据地址。 */
export async function assertPublicHttpsUrl(
  raw: string,
  options: { resolve?: (host: string) => Promise<string[]>; allowPrivate?: boolean } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError("需要 https 地址");
  }
  if (url.username || url.password) throw new WebhookUrlError("地址不能包含凭据");
  if (url.protocol !== "https:") throw new WebhookUrlError("只允许 https");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new WebhookUrlError("需要 https 地址");
  if (options.allowPrivate) return url;
  if (host === "localhost" || host.endsWith(".localhost")) throw new WebhookUrlError("不允许访问该地址");
  const addresses = isIP(host) ? [host] : await (options.resolve ?? resolvePublic)(host);
  if (addresses.length === 0) throw new WebhookUrlError("地址无法解析");
  for (const address of addresses) {
    if (isBlockedAddress(address)) throw new WebhookUrlError("不允许访问该地址");
  }
  return url;
}

/** 发包前再解析一次。第二次落到私网就拒绝，并返回要钉死的公网地址。 */
export async function resolvePinnedAddress(
  url: URL,
  options: { resolve?: (host: string) => Promise<string[]>; allowPrivate?: boolean } = {},
): Promise<string | undefined> {
  if (options.allowPrivate) return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const addresses = isIP(host) ? [host] : await (options.resolve ?? resolvePublic)(host);
  if (addresses.length === 0 || addresses.some((address) => isBlockedAddress(address))) throw new WebhookUrlError("不允许访问该地址");
  return addresses[0];
}

export function postPinnedHttps(url: URL, address: string, body: string, headers: Record<string, string>): Promise<{ ok: boolean; status: number }> {
  const family = isIP(address) === 6 ? 6 : 4;
  const { promise, resolve, reject } = Promise.withResolvers<{ ok: boolean; status: number }>();
  const req = https.request({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || 443,
    path: `${url.pathname}${url.search}`,
    method: "POST",
    headers,
    servername: url.hostname,
    lookup: (_hostname, _options, callback) => {
      callback(null, address, family);
    },
    timeout: 10_000,
  }, (res) => {
    res.resume();
    const status = res.statusCode ?? 500;
    resolve({ ok: status < 400, status });
  });
  req.on("error", reject);
  req.on("timeout", () => req.destroy(new Error("外发超时")));
  req.end(body);
  return promise;
}

async function resolvePublic(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export function isBlockedAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(normalized) === 4) return ipv4Blocked(normalized);
  const groups = expandIpv6(normalized);
  if (!groups) return true;
  if (groups.every((group) => group === 0) || (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1)) return true;
  const first = groups[0] ?? 0;
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return true;
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const compatible = groups.slice(0, 6).every((group) => group === 0);
  if (mapped || compatible) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return ipv4Blocked(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  return false;
}

function ipv4Blocked(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function expandIpv6(address: string): number[] | undefined {
  if (address.includes("::") && address.split("::").length !== 2) return undefined;
  const [head = "", tail = ""] = address.split("::");
  const left = parseIpv6Side(head);
  const right = address.includes("::") ? parseIpv6Side(tail) : undefined;
  if (!left || (address.includes("::") && !right)) return undefined;
  if (!address.includes("::")) return left.length === 8 ? left : undefined;
  const rest = right ?? [];
  const missing = 8 - left.length - rest.length;
  if (missing < 0) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...rest];
}

function parseIpv6Side(part: string): number[] | undefined {
  if (!part) return [];
  const groups: number[] = [];
  for (const piece of part.split(":")) {
    if (piece.includes(".")) {
      const bytes = piece.split(".").map((item) => Number(item));
      if (bytes.length !== 4 || bytes.some((item) => !Number.isInteger(item) || item < 0 || item > 255)) return undefined;
      groups.push(((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0), ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0));
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(piece)) return undefined;
    groups.push(Number.parseInt(piece, 16));
  }
  return groups;
}
