import { afterEach, describe, expect, it } from "vitest";
import prisma from "~/db.server";
import {
  assertAndConsumeUsage,
  assertFeatureAllowed,
  EntitlementError,
  getShopEntitlements,
  updateShopPlan,
} from "~/services/billing/entitlements.server";
import { persistExtractedProductForShop } from "~/services/extractor";
import type { FetcherFn } from "~/services/extractor/types";
import {
  enqueueUrlExtractionBatch,
  importSelectedFromStoreScan,
  scanStoreCatalogForSelection,
} from "~/services/jobs/runner.server";
import {
  getProductDraftById,
  listProductDrafts,
  updateProductDraft,
} from "~/services/products/catalog.server";
import { cleanupTestShop, createIsolatedTestShop } from "./helpers/testDb";

describe("Tenant Isolation & Plan Entitlements", () => {
  const createdShopIds: string[] = [];

  afterEach(async () => {
    for (const id of createdShopIds.splice(0)) {
      await cleanupTestShop(id);
    }
  });

  it("strictly isolates product drafts across Shopify shops", async () => {
    const shopA = await createIsolatedTestShop("shop-a");
    const shopB = await createIsolatedTestShop("shop-b");
    createdShopIds.push(shopA.id, shopB.id);

    const productA = await persistExtractedProductForShop({
      shopId: shopA.id,
      legalConfirmed: true,
      extracted: {
        sourceUrl: "https://shop-a.com/products/secret",
        normalizedUrl: "https://shop-a.com/products/secret",
        sourceDomain: "shop-a.com",
        sourcePlatform: "SHOPIFY",
        title: "Shop A Private Draft",
        descriptionHtml: "<p>Private</p>",
        vendor: "ShopA",
        productType: "Gear",
        category: "Gear",
        handle: "shop-a-secret",
        tags: [],
        status: "DRAFT",
        seoTitle: "Shop A",
        seoDescription: "Shop A",
        options: [],
        variants: [
          {
            title: "Default Title",
            option1: "Default Title",
            option2: null,
            option3: null,
            sku: "A-1",
            barcode: "",
            price: 15,
            compareAtPrice: null,
            cost: null,
            weight: null,
            weightUnit: "KILOGRAMS",
            inventoryQuantity: 5,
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

    const listB = await listProductDrafts(shopB.id);
    expect(listB.total).toBe(0);

    await expect(getProductDraftById(shopB.id, productA.id)).rejects.toThrow();
    await expect(
      updateProductDraft(shopB.id, productA.id, { title: "Hijacked" }),
    ).rejects.toThrow();
  });

  it("enforces FREE plan feature gates and monthly usage limits, unlocking on PRO", async () => {
    const shop = await createIsolatedTestShop("entitlements");
    createdShopIds.push(shop.id);

    const freeState = await getShopEntitlements(shop.id);
    expect(freeState.plan.code).toBe("FREE");

    await expect(assertFeatureAllowed(shop.id, "bulkEditor")).rejects.toBeInstanceOf(
      EntitlementError,
    );
    await expect(assertFeatureAllowed(shop.id, "spreadsheetReimport")).rejects.toBeInstanceOf(
      EntitlementError,
    );

    // Exhaust AI credits (limit 10 on FREE)
    await assertAndConsumeUsage(shop.id, "aiCreditsUsed", 10);
    await expect(assertAndConsumeUsage(shop.id, "aiCreditsUsed", 1)).rejects.toBeInstanceOf(
      EntitlementError,
    );

    // Upgrade to PRO unlocks bulk editor, spreadsheet re-import, and higher AI quota
    await updateShopPlan(shop.id, "PRO");
    await expect(assertFeatureAllowed(shop.id, "bulkEditor")).resolves.toBeDefined();
    await expect(assertFeatureAllowed(shop.id, "spreadsheetReimport")).resolves.toBeDefined();
    await expect(assertAndConsumeUsage(shop.id, "aiCreditsUsed", 5)).resolves.toBeDefined();
  });

  it("gates selective store scanning to paid plans and imports only user-selected store products", async () => {
    const shop = await createIsolatedTestShop("selective-scan");
    createdShopIds.push(shop.id);

    const mockProducts = Array.from({ length: 6 }, (_, idx) => ({
      id: 2000 + idx,
      title: `Store Item #${idx + 1}`,
      body_html: `<p>Description ${idx + 1}</p>`,
      vendor: "DemoBrand",
      product_type: "Footwear",
      handle: `store-item-${idx + 1}`,
      images: [{ id: 10 + idx, src: `https://cdn.example.com/item-${idx + 1}.jpg`, position: 1 }],
      variants: [{ id: 20 + idx, title: "Default", option1: "Default", price: "49.00", available: true }],
    }));

    const mockFetcher: FetcherFn = async (url) => ({
      status: 200,
      contentType: "application/json",
      finalUrl: url,
      body: JSON.stringify({ products: mockProducts }),
    });

    await expect(
      scanStoreCatalogForSelection({
        shopId: shop.id,
        url: "https://thecaistore.com/",
        legalConfirmed: true,
        fetcher: mockFetcher,
      }),
    ).rejects.toBeInstanceOf(EntitlementError);

    await updateShopPlan(shop.id, "PRO");
    const scan = await scanStoreCatalogForSelection({
      shopId: shop.id,
      url: "https://thecaistore.com/",
      legalConfirmed: true,
      fetcher: mockFetcher,
    });
    expect(scan.items).toHaveLength(6);

    const imported = await importSelectedFromStoreScan({
      shopId: shop.id,
      scanBatchId: scan.scanBatchId,
      selectedIndices: [1, 4],
    });
    expect(imported.batch.successCount).toBe(2);

    const list = await listProductDrafts(shop.id);
    expect(list.total).toBe(2);
    expect(list.items.map((i) => i.title).sort()).toEqual(["Store Item #2", "Store Item #5"]);
  });

  it("enforces one-time URL extraction on FREE plan and unlocks on PRO", async () => {
    const shop = await createIsolatedTestShop("free-once");
    createdShopIds.push(shop.id);

    const first = await enqueueUrlExtractionBatch({
      shopId: shop.id,
      urls: ["https://thecaistore.com/"],
      legalConfirmed: true,
    });
    await prisma.importBatch.update({
      where: { id: first.batch.id },
      data: { successCount: 5, status: "COMPLETED" },
    });

    const ent = await getShopEntitlements(shop.id);
    expect(ent.freeOneTimeUsed).toBe(true);

    await expect(
      enqueueUrlExtractionBatch({
        shopId: shop.id,
        urls: ["https://anotherstore.com/"],
        legalConfirmed: true,
      }),
    ).rejects.toThrow(/one-time URL import/i);

    await updateShopPlan(shop.id, "PRO");
    await expect(
      enqueueUrlExtractionBatch({
        shopId: shop.id,
        urls: ["https://anotherstore.com/"],
        legalConfirmed: true,
      }),
    ).resolves.toBeDefined();
  });
});
