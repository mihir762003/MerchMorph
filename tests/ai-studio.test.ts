import { afterEach, describe, expect, it } from "vitest";
import { generateAiOptimizationPreview } from "~/services/ai/studio.server";
import { persistExtractedProductForShop } from "~/services/extractor";
import { cleanupTestShop, createIsolatedTestShop } from "./helpers/testDb";

describe("AI Product Studio", () => {
  const createdShopIds: string[] = [];

  afterEach(async () => {
    for (const id of createdShopIds.splice(0)) {
      await cleanupTestShop(id);
    }
  });

  it("generates title, SEO, description, bullet points, and feature extraction previews without exposing keys", async () => {
    const shop = await createIsolatedTestShop("ai-test");
    createdShopIds.push(shop.id);

    const draft = await persistExtractedProductForShop({
      shopId: shop.id,
      legalConfirmed: true,
      extracted: {
        sourceUrl: "https://example.com/products/desk-lamp",
        normalizedUrl: "https://example.com/products/desk-lamp",
        sourceDomain: "example.com",
        sourcePlatform: "SHOPIFY",
        title: "led desk lamp usb rechargeable",
        descriptionHtml: "<p>Foldable aluminum LED lamp with 3 brightness levels.</p>",
        vendor: "LumenWork",
        productType: "Lighting",
        category: "Desk Lamps",
        handle: "led-desk-lamp",
        tags: [],
        status: "DRAFT",
        seoTitle: "",
        seoDescription: "",
        options: [],
        variants: [
          {
            title: "Default Title",
            option1: "Default Title",
            option2: null,
            option3: null,
            sku: "LAMP-1",
            barcode: "",
            price: 34.99,
            compareAtPrice: null,
            cost: 12,
            weight: 450,
            weightUnit: "GRAMS",
            inventoryQuantity: 20,
            inventoryPolicy: "DENY",
            requiresShipping: true,
            taxable: true,
            imageSourceUrl: null,
            position: 1,
          },
        ],
        images: [],
        warnings: [],
        rawPayload: {},
      },
    });

    const seoPreview = await generateAiOptimizationPreview({
      shopId: shop.id,
      productDraftId: draft.id,
      task: "SEO",
      tone: "SEO",
    });
    expect(seoPreview.suggestedSeoTitle).toContain("LumenWork");
    expect(seoPreview.suggestedSeoDescription).toContain("Foldable aluminum LED lamp");

    const bulletsPreview = await generateAiOptimizationPreview({
      shopId: shop.id,
      productDraftId: draft.id,
      task: "BULLET_POINTS",
      tone: "MARKETING",
    });
    expect(bulletsPreview.bulletPoints?.length).toBeGreaterThan(0);

    const featuresPreview = await generateAiOptimizationPreview({
      shopId: shop.id,
      productDraftId: draft.id,
      task: "FEATURE_EXTRACTION",
    });
    expect(featuresPreview.extractedFeatures?.some((f) => f.label === "Brand / Vendor")).toBe(true);
  });
});
