import * as cheerio from "cheerio";
import { slugifyHandle } from "~/lib/ids";
import { sanitizeProductHtml } from "~/lib/sanitize";
import { normalizeProductUrl } from "../urlSecurity";
import { parseNumber } from "./genericStructured";
import type {
  ExtractedCollection,
  ExtractedImage,
  ExtractedOption,
  ExtractedProduct,
  ExtractedVariant,
  ExtractionWarning,
  FetcherFn,
  SourceAdapter,
} from "../types";

interface ShopifyPublicJsonProduct {
  id?: number;
  title?: string;
  body_html?: string | null;
  vendor?: string | null;
  product_type?: string | null;
  handle?: string | null;
  tags?: string[] | string;
  options?: Array<{ name?: string; position?: number; values?: string[] }>;
  images?: Array<{ id?: number; src?: string; alt?: string | null; position?: number }>;
  variants?: Array<{
    id?: number;
    title?: string;
    option1?: string | null;
    option2?: string | null;
    option3?: string | null;
    sku?: string | null;
    barcode?: string | null;
    price?: string | number;
    compare_at_price?: string | number | null;
    grams?: number | null;
    weight?: number | null;
    weight_unit?: string | null;
    requires_shipping?: boolean;
    taxable?: boolean;
    image_id?: number | null;
    position?: number;
    available?: boolean;
  }>;
}

