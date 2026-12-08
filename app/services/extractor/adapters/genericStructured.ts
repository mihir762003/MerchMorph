import * as cheerio from "cheerio";
import { slugifyHandle } from "~/lib/ids";
import { sanitizeProductHtml } from "~/lib/sanitize";
import { normalizeProductUrl } from "../urlSecurity";
import type {
  ExtractedImage,
  ExtractedOption,
  ExtractedProduct,
  ExtractedVariant,
  ExtractionWarning,
  FetcherFn,
  SourceAdapter,
} from "../types";

export function parseNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const cleaned = value.replace(/[^0-9.-]/g, "");
    const parsed = Number.parseFloat(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function extractJsonLdProducts($: cheerio.CheerioAPI): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length > 0) {
        const node = queue.shift();
        if (!node || typeof node !== "object") continue;
        const obj = node as Record<string, unknown>;
        if (Array.isArray(obj["@graph"])) {
          queue.push(...obj["@graph"]);
        }
        const typeVal = obj["@type"];
        const types = Array.isArray(typeVal) ? typeVal : [typeVal];
        if (types.some((t) => t === "Product" || t === "ProductGroup")) {
          results.push(obj);
        }
      }
    } catch {
      // Ignore malformed JSON-LD script blocks
    }
  });
  return results;
}

function normalizeImageUrls(rawImages: unknown, baseUrl: URL): ExtractedImage[] {
  const urls: string[] = [];
  const pushItem = (item: unknown) => {
    if (typeof item === "string" && item.trim()) {
      urls.push(item.trim());
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      if (typeof obj.url === "string") urls.push(obj.url.trim());
      else if (typeof obj.contentUrl === "string") urls.push(obj.contentUrl.trim());
    }
  };

  if (Array.isArray(rawImages)) {
    rawImages.forEach(pushItem);
  } else if (rawImages) {
    pushItem(rawImages);
  }

  const seen = new Set<string>();
  const images: ExtractedImage[] = [];
  for (const raw of urls) {
    try {
      const resolved = new URL(raw, baseUrl).toString();
      if (!seen.has(resolved) && (resolved.startsWith("https://") || resolved.startsWith("http://"))) {
        seen.add(resolved);
        images.push({
          sourceUrl: resolved,
          altText: "",
          position: images.length + 1,
        });
      }
    } catch {
      // Skip invalid URL
    }
  }
  return images;
}

