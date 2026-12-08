import * as cheerio from "cheerio";
import { slugifyHandle } from "~/lib/ids";
import { sanitizeProductHtml } from "~/lib/sanitize";
import { normalizeProductUrl } from "../urlSecurity";
import { extractStructuredFromHtml, parseNumber } from "./genericStructured";
import type {
  ExtractedImage,
  ExtractedOption,
  ExtractedProduct,
  ExtractedVariant,
  ExtractionWarning,
  FetcherFn,
  SourceAdapter,
} from "../types";

interface WooVariationJson {
  variation_id?: number;
  sku?: string;
  display_price?: number;
  display_regular_price?: number;
  attributes?: Record<string, string>;
  image?: { url?: string; full_src?: string; alt?: string };
  is_in_stock?: boolean;
  max_qty?: number | string;
  weight_html?: string;
}

export function extractWooCommerceProductFromHtml(html: string, pageUrl: URL): ExtractedProduct {
  const base = extractStructuredFromHtml(html, pageUrl, "WOOCOMMERCE");
  const $ = cheerio.load(html);
  const warnings: ExtractionWarning[] = [...base.warnings];

  const descHtmlRaw =
    $(".woocommerce-Tabs-panel--description").html() ||
    $("#tab-description").html() ||
    $(".woocommerce-product-details__short-description").html();
  const descriptionHtml = descHtmlRaw ? sanitizeProductHtml(descHtmlRaw) : base.descriptionHtml;

  const galleryImages: ExtractedImage[] = [];
  $(".woocommerce-product-gallery__image a, .woocommerce-product-gallery__image img").each((_, el) => {
    const src = $(el).attr("href") || $(el).attr("data-large_image") || $(el).attr("src");
    if (!src) return;
    try {
      const resolved = new URL(src, pageUrl).toString();
      if (!galleryImages.some((i) => i.sourceUrl === resolved)) {
        galleryImages.push({
          sourceUrl: resolved,
          altText: $(el).attr("alt")?.trim() || base.title,
          position: galleryImages.length + 1,
        });
      }
    } catch {
      // ignore invalid URL
    }
  });
  const images = galleryImages.length > 0 ? galleryImages : base.images;

  const tags: string[] = [];
  $(".tagged_as a").each((_, el) => {
    const t = $(el).text().trim();
    if (t) tags.push(t);
  });

  const categories: string[] = [];
  $(".posted_in a").each((_, el) => {
    const c = $(el).text().trim();
    if (c) categories.push(c);
  });

  const skuText = $(".product_meta .sku").first().text().trim();

  let variants: ExtractedVariant[] = base.variants;
  let options: ExtractedOption[] = base.options;

  const rawVariationsAttr = $("form.variations_form").attr("data-product_variations");
  if (rawVariationsAttr) {
    try {
      const parsedVariations = JSON.parse(rawVariationsAttr) as WooVariationJson[];
      if (Array.isArray(parsedVariations) && parsedVariations.length > 0) {
        const optionMap = new Map<string, Set<string>>();
        variants = parsedVariations.map((v, idx) => {
          const attrs = v.attributes ?? {};
          const attrEntries = Object.entries(attrs).slice(0, 3);
          const optValues: Array<string | null> = [null, null, null];
          attrEntries.forEach(([key, val], optIdx) => {
            const cleanName = key.replace(/^attribute_(pa_)?/i, "").replace(/[-_]+/g, " ").trim() || `Option ${optIdx + 1}`;
            const cleanVal = String(val || "").trim() || "Default";
            optValues[optIdx] = cleanVal;
            if (!optionMap.has(cleanName)) optionMap.set(cleanName, new Set());
            optionMap.get(cleanName)!.add(cleanVal);
          });

          const price = parseNumber(v.display_price, 0);
          const regular = parseNumber(v.display_regular_price, 0);
          const imgSrc = v.image?.full_src || v.image?.url || null;
          if (imgSrc && !images.some((i) => i.sourceUrl === imgSrc)) {
            images.push({
              sourceUrl: imgSrc,
              altText: v.image?.alt || base.title,
              position: images.length + 1,
            });
          }

          return {
            title: optValues.filter(Boolean).join(" / ") || `Variant ${idx + 1}`,
            option1: optValues[0],
            option2: optValues[1],
            option3: optValues[2],
            sku: (v.sku || skuText || "").trim(),
            barcode: "",
            price,
            compareAtPrice: regular > price ? regular : null,
            cost: null,
            weight: null,
            weightUnit: "KILOGRAMS",
            inventoryQuantity: v.is_in_stock === false ? 0 : 10,
            inventoryPolicy: "DENY",
            requiresShipping: true,
            taxable: true,
            imageSourceUrl: imgSrc,
            position: idx + 1,
          };
        });

        options = Array.from(optionMap.entries()).map(([name, values], idx) => ({
          name: name.charAt(0).toUpperCase() + name.slice(1),
          position: idx + 1,
          values: Array.from(values),
        }));
      }
    } catch {
      warnings.push({
        field: "variants",
        message: "WooCommerce variation data attribute could not be parsed cleanly.",
        severity: "warning",
      });
    }
  } else if (skuText && variants[0] && !variants[0].sku) {
    variants[0].sku = skuText;
  }

  return {
    ...base,
    sourceUrl: pageUrl.toString(),
    normalizedUrl: normalizeProductUrl(pageUrl),
    sourcePlatform: "WOOCOMMERCE",
    descriptionHtml,
    productType: categories[0] || base.productType,
    category: categories[0] || base.category,
    handle: slugifyHandle(pageUrl.pathname.split("/").filter(Boolean).pop() || base.title),
    tags: tags.length > 0 ? tags : base.tags,
    options,
    variants,
    images,
    warnings,
  };
}

