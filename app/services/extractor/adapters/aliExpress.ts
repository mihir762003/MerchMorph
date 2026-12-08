import { SourceBlockedError } from "../httpClient";
import { extractStructuredFromHtml } from "./genericStructured";
import type { ExtractedProduct, FetcherFn, SourceAdapter } from "../types";

export const AliExpressAdapter: SourceAdapter = {
  platform: "ALIEXPRESS",
  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    return (
      host.endsWith(".aliexpress.com") ||
      host === "aliexpress.com" ||
      host.endsWith(".aliexpress.us") ||
      host === "aliexpress.us"
    );
  },
  async extract(url: URL, fetcher: FetcherFn): Promise<ExtractedProduct> {
    const res = await fetcher(url.toString(), { accept: "text/html" });
    const lower = res.body.slice(0, 32768).toLowerCase();

    if (
      lower.includes("login.aliexpress") ||
      lower.includes("punish-page") ||
      lower.includes("baxia-dialog")
    ) {
      throw new SourceBlockedError(
        "AliExpress returned a login or anti-bot verification page. MerchMorph respects source platform protections and will not bypass them. Export or paste product details via Spreadsheet Manager instead.",
        "CAPTCHA_OR_BOT_BLOCKED",
        res.status,
      );
    }

    const finalUrl = new URL(res.finalUrl || url.toString());
    const extracted = extractStructuredFromHtml(res.body, finalUrl, "ALIEXPRESS");
    extracted.warnings.push({
      field: "variants",
      message:
        "AliExpress dynamic SKU combinations may require review or manual variant completion when not present in public metadata.",
      severity: "info",
    });
    return extracted;
  },
};