export function extractStructuredFromHtml(
  html: string,
  pageUrl: URL,
  platform: ExtractedProduct["sourcePlatform"],
): ExtractedProduct {
  const $ = cheerio.load(html);
  const warnings: ExtractionWarning[] = [];
  const ldProducts = extractJsonLdProducts($);
  const primaryLd = ldProducts[0];

  const ogTitle = $('meta[property="og:title"]').attr("content")?.trim();
  const metaTitle = $("title").text().trim();
  const h1Title = $("h1").first().text().trim();
  const title =
    (typeof primaryLd?.name === "string" && primaryLd.name.trim()) ||
    ogTitle ||
    h1Title ||
    metaTitle ||
    "Untitled Imported Product";

  if (!primaryLd?.name && !ogTitle && !h1Title) {
    warnings.push({
      field: "title",
      message: "Product title could not be reliably extracted from structured metadata.",
      severity: "warning",
    });
  }

  const rawDesc =
    (typeof primaryLd?.description === "string" && primaryLd.description) ||
    $('meta[property="og:description"]').attr("content") ||
    $('meta[name="description"]').attr("content") ||
    "";
  const descriptionHtml = sanitizeProductHtml(rawDesc);

  const brandObj = primaryLd?.brand as Record<string, unknown> | string | undefined;
  const vendor =
    (typeof brandObj === "string" ? brandObj : typeof brandObj?.name === "string" ? brandObj.name : "") ||
    $('meta[property="product:brand"]').attr("content")?.trim() ||
    "";

  const productType =
    (typeof primaryLd?.category === "string" ? primaryLd.category.trim() : "") ||
    $('meta[property="product:category"]').attr("content")?.trim() ||
    "";

  let images = normalizeImageUrls(primaryLd?.image, pageUrl);
  $('meta[property="og:image"], meta[property="og:image:secure_url"]').each((_, el) => {
    const content = $(el).attr("content")?.trim();
    if (!content) return;
    try {
      const resolved = new URL(content, pageUrl).toString();
      if (!images.some((img) => img.sourceUrl === resolved)) {
        images.push({ sourceUrl: resolved, altText: title, position: images.length + 1 });
      }
    } catch {
      // Ignore malformed og:image
    }
  });

  if (images.length === 0) {
    warnings.push({
      field: "images",
      message: "No product images were found in structured product metadata.",
      severity: "warning",
    });
  }

  const offersRaw = primaryLd?.offers;
  const offersList: Record<string, unknown>[] = Array.isArray(offersRaw)
    ? (offersRaw as Record<string, unknown>[])
    : offersRaw && typeof offersRaw === "object"
      ? [offersRaw as Record<string, unknown>]
      : [];

  const variants: ExtractedVariant[] = [];
  const hasVariantsArray = Array.isArray(primaryLd?.hasVariant)
    ? (primaryLd?.hasVariant as Record<string, unknown>[])
    : [];

  if (hasVariantsArray.length > 0) {
    hasVariantsArray.forEach((v, idx) => {
      const vOffer = (Array.isArray(v.offers) ? v.offers[0] : v.offers) as
        | Record<string, unknown>
        | undefined;
      const price = parseNumber(vOffer?.price ?? vOffer?.lowPrice, 0);
      const variantName = typeof v.name === "string" && v.name.trim() ? v.name.trim() : `Variant ${idx + 1}`;
      const vImages = normalizeImageUrls(v.image, pageUrl);
      const vImageUrl = vImages[0]?.sourceUrl ?? null;
      if (vImageUrl && !images.some((img) => img.sourceUrl === vImageUrl)) {
        images.push({ sourceUrl: vImageUrl, altText: variantName, position: images.length + 1 });
      }
      variants.push({
        title: variantName,
        option1: variantName,
        option2: null,
        option3: null,
        sku: typeof v.sku === "string" ? v.sku : "",
        barcode: typeof v.gtin13 === "string" ? v.gtin13 : typeof v.gtin === "string" ? v.gtin : "",
        price,
        compareAtPrice: null,
        cost: null,
        weight: null,
        weightUnit: "KILOGRAMS",
        inventoryQuantity: 0,
        inventoryPolicy: "DENY",
        requiresShipping: true,
        taxable: true,
        imageSourceUrl: vImageUrl,
        position: idx + 1,
      });
    });
  } else {
    const firstOffer = offersList[0];
    const metaPrice =
      $('meta[property="product:price:amount"]').attr("content") ??
      $('meta[property="og:price:amount"]').attr("content");
    const price = parseNumber(firstOffer?.price ?? firstOffer?.lowPrice ?? metaPrice, 0);
    const sku =
      (typeof primaryLd?.sku === "string" && primaryLd.sku) ||
      (typeof firstOffer?.sku === "string" && firstOffer.sku) ||
      "";
    const barcode =
      (typeof primaryLd?.gtin13 === "string" && primaryLd.gtin13) ||
      (typeof primaryLd?.gtin === "string" && primaryLd.gtin) ||
      "";

    if (price <= 0) {
      warnings.push({
        field: "price",
        message: "Selling price could not be detected automatically; defaulted to 0.00 for review.",
        severity: "warning",
      });
    }

    variants.push({
      title: "Default Title",
      option1: "Default Title",
      option2: null,
      option3: null,
      sku,
      barcode,
      price,
      compareAtPrice: null,
      cost: null,
      weight: null,
      weightUnit: "KILOGRAMS",
      inventoryQuantity: 0,
      inventoryPolicy: "DENY",
      requiresShipping: true,
      taxable: true,
      imageSourceUrl: images[0]?.sourceUrl ?? null,
      position: 1,
    });
  }

  const options: ExtractedOption[] =
    variants.length > 1
      ? [
          {
            name: "Option",
            position: 1,
            values: Array.from(new Set(variants.map((v) => v.option1 || v.title))),
          },
        ]
      : [];

  warnings.push({
    field: "cost",
    message: "Supplier cost per item is not exposed on public storefronts.",
    severity: "info",
  });

  const seoTitle = metaTitle || title;
  const seoDescription =
    $('meta[name="description"]').attr("content")?.trim() ||
    $('meta[property="og:description"]').attr("content")?.trim() ||
    "";

  const pathHandle = pageUrl.pathname.split("/").filter(Boolean).pop() ?? title;

  return {
    sourceUrl: pageUrl.toString(),
    normalizedUrl: normalizeProductUrl(pageUrl),
    sourceDomain: pageUrl.hostname.replace(/^www\./, ""),
    sourcePlatform: platform,
    title,
    descriptionHtml,
    vendor,
    productType,
    category: productType,
    handle: slugifyHandle(pathHandle || title),
    tags: [],
    status: "DRAFT",
    seoTitle: seoTitle.slice(0, 70),
    seoDescription: seoDescription.slice(0, 320),
    options,
    variants,
    images,
    warnings,
    rawPayload: { jsonLdCount: ldProducts.length, primaryLd: primaryLd ?? null },
  };
}

export function hasSingleProductSignals(html: string): boolean {
  const $ = cheerio.load(html);
  if (extractJsonLdProducts($).length > 0) return true;
  const ogType = ($('meta[property="og:type"]').attr("content") || "").toLowerCase();
  if (ogType.includes("product")) return true;
  if (
    $('meta[property="product:price:amount"]').attr("content") ||
    $('meta[property="og:price:amount"]').attr("content")
  ) {
    return true;
  }
  return false;
}

export const GenericStructuredAdapter: SourceAdapter = {
  platform: "GENERIC",
  canHandle() {
    return true;
  },
  async extract(url, fetcher: FetcherFn) {
    const res = await fetcher(url.toString(), {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
    });
    const finalUrl = new URL(res.finalUrl || url.toString());
    if (!hasSingleProductSignals(res.body)) {
      throw new Error(
        `No product details found at "${finalUrl.toString()}". Please paste a direct product page URL or a supported Shopify/WooCommerce store or collection URL.`,
      );
    }
    return extractStructuredFromHtml(res.body, finalUrl, "GENERIC");
  },
};
