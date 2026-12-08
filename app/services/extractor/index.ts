import * as cheerio from "cheerio";
import { prisma } from "~/db.server";
import { generateImportId, slugifyHandle } from "~/lib/ids";
import { stringifyJsonSafe } from "~/lib/json";
import { parseShopSettings } from "~/lib/settings";
import { AliExpressAdapter } from "./adapters/aliExpress";
import {
  extractStructuredFromHtml,
  GenericStructuredAdapter,
  hasSingleProductSignals,
} from "./adapters/genericStructured";
import {
  extractShopifyCollectionMetadata,
  extractShopifyHandle,
  extractShopifyStoreOrCollectionProducts,
  ShopifyPublicAdapter,
} from "./adapters/shopifyPublic";
import {
  extractWooCommerceProductFromHtml,
  extractWooCommerceStoreProducts,
  WooCommerceAdapter,
} from "./adapters/wooCommerce";
import { safeRemoteFetch, SourceBlockedError } from "./httpClient";
import { SsrfBlockedError, validateExternalUrlSyntax } from "./urlSecurity";
import type {
  ExtractedCollection,
  ExtractedProduct,
  FetcherFn,
  SourceAdapter,
  SourcePlatform,
} from "./types";

const ADAPTERS: SourceAdapter[] = [
  AliExpressAdapter,
  ShopifyPublicAdapter,
  WooCommerceAdapter,
  GenericStructuredAdapter,
];

export function detectSourcePlatform(rawUrl: string): SourcePlatform {
  const check = validateExternalUrlSyntax(rawUrl);
  if (!check.valid || !check.url) return "GENERIC";
  for (const adapter of ADAPTERS) {
    if (adapter.platform !== "GENERIC" && adapter.canHandle(check.url)) {
      return adapter.platform;
    }
  }
  return "GENERIC";
}

function discoverProductLinksFromHtml(html: string, baseUrl: URL, limit: number): string[] {
  const $ = cheerio.load(html);
  const found = new Set<string>();
  $("a[href]").each((_, el) => {
    if (found.size >= limit) return;
    const href = $(el).attr("href")?.trim();
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.origin !== baseUrl.origin) return;
      if (/\/products\/[^/?#]+/i.test(resolved.pathname) || /\/product\/[^/?#]+/i.test(resolved.pathname)) {
        resolved.hash = "";
        resolved.search = "";
        found.add(resolved.toString());
      }
    } catch {
      // ignore invalid href
    }
  });
  return Array.from(found);
}

/**
 * Extracts either a single product (when given a direct product page URL) OR
 * up to `maxProductsFromStore` products (when given a store homepage or collection URL).
 */
