import { assertSafeRemoteUrl, SsrfBlockedError } from "./urlSecurity";
import type { FetcherFn } from "./types";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB cap
const MAX_REDIRECTS = 4;

const BOT_BLOCK_MARKERS = [
  "cf-browser-verification",
  "challenge-platform",
  "just a moment...",
  "verify you are human",
  "g-recaptcha",
  "h-captcha",
  "hcaptcha.com/1/api.js",
  "captcha-delivery",
  "datadome",
  "px-captcha",
  "_____tmd_____",
  "x5sec",
];

export class SourceBlockedError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "CAPTCHA_OR_BOT_BLOCKED"
      | "AUTH_REQUIRED"
      | "RATE_LIMITED"
      | "NOT_FOUND"
      | "NETWORK_ERROR",
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "SourceBlockedError";
  }
}

export function detectAccessRestriction(status: number, body: string): SourceBlockedError | null {
  if (status === 401) {
    return new SourceBlockedError(
      "Source website requires authentication. MerchMorph only imports publicly accessible product pages.",
      "AUTH_REQUIRED",
      status,
    );
  }
  if (status === 404 || status === 410) {
    return new SourceBlockedError(
      `Product page was not found at the source URL (HTTP ${status}).`,
      "NOT_FOUND",
      status,
    );
  }
  if (status === 429) {
    return new SourceBlockedError(
      "Source website rate-limited requests (HTTP 429). Please retry later.",
      "RATE_LIMITED",
      status,
    );
  }

  const lower = body.slice(0, 32768).toLowerCase();
  const hasMarker = BOT_BLOCK_MARKERS.some((marker) => lower.includes(marker));
  if (hasMarker || status === 403 || status === 503) {
    if (hasMarker || status === 403) {
      return new SourceBlockedError(
        `Source website restricted automated access (HTTP ${status} / anti-bot protection). MerchMorph never bypasses CAPTCHAs or access controls; import via spreadsheet instead.`,
        "CAPTCHA_OR_BOT_BLOCKED",
        status,
      );
    }
  }

  return null;
}

function parseRetryAfterMs(headerVal: string | null, attempt: number): number {
  if (headerVal) {
    const secs = Number(headerVal.trim());
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(5000, Math.max(1000, Math.round(secs * 1000)));
    }
  }
  return Math.min(4000, 1500 * (attempt + 1));
}

export const safeRemoteFetch: FetcherFn = async (rawUrl, options = {}) => {
  const timeoutMs = options.timeoutMs ?? 15000;
  let currentUrl = (await assertSafeRemoteUrl(rawUrl)).toString();
  let redirects = 0;
  let rateLimitRetries = 0;

  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "MerchMorphBot/1.0 (+https://merchmorph.app/bot; public-catalog-import)",
          Accept:
            options.accept ??
            "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof SsrfBlockedError) throw err;
      throw new SourceBlockedError(
        `Network error fetching source URL: ${(err as Error).message}`,
        "NETWORK_ERROR",
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      redirects += 1;
      if (redirects > MAX_REDIRECTS) {
        throw new SourceBlockedError("Too many HTTP redirects while fetching source URL.", "NETWORK_ERROR");
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new SourceBlockedError("Invalid HTTP redirect without Location header.", "NETWORK_ERROR", response.status);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = (await assertSafeRemoteUrl(nextUrl)).toString();
      continue;
    }

    if (response.status === 429 && rateLimitRetries < 2) {
      const waitMs = parseRetryAfterMs(response.headers.get("retry-after"), rateLimitRetries);
      rateLimitRetries += 1;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    const contentLength = Number(response.headers.get("content-length") || "0");
    if (contentLength > MAX_RESPONSE_BYTES) {
      throw new SourceBlockedError(
        `Source response exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes).`,
        "NETWORK_ERROR",
        response.status,
      );
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_RESPONSE_BYTES) {
      throw new SourceBlockedError(
        `Source response body exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes).`,
        "NETWORK_ERROR",
        response.status,
      );
    }

    const body = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    const restriction = detectAccessRestriction(response.status, body);
    if (restriction) {
      throw restriction;
    }

    if (response.status >= 400) {
      throw new SourceBlockedError(
        `Source server returned HTTP ${response.status}.`,
        "NETWORK_ERROR",
        response.status,
      );
    }

    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      body,
      finalUrl: currentUrl,
    };
  }
};