interface WooStoreApiProduct {
  id?: number;
  name?: string;
  slug?: string;
  permalink?: string;
  sku?: string;
  description?: string;
  short_description?: string;
  prices?: {
    price?: string;
    regular_price?: string;
    sale_price?: string;
    currency_minor_unit?: number;
  };
  images?: Array<{ src?: string; alt?: string }>;
  categories?: Array<{ name?: string }>;
  tags?: Array<{ name?: string }>;
}

export async function extractWooCommerceStoreProducts(
  url: URL,
  fetcher: FetcherFn,
  limit = 5,
): Promise<ExtractedProduct[]> {
  const safeLimit = Math.max(1, Math.min(100, limit));
  const endpoint = `${url.origin}/wp-json/wc/store/v1/products?per_page=${safeLimit}`;
  const res = await fetcher(endpoint, { accept: "application/json" });
  const items = JSON.parse(res.body) as WooStoreApiProduct[];
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("No products found in WooCommerce Store API.");
  }

  return items.slice(0, safeLimit).map((p) => {
    const minorUnit = p.prices?.currency_minor_unit ?? 2;
    const divisor = Math.pow(10, minorUnit);
    const price = p.prices?.price ? Number(p.prices.price) / divisor : 0;
    const regular = p.prices?.regular_price ? Number(p.prices.regular_price) / divisor : 0;
    const pageUrl = new URL(p.permalink || `${url.origin}/product/${p.slug || "item"}`);
    const title = (p.name || "Untitled WooCommerce Product").trim();
    const descriptionHtml = sanitizeProductHtml(p.description || p.short_description || "");
    const images: ExtractedImage[] = (p.images ?? [])
      .filter((img) => Boolean(img.src))
      .map((img, idx) => ({
        sourceUrl: img.src!,
        altText: img.alt || title,
        position: idx + 1,
      }));

    return {
      sourceUrl: pageUrl.toString(),
      normalizedUrl: normalizeProductUrl(pageUrl),
      sourceDomain: pageUrl.hostname.replace(/^www\./, ""),
      sourcePlatform: "WOOCOMMERCE",
      title,
      descriptionHtml,
      vendor: "",
      productType: p.categories?.[0]?.name || "",
      category: p.categories?.[0]?.name || "",
      handle: slugifyHandle(p.slug || title),
      tags: (p.tags ?? []).map((t) => t.name || "").filter(Boolean),
      status: "DRAFT",
      seoTitle: title.slice(0, 70),
      seoDescription: descriptionHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 320),
      options: [],
      variants: [
        {
          title: "Default Title",
          option1: "Default Title",
          option2: null,
          option3: null,
          sku: (p.sku || "").trim(),
          barcode: "",
          price: Number.isFinite(price) ? price : 0,
          compareAtPrice: regular > price ? regular : null,
          cost: null,
          weight: null,
          weightUnit: "KILOGRAMS",
          inventoryQuantity: 10,
          inventoryPolicy: "DENY",
          requiresShipping: true,
          taxable: true,
          imageSourceUrl: images[0]?.sourceUrl ?? null,
          position: 1,
        },
      ],
      images,
      warnings: [
        {
          field: "cost",
          message: "Supplier cost per item is not exposed on public WooCommerce feeds.",
          severity: "info",
        },
      ],
      rawPayload: p,
    };
  });
}

export const WooCommerceAdapter: SourceAdapter = {
  platform: "WOOCOMMERCE",
  canHandle(url: URL, htmlPreview?: string): boolean {
    if (/\/product\/[^/?#]+/i.test(url.pathname)) return true;
    if (
      htmlPreview &&
      (htmlPreview.includes("woocommerce") || htmlPreview.includes("wp-content/plugins/woocommerce"))
    ) {
      return true;
    }
    return false;
  },
  async extract(url: URL, fetcher: FetcherFn): Promise<ExtractedProduct> {
    const res = await fetcher(url.toString(), { accept: "text/html" });
    const finalUrl = new URL(res.finalUrl || url.toString());
    return extractWooCommerceProductFromHtml(res.body, finalUrl);
  },
};