export async function extractProductsFromUrl(
  rawUrl: string,
  options: { maxProductsFromStore?: number; fetcher?: FetcherFn } = {},
): Promise<ExtractedProduct[]> {
  const fetcher = options.fetcher ?? safeRemoteFetch;
  const maxProductsFromStore = Math.max(1, options.maxProductsFromStore ?? 5);

  const validation = validateExternalUrlSyntax(rawUrl);
  if (!validation.valid || !validation.url) {
    throw new Error(validation.error ?? "Invalid product URL.");
  }

  const url = validation.url;

  // 1. Direct single-product URL checks (AliExpress, Shopify /products/<handle>, WooCommerce /product/<slug>)
  if (AliExpressAdapter.canHandle(url)) {
    return [await AliExpressAdapter.extract(url, fetcher)];
  }

  if (extractShopifyHandle(url)) {
    try {
      return [await ShopifyPublicAdapter.extract(url, fetcher)];
    } catch (err) {
      if (err instanceof SourceBlockedError || err instanceof SsrfBlockedError) {
        throw err;
      }
      // Fall through to HTML product probe if /products/<handle>.json wasn't Shopify
    }
  }

  if (/\/product\/[^/?#]+/i.test(url.pathname)) {
    return [await WooCommerceAdapter.extract(url, fetcher)];
  }

  // 2. Store root or collection URL -> try Shopify /products.json or /collections/<handle>/products.json first
  try {
    return await extractShopifyStoreOrCollectionProducts(url, fetcher, maxProductsFromStore);
  } catch (err) {
    if (err instanceof SourceBlockedError || err instanceof SsrfBlockedError) {
      throw err;
    }
  }

  // 3. Probe HTML of the URL
  const htmlRes = await fetcher(url.toString(), { accept: "text/html" });
  const finalUrl = new URL(htmlRes.finalUrl || url.toString());

  // 3a. If page itself has a single-product URL after redirect or single-product structured signals
  if (extractShopifyHandle(finalUrl)) {
    return [await ShopifyPublicAdapter.extract(finalUrl, fetcher)];
  }
  if (WooCommerceAdapter.canHandle(finalUrl, htmlRes.body) && /\/product\/[^/?#]+/i.test(finalUrl.pathname)) {
    return [extractWooCommerceProductFromHtml(htmlRes.body, finalUrl)];
  }

  // 3b. Check WooCommerce store catalog API if site is WooCommerce
  if (WooCommerceAdapter.canHandle(finalUrl, htmlRes.body)) {
    try {
      return await extractWooCommerceStoreProducts(finalUrl, fetcher, maxProductsFromStore);
    } catch {
      // Fallback to link discovery below
    }
  }

  // 3c. Discover product links on store/collection HTML when .json feed is unavailable
  const discoveredLinks = discoverProductLinksFromHtml(
    htmlRes.body,
    finalUrl,
    maxProductsFromStore,
  );
  if (discoveredLinks.length > 0) {
    const results: ExtractedProduct[] = [];
    for (const productLink of discoveredLinks) {
      try {
        const single = await extractProductFromUrl(productLink, fetcher);
        results.push(single);
      } catch {
        // Continue extracting remaining discovered products
      }
    }
    if (results.length > 0) {
      return results;
    }
  }

  // 3d. Only treat the URL as a single generic product if it actually contains Product signals
  if (hasSingleProductSignals(htmlRes.body)) {
    return [extractStructuredFromHtml(htmlRes.body, finalUrl, "GENERIC")];
  }

  throw new Error(
    `No products or public catalog found at "${finalUrl.toString()}". Paste a direct product URL (e.g. /products/item) or a supported Shopify/WooCommerce store or collection URL.`,
  );
}

export async function extractProductFromUrl(
  rawUrl: string,
  fetcher: FetcherFn = safeRemoteFetch,
): Promise<ExtractedProduct> {
  const products = await extractProductsFromUrl(rawUrl, {
    maxProductsFromStore: 1,
    fetcher,
  });
  return products[0];
}

function deriveCollectionTitleFromUrl(url: URL, html?: string): ExtractedCollection {
  let title = "";
  let descriptionHtml = "";
  let imageUrl: string | null = null;

  if (html) {
    const $ = cheerio.load(html);
    title =
      $("h1").first().text().trim() ||
      $('meta[property="og:title"]').attr("content")?.trim() ||
      $("title").text().split("|")[0].split("—")[0].trim() ||
      "";
    const desc =
      $('meta[property="og:description"]').attr("content")?.trim() ||
      $('meta[name="description"]').attr("content")?.trim() ||
      "";
    if (desc) descriptionHtml = `<p>${desc}</p>`;
    const ogImg = $('meta[property="og:image"]').attr("content")?.trim() || "";
    if (/^https?:\/\//i.test(ogImg)) imageUrl = ogImg;
  }

  if (!title) {
    const lastSeg = url.pathname.split("/").filter(Boolean).pop() || url.hostname.replace(/^www\./, "");
    title = lastSeg
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  return {
    title: title || "Imported Collection",
    handle: slugifyHandle(title || "imported-collection"),
    descriptionHtml,
    imageUrl,
    sourceUrl: url.toString(),
  };
}

/**
 * Extracts collection metadata (title, handle, description, image) AND its products
 * from a Shopify/WooCommerce/generic collection or category URL.
 */
export async function extractCollectionFromUrl(
  rawUrl: string,
  options: { maxProducts?: number; fetcher?: FetcherFn } = {},
): Promise<{ collection: ExtractedCollection; products: ExtractedProduct[] }> {
  const fetcher = options.fetcher ?? safeRemoteFetch;
  const maxProducts = Math.max(1, Math.min(1000, options.maxProducts ?? 250));

  const validation = validateExternalUrlSyntax(rawUrl);
  if (!validation.valid || !validation.url) {
    throw new Error(validation.error ?? "Invalid collection URL.");
  }
  const url = validation.url;

  const products = await extractProductsFromUrl(rawUrl, {
    maxProductsFromStore: maxProducts,
    fetcher,
  });

  // 1. Try Shopify collection JSON metadata
  const shopifyMeta = await extractShopifyCollectionMetadata(url, fetcher).catch(() => null);
  if (shopifyMeta) {
    return { collection: shopifyMeta, products };
  }

  // 2. Fallback to page HTML metadata (for WooCommerce categories, /collections/all, or generic pages)
  try {
    const htmlRes = await fetcher(url.toString(), { accept: "text/html" });
    return {
      collection: deriveCollectionTitleFromUrl(new URL(htmlRes.finalUrl || url.toString()), htmlRes.body),
      products,
    };
  } catch {
    return {
      collection: deriveCollectionTitleFromUrl(url),
      products,
    };
  }
}

export interface ExtractionOverrides {
  status?: "DRAFT" | "ACTIVE" | "ARCHIVED";
  tags?: string[];
  inventoryQuantity?: number | null;
  trackInventory?: boolean;
  collectionIds?: string[];
}

export async function persistExtractedProductForShop(params: {
  shopId: string;
  extracted: ExtractedProduct;
  legalConfirmed: boolean;
  overrides?: ExtractionOverrides;
}) {
  const { shopId, extracted, legalConfirmed, overrides } = params;
  const shop = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } });
  const settings = parseShopSettings(shop.settingsJson);

  return prisma.$transaction(async (tx) => {
    const sourceRecord = await tx.sourceProduct.create({
      data: {
        shopId,
        sourceUrl: extracted.sourceUrl,
        normalizedUrl: extracted.normalizedUrl,
        sourceDomain: extracted.sourceDomain,
        sourcePlatform: extracted.sourcePlatform,
        rawPayloadJson: stringifyJsonSafe(extracted.rawPayload),
        warningsJson: stringifyJsonSafe(extracted.warnings),
        legalConfirmed,
      },
    });

    const needsReview = extracted.warnings.some((w) => w.severity === "warning");
    const workflowStatus =
      settings.import.autoQueueReady && !needsReview
        ? "READY_TO_IMPORT"
        : needsReview
          ? "NEEDS_REVIEW"
          : "COMPLETED";

    const draft = await tx.productDraft.create({
      data: {
        shopId,
        importId: generateImportId("PRD"),
        sourceProductId: sourceRecord.id,
        sourceUrl: extracted.normalizedUrl,
        sourcePlatform: extracted.sourcePlatform,
        sourceDomain: extracted.sourceDomain,
        title: extracted.title,
        descriptionHtml: settings.import.preserveHtmlDescription
          ? extracted.descriptionHtml
          : extracted.descriptionHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
        vendor: extracted.vendor || settings.general.defaultVendor,
        productType: extracted.productType,
        category: extracted.category,
        handle: slugifyHandle(extracted.handle || extracted.title),
        tagsJson: stringifyJsonSafe(
          Array.from(
            new Set([
              ...(extracted.tags.length > 0 ? extracted.tags : settings.general.defaultTags),
              ...(overrides?.tags ?? []),
            ]),
          ),
        ),
        status: overrides?.status ?? settings.general.defaultStatus,
        trackInventory: overrides?.trackInventory ?? true,
        workflowStatus,
        extractionStatus: needsReview ? "NEEDS_REVIEW" : "COMPLETED",
        editingStatus: "UNEDITED",
        importStatus: "NOT_IMPORTED",
        warningsJson: stringifyJsonSafe(extracted.warnings),
        seoTitle: extracted.seoTitle,
        seoDescription: extracted.seoDescription,
        collectionIdsJson: stringifyJsonSafe(
          Array.from(
            new Set([
              ...(settings.general.defaultCollectionId ? [settings.general.defaultCollectionId] : []),
              ...(overrides?.collectionIds ?? []),
            ]),
          ),
        ),
      },
    });

    for (const opt of extracted.options.slice(0, 3)) {
      await tx.productOption.create({
        data: {
          shopId,
          productDraftId: draft.id,
          name: opt.name,
          position: opt.position,
          valuesJson: stringifyJsonSafe(opt.values),
        },
      });
    }

    const createdImagesByUrl = new Map<string, string>();
    for (const img of extracted.images) {
      const imageImportId = generateImportId("IMG");
      await tx.productImage.create({
        data: {
          shopId,
          productDraftId: draft.id,
          imageImportId,
          sourceUrl: img.sourceUrl,
          altText: img.altText || extracted.title,
          position: img.position,
          status: "READY",
        },
      });
      createdImagesByUrl.set(img.sourceUrl, imageImportId);
    }

    for (const variant of extracted.variants.slice(0, settings.import.maxVariantsPerProduct)) {
      const imageImportId = variant.imageSourceUrl
        ? createdImagesByUrl.get(variant.imageSourceUrl) ?? null
        : null;

      await tx.productVariantDraft.create({
        data: {
          shopId,
          productDraftId: draft.id,
          variantImportId: generateImportId("VAR"),
          title: variant.title,
          option1: variant.option1,
          option2: variant.option2,
          option3: variant.option3,
          sku: variant.sku,
          barcode: variant.barcode,
          price: variant.price,
          compareAtPrice: variant.compareAtPrice,
          cost: variant.cost,
          weight: variant.weight,
          weightUnit: variant.weightUnit,
          inventoryQuantity:
            overrides?.inventoryQuantity !== null && overrides?.inventoryQuantity !== undefined
              ? Math.max(0, Math.trunc(overrides.inventoryQuantity))
              : variant.inventoryQuantity,
          inventoryPolicy: variant.inventoryPolicy,
          requiresShipping: variant.requiresShipping,
          taxable: variant.taxable,
          imageImportId,
          position: variant.position,
        },
      });
    }

    return tx.productDraft.findUniqueOrThrow({
      where: { id: draft.id },
      include: {
        options: { orderBy: { position: "asc" } },
        variants: { orderBy: { position: "asc" } },
        images: { orderBy: { position: "asc" } },
      },
    });
  });
}
