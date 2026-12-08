import dns from "node:dns/promises";
import net from "node:net";

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "_ga",
]);

export interface UrlValidationResult {
  valid: boolean;
  url?: URL;
  normalizedUrl?: string;
  domain?: string;
  error?: string;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  if (normalized.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(normalized.slice(7));
  }

  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fe80:") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
      return true; // link-local fe80::/10
    }
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) {
      return true; // unique local fc00::/7
    }
    if (normalized.startsWith("ff")) return true; // multicast
    return false;
  }

  return true;
}

export function validateExternalUrlSyntax(rawUrl: string): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: "URL cannot be empty." };
  }
  if (trimmed.length > 2048) {
    return { valid: false, error: "URL exceeds maximum length of 2048 characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: "Invalid URL format. Include https:// or http://." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { valid: false, error: `Unsupported protocol "${parsed.protocol}". Only http/https allowed.` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: "URLs containing embedded credentials are not allowed." };
  }

  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    return { valid: false, error: `Port "${parsed.port}" is blocked for security reasons.` };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return { valid: false, error: `Internal hostname "${host}" is blocked.` };
  }

  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    return { valid: false, error: `Private or reserved IP address "${host}" is blocked.` };
  }

  const normalized = normalizeProductUrl(parsed);
  return {
    valid: true,
    url: parsed,
    normalizedUrl: normalized,
    domain: host.replace(/^www\./, ""),
  };
}

export function normalizeProductUrl(parsed: URL): string {
  const copy = new URL(parsed.toString());
  copy.hash = "";
  for (const key of Array.from(copy.searchParams.keys())) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) {
      copy.searchParams.delete(key);
    }
  }
  if (copy.pathname.length > 1 && copy.pathname.endsWith("/")) {
    copy.pathname = copy.pathname.slice(0, -1);
  }
  return copy.toString();
}

/**
 * Resolves DNS and confirms no returned A/AAAA record points to a private/loopback/metadata IP.
 */
export async function assertSafeRemoteUrl(rawUrl: string): Promise<URL> {
  const syntax = validateExternalUrlSyntax(rawUrl);
  if (!syntax.valid || !syntax.url) {
    throw new SsrfBlockedError(syntax.error ?? "Invalid URL");
  }

  const host = syntax.url.hostname;
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new SsrfBlockedError(`Blocked IP address: ${host}`);
    }
    return syntax.url;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(host, { all: true });
  } catch (err) {
    throw new Error(`DNS lookup failed for "${host}": ${(err as Error).message}`);
  }

  if (!records.length) {
    throw new Error(`No DNS records resolved for "${host}".`);
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new SsrfBlockedError(
        `Domain "${host}" resolved to restricted IP "${rec.address}".`,
      );
    }
  }

  return syntax.url;
}

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}
