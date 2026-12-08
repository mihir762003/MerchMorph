import { describe, expect, it } from "vitest";
import {
  detectSourcePlatform,
  extractProductFromUrl,
  extractProductsFromUrl,
} from "~/services/extractor";
import { SourceBlockedError } from "~/services/extractor/httpClient";
import type { FetcherFn } from "~/services/extractor/types";
import {
  isPrivateOrReservedIp,
  validateExternalUrlSyntax,
} from "~/services/extractor/urlSecurity";

describe("URL Validation, SSRF Protection & Source Adapters", () => {
  it("normalizes valid product URLs and strips tracking parameters", () => {
    const res = validateExternalUrlSyntax(
      "https://www.demo-store.com/products/canvas-tote/?utm_source=fb&fbclid=123#reviews",
    );
    expect(res.valid).toBe(true);
    expect(res.normalizedUrl).toBe("https://www.demo-store.com/products/canvas-tote");
    expect(res.domain).toBe("demo-store.com");
  });

  it("blocks localhost, private IPs, metadata endpoints, credentials, and non-HTTP schemes", () => {
    expect(validateExternalUrlSyntax("http://localhost:3000/products/test").valid).toBe(false);
    expect(validateExternalUrlSyntax("http://127.0.0.1/products/test").valid).toBe(false);
    expect(validateExternalUrlSyntax("http://169.254.169.254/latest/meta-data").valid).toBe(false);
    expect(validateExternalUrlSyntax("http://192.168.1.50/products/test").valid).toBe(false);
    expect(validateExternalUrlSyntax("https://user:pass@store.com/products/a").valid).toBe(false);
    expect(validateExternalUrlSyntax("https://store.com:5432/products/a").valid).toBe(false);
    expect(validateExternalUrlSyntax("ftp://store.com/products/a").valid).toBe(false);

    expect(isPrivateOrReservedIp("10.12.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
  });

  it("detects source platforms accurately", () => {
    expect(detectSourcePlatform("https://coolshop.com/products/sneakers")).toBe("SHOPIFY");
    expect(detectSourcePlatform("https://wooshop.com/product/coffee-mug")).toBe("WOOCOMMERCE");
    expect(detectSourcePlatform("https://www.aliexpress.com/item/100500123.html")).toBe(
      "ALIEXPRESS",
    );
    expect(detectSourcePlatform("https://brand.com/catalog/item-42")).toBe("GENERIC");
  });

  it("extracts Shopify public JSON product with variants, variant-image mapping, and sanitized HTML", async () => {
    const mockFetcher: FetcherFn = async (url) => {
      if (url.endsWith(".json")) {
        return {
          status: 200,
          contentType: "application/json",
          finalUrl: url,
          body: JSON.stringify({
            product: {
              title: "Minimalist Travel Backpack",
              body_html:
                '<p>Waterproof <strong>cordura</strong> pack.</p><script>alert("xss")</script>',
              vendor: "NordicCarry",
              product_type: "Backpacks",
              handle: "minimalist-travel-backpack",
              tags: "travel, waterproof, commuter",
              options: [{ name: "Color", position: 1, values: ["Black", "Olive"] }],
              images: [
                { id: 101, src: "https://cdn.example.com/black.jpg", alt: "Black pack", position: 1 },
                { id: 102, src: "https://cdn.example.com/olive.jpg", alt: "Olive pack", position: 2 },
              ],
              variants: [
                {
                  id: 201,
                  title: "Black",
                  option1: "Black",
                  sku: "BP-BLK",
                  barcode: "111222333",
                  price: "79.99",
                  compare_at_price: "99.99",
                  grams: 850,
                  image_id: 101,
                  available: true,
                },
                {
                  id: 202,
                  title: "Olive",
                  option1: "Olive",
                  sku: "BP-OLV",
                  price: "84.99",
                  grams: 850,
                  image_id: 102,
                  available: false,
                },
              ],
            },
          }),
        };
      }
      return {
        status: 200,
        contentType: "text/html",
        finalUrl: url,
        body: "<html><head><title>Minimalist Travel Backpack | NordicCarry</title><meta name='description' content='Carry everywhere.'></head></html>",
      };
    };

    const extracted = await extractProductFromUrl(
      "https://nordiccarry.com/products/minimalist-travel-backpack",
      mockFetcher,
    );

    expect(extracted.sourcePlatform).toBe("SHOPIFY");
    expect(extracted.title).toBe("Minimalist Travel Backpack");
    expect(extracted.descriptionHtml).toContain("<strong>cordura</strong>");
    expect(extracted.descriptionHtml).not.toContain("<script>");
    expect(extracted.tags).toEqual(["travel", "waterproof", "commuter"]);
    expect(extracted.variants).toHaveLength(2);
    expect(extracted.variants[0].imageSourceUrl).toBe("https://cdn.example.com/black.jpg");
    expect(extracted.variants[1].imageSourceUrl).toBe("https://cdn.example.com/olive.jpg");
    expect(extracted.variants[1].inventoryQuantity).toBe(0);
    expect(extracted.seoTitle).toBe("Minimalist Travel Backpack | NordicCarry");
    expect(extracted.warnings.some((w) => w.field === "cost")).toBe(true);
  });

  it("extracts WooCommerce variations and gallery images", async () => {
    const variationsJson = JSON.stringify([
      {
        variation_id: 1,
        sku: "MUG-SM",
        display_price: 18,
        display_regular_price: 24,
        attributes: { attribute_pa_size: "Small" },
        image: { full_src: "https://woo.example.com/mug-sm.jpg", alt: "Small Mug" },
        is_in_stock: true,
      },
    ]).replaceAll('"', "&quot;");

    const mockFetcher: FetcherFn = async (url) => ({
      status: 200,
      contentType: "text/html",
      finalUrl: url,
      body: `
        <html>
          <head><title>Ceramic Mug</title></head>
          <body class="woocommerce">
            <h1>Ceramic Pour-Over Mug</h1>
            <div class="woocommerce-Tabs-panel--description"><p>Hand-glazed ceramic.</p></div>
            <div class="woocommerce-product-gallery__image">
              <a href="https://woo.example.com/mug-main.jpg"><img alt="Main" /></a>
            </div>
            <div class="product_meta">
              <span class="posted_in"><a href="#">Drinkware</a></span>
              <span class="tagged_as"><a href="#">ceramic</a></span>
            </div>
            <form class="variations_form" data-product_variations="${variationsJson}"></form>
          </body>
        </html>
      `,
    });

    const extracted = await extractProductFromUrl(
      "https://woo.example.com/product/ceramic-mug",
      mockFetcher,
    );

    expect(extracted.sourcePlatform).toBe("WOOCOMMERCE");
    expect(extracted.title).toBe("Ceramic Pour-Over Mug");
    expect(extracted.variants[0].sku).toBe("MUG-SM");
    expect(extracted.variants[0].price).toBe(18);
    expect(extracted.variants[0].compareAtPrice).toBe(24);
    expect(extracted.images.length).toBeGreaterThanOrEqual(2);
  });

  it("refuses to bypass AliExpress anti-bot or CAPTCHA gates", async () => {
    const mockFetcher: FetcherFn = async (url) => ({
      status: 200,
      contentType: "text/html",
      finalUrl: url,
      body: "<html><body><div class='baxia-dialog'>Verify you are human</div></body></html>",
    });

    await expect(
      extractProductFromUrl("https://www.aliexpress.com/item/100500999.html", mockFetcher),
    ).rejects.toBeInstanceOf(SourceBlockedError);
  });

  it("extracts the first 5 real products when given a Shopify store root or collection URL", async () => {
    const mockProducts = Array.from({ length: 8 }, (_, idx) => ({
      id: 1000 + idx,
      title: `Handmade Heel #${idx + 1}`,
      body_html: `<p>Comfortable heel ${idx + 1}</p>`,
      vendor: "TheCAIStore",
      product_type: "Footwear",
      handle: `handmade-heel-${idx + 1}`,
      tags: ["footwear", "heels"],
      images: [{ id: 500 + idx, src: `https://cdn.example.com/heel-${idx + 1}.jpg`, position: 1 }],
      variants: [
        {
          id: 900 + idx,
          title: "38",
          option1: "38",
          sku: `CAI-${idx + 1}`,
          price: "2499.00",
          image_id: 500 + idx,
          available: true,
        },
      ],
    }));

    const mockFetcher: FetcherFn = async (url) => {
      if (url.includes("/collections/heels/products.json") || url.includes("/products.json")) {
        return {
          status: 200,
          contentType: "application/json",
          finalUrl: url,
          body: JSON.stringify({ products: mockProducts }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const storeResults = await extractProductsFromUrl("https://thecaistore.com/", {
      maxProductsFromStore: 5,
      fetcher: mockFetcher,
    });
    expect(storeResults).toHaveLength(5);
    expect(storeResults[0].title).toBe("Handmade Heel #1");
    expect(storeResults[4].title).toBe("Handmade Heel #5");

    const collectionResults = await extractProductsFromUrl(
      "https://thecaistore.com/collections/heels",
      { maxProductsFromStore: 5, fetcher: mockFetcher },
    );
    expect(collectionResults).toHaveLength(5);
    expect(collectionResults[0].sourceUrl).toBe("https://thecaistore.com/products/handmade-heel-1");
  });

  it("does not turn a non-product homepage logo/title into a bogus product", async () => {
    const mockFetcher: FetcherFn = async (url) => {
      if (url.includes("/products.json")) {
        return { status: 404, contentType: "text/html", finalUrl: url, body: "Not found" };
      }
      return {
        status: 200,
        contentType: "text/html",
        finalUrl: url,
        body: `<html><head><title>Brand Homepage</title><meta property="og:type" content="website"><meta property="og:image" content="https://cdn.example.com/logo.png"></head><body>Welcome</body></html>`,
      };
    };

    await expect(
      extractProductsFromUrl("https://brand-site.example.com/", {
        maxProductsFromStore: 5,
        fetcher: mockFetcher,
      }),
    ).rejects.toThrow(/No products or public catalog found/);
  });
});