export function extractShopifyHandle(url: URL): string | null {
  const match = url.pathname.match(/\/products\/([^/?#.]+)(?:\.json|\.js)?/i);
  return match ? decodeURIComponent(match[1]) : null;
}

export function extractShopifyCollectionHandle(url: URL): string | null {
  if (/\/products\//i.test(url.pathname)) return null;
  const match = url.pathname.match(/\/collections\/([^/?#.]+)/i);
  return match ? decodeURIComponent(match[1]) : null;
}

interface ShopifyPublicJsonCollection {
  id?: number;
  handle?: string;
  title?: string;
  body_html?: string | null;
  image?: { src?: string | null } | null;
}

function formatHandleAsTitle(handle: string): string {
  return handle
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export async function extractShopifyCollectionMetadata(
  url: URL,
  fetcher: FetcherFn,
): Promise<ExtractedCollection | null> {
  const collectionHandle = extractShopifyCollectionHandle(url);
  if (!collectionHandle) return null;

  try {
    const endpoint = `${url.origin}/collections/${encodeURIComponent(collectionHandle)}.json`;
    const res = await fetcher(endpoint, { accept: "application/json" });
    const parsed = JSON.parse(res.body) as { collection?: ShopifyPublicJsonCollection };
    if (parsed.collection?.title) {
      const imgSrc = parsed.collection.image?.src?.trim() || null;
      return {
        title: parsed.collection.title.trim(),
        handle: slugifyHandle(parsed.collection.handle || parsed.collection.title),
        descriptionHtml: sanitizeProductHtml(parsed.collection.body_html || ""),
        imageUrl: imgSrc && /^https?:\/\//i.test(imgSrc) ? imgSrc : null,
        sourceUrl: url.toString(),
      };
    }
  } catch {
    // Some collections (e.g. /collections/all) do not expose .json; fallback cleanly
  }

  return {
    title: formatHandleAsTitle(collectionHandle) || "Imported Collection",
    handle: slugifyHandle(collectionHandle),
    descriptionHtml: "",
    imageUrl: null,
    sourceUrl: url.toString(),
  };
}

export async function extractShopifyStoreOrCollectionProducts(
  url: URL,
  fetcher: FetcherFn,
  limit = 5,
): Promise<ExtractedProduct[]> {
  const safeLimit = Math.max(1, Math.min(1000, limit));
  const collectionHandle = extractShopifyCollectionHandle(url);
  const baseEndpoint = collectionHandle
    ? `${url.origin}/collections/${encodeURIComponent(collectionHandle)}/products.json`
    : `${url.origin}/products.json`;

  const collected: ShopifyPublicJsonProduct[] = [];
  const seenHandles = new Set<string>();
  let page = 1;

  while (collected.length < safeLimit) {
    const remaining = safeLimit - collected.length;
    const perPage = Math.min(250, remaining);
    const sep = baseEndpoint.includes("?") ? "&" : "?";
    const endpoint =
      page === 1 ? `${baseEndpoint}${sep}limit=${perPage}` : `${baseEndpoint}${sep}limit=${perPage}&page=${page}`;

    const res = await fetcher(endpoint, { accept: "application/json" });
    const parsed = JSON.parse(res.body) as { products?: ShopifyPublicJsonProduct[] };
    const batch = Array.isArray(parsed.products) ? parsed.products : [];

    if (batch.length === 0) {
      if (page === 1) {
        throw new Error("No products returned from Shopify public store feed.");
      }
      break;
    }

    let newlyAdded = 0;
    for (const item of batch) {
      const key = item.handle || String(item.id || collected.length);
      if (seenHandles.has(key)) continue;
      seenHandles.add(key);
      collected.push(item);
      newlyAdded += 1;
      if (collected.length >= safeLimit) break;
    }

    if (batch.length < perPage || newlyAdded === 0 || page >= 10) {
      break;
    }
    page += 1;
  }

  return collected.slice(0, safeLimit).map((raw) => {
    const productUrl = new URL(
      `${url.origin}/products/${encodeURIComponent(raw.handle || slugifyHandle(raw.title || "product"))}`,
    );
    return normalizeShopifyJsonProduct(raw, productUrl);
  });
}

export function normalizeShopifyJsonProduct(
  raw: ShopifyPublicJsonProduct,
  pageUrl: URL,
  seoMeta?: { seoTitle?: string; seoDescription?: string },
): ExtractedProduct {
  const warnings: ExtractionWarning[] = [];
  const title = raw.title?.trim() || "Untitled Shopify Product";
  const handle = slugifyHandle(raw.handle || title);
  const descriptionHtml = sanitizeProductHtml(raw.body_html || "");

  const imageMap = new Map<number, ExtractedImage>();
  const images: ExtractedImage[] = (raw.images ?? [])
    .filter((img) => typeof img.src === "string" && img.src.trim().length > 0)
    .map((img, idx) => {
      const normalized: ExtractedImage = {
        sourceUrl: img.src!.trim(),
        altText: (img.alt ?? "").trim(),
        position: img.position ?? idx + 1,
        externalId: img.id ? String(img.id) : undefined,
      };
      if (img.id) {
        imageMap.set(img.id, normalized);
      }
      return normalized;
    });

  if (images.length === 0) {
    warnings.push({
      field: "images",
      message: "No product images were present in the Shopify public JSON feed.",
      severity: "warning",
    });
  }

  const options: ExtractedOption[] = (raw.options ?? [])
    .filter((opt) => !(opt.name === "Title" && opt.values?.length === 1 && opt.values[0] === "Default Title"))
    .slice(0, 3)
    .map((opt, idx) => ({
      name: opt.name?.trim() || `Option ${idx + 1}`,
      position: opt.position ?? idx + 1,
      values: Array.isArray(opt.values) ? opt.values.map(String) : [],
    }));

  const variants: ExtractedVariant[] = (raw.variants ?? []).map((v, idx) => {
    const linkedImage = v.image_id ? imageMap.get(v.image_id) : undefined;
    const compareRaw = v.compare_at_price !== null && v.compare_at_price !== undefined
      ? parseNumber(v.compare_at_price, 0)
      : 0;
    const price = parseNumber(v.price, 0);
    const grams = typeof v.grams === "number" && v.grams > 0 ? v.grams : null;

    return {
      title: v.title?.trim() || "Default Title",
      option1: v.option1 ?? null,
      option2: v.option2 ?? null,
      option3: v.option3 ?? null,
      sku: (v.sku ?? "").trim(),
      barcode: (v.barcode ?? "").trim(),
      price,
      compareAtPrice: compareRaw > 0 ? compareRaw : null,
      cost: null,
      weight: grams ?? (typeof v.weight === "number" ? v.weight : null),
      weightUnit: grams ? "GRAMS" : "KILOGRAMS",
      inventoryQuantity: v.available === false ? 0 : 10,
      inventoryPolicy: "DENY",
      requiresShipping: v.requires_shipping ?? true,
      taxable: v.taxable ?? true,
      imageSourceUrl: linkedImage?.sourceUrl ?? null,
      position: v.position ?? idx + 1,
    };
  });

  if (variants.length === 0) {
    variants.push({
      title: "Default Title",
      option1: "Default Title",
      option2: null,
      option3: null,
      sku: "",
      barcode: "",
      price: 0,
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
    warnings.push({
      field: "variants",
      message: "No variants found in source JSON; created a default variant.",
      severity: "warning",
    });
  }

  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => String(t).trim()).filter(Boolean)
    : typeof raw.tags === "string"
      ? raw.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

  warnings.push({
    field: "cost",
    message: "Supplier cost per item and exact stock counts are private in Shopify storefronts.",
    severity: "info",
  });

  const plainSnippet = descriptionHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  return {
    sourceUrl: pageUrl.toString(),
    normalizedUrl: normalizeProductUrl(pageUrl),
    sourceDomain: pageUrl.hostname.replace(/^www\./, ""),
    sourcePlatform: "SHOPIFY",
    title,
    descriptionHtml,
    vendor: (raw.vendor ?? "").trim(),
    productType: (raw.product_type ?? "").trim(),
    category: (raw.product_type ?? "").trim(),
    handle,
    tags,
    status: "DRAFT",
    seoTitle: (seoMeta?.seoTitle || title).slice(0, 70),
    seoDescription: (seoMeta?.seoDescription || plainSnippet).slice(0, 320),
    options,
    variants,
    images,
    warnings,
    rawPayload: raw,
  };
}

export const ShopifyPublicAdapter: SourceAdapter = {
  platform: "SHOPIFY",
  canHandle(url: URL, htmlPreview?: string): boolean {
    if (/\/products\/[^/?#]+/i.test(url.pathname)) return true;
    if (htmlPreview && (htmlPreview.includes("Shopify.shop") || htmlPreview.includes("cdn.shopify.com"))) {
      return true;
    }
    return false;
  },
  async extract(url: URL, fetcher: FetcherFn): Promise<ExtractedProduct> {
    const handle = extractShopifyHandle(url);
    if (!handle) {
      throw new Error("Shopify product handle could not be resolved from URL.");
    }

    const jsonEndpoint = `${url.origin}/products/${encodeURIComponent(handle)}.json`;
    const jsonRes = await fetcher(jsonEndpoint, { accept: "application/json" });
    const parsed = JSON.parse(jsonRes.body) as { product?: ShopifyPublicJsonProduct };
    if (!parsed.product) {
      throw new Error("Shopify product JSON payload was missing the `product` object.");
    }

    let seoMeta: { seoTitle?: string; seoDescription?: string } | undefined;
    try {
      const htmlRes = await fetcher(url.toString(), { accept: "text/html" });
      const $ = cheerio.load(htmlRes.body);
      seoMeta = {
        seoTitle: $("title").text().trim() || undefined,
        seoDescription: $('meta[name="description"]').attr("content")?.trim() || undefined,
      };
    } catch {
      // SEO HTML enrichment is optional when .json succeeds
    }

    return normalizeShopifyJsonProduct(parsed.product, url, seoMeta);
  },
};
