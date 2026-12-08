import { afterEach, describe, expect, it } from "vitest";
import { persistExtractedProductForShop } from "~/services/extractor";
import { calculateRecommendedPrice } from "~/services/pricing/calculator";
import {
  applyBulkOperation,
  duplicateProductDraft,
  previewBulkOperation,
  restoreBulkUndoSnapshot,
  updateProductDraft,
} from "~/services/products/catalog.server";
import { cleanupTestShop, createIsolatedTestShop } from "./helpers/testDb";

describe("Dropshipping Profit Calculator, Individual Editor & Bulk Editor", () => {
  const createdShopIds: string[] = [];

  afterEach(async () => {
    for (const id of createdShopIds.splice(0)) {
      await cleanupTestShop(id);
    }
  });

  it("calculates recommended selling price from cost, shipping, additional cost, and 40% profit margin", () => {
    const result = calculateRecommendedPrice({
      supplierCost: 10,
      shippingCost: 3,
      additionalCost: 2,
      method: "MARGIN_PERCENT",
      value: 40,
    });
    expect(result.totalCost).toBe(15);
    expect(result.sellingPrice).toBe(25);
    expect(result.profitAmount).toBe(10);
    expect(result.profitMarginPercent).toBe(40);

    const rounded = calculateRecommendedPrice({
      supplierCost: 10,
      shippingCost: 3,
      additionalCost: 2,
      method: "MARGIN_PERCENT",
      value: 40,
      roundTo: 0.99,
      compareAtMultiplier: 1.3,
    });
    expect(rounded.sellingPrice).toBe(25.99);
    expect(rounded.compareAtPrice).toBeGreaterThan(25.99);
  });

  it("supports individual editing, duplication with fresh IDs, bulk find-and-replace preview, apply, and undo", async () => {
    const shop = await createIsolatedTestShop("bulk-test");
    createdShopIds.push(shop.id);

    const draft = await persistExtractedProductForShop({
      shopId: shop.id,
      legalConfirmed: true,
      extracted: {
        sourceUrl: "https://oldbrand.com/products/bottle",
        normalizedUrl: "https://oldbrand.com/products/bottle",
        sourceDomain: "oldbrand.com",
        sourcePlatform: "SHOPIFY",
        title: "Old Brand Insulated Bottle",
        descriptionHtml: "<p>Made by Old Brand.</p>",
        vendor: "Old Brand",
        productType: "Drinkware",
        category: "Drinkware",
        handle: "old-brand-bottle",
        tags: ["bottle"],
        status: "DRAFT",
        seoTitle: "Old Brand Bottle",
        seoDescription: "Insulated bottle",
        options: [{ name: "Color", position: 1, values: ["Silver"] }],
        variants: [
          {
            title: "Silver",
            option1: "Silver",
            option2: null,
            option3: null,
            sku: "OB-01",
            barcode: "",
            price: 20,
            compareAtPrice: null,
            cost: 8,
            weight: 300,
            weightUnit: "GRAMS",
            inventoryQuantity: 15,
            inventoryPolicy: "DENY",
            requiresShipping: true,
            taxable: true,
            imageSourceUrl: "https://cdn.example.com/bottle.jpg",
            position: 1,
          },
        ],
        images: [{ sourceUrl: "https://cdn.example.com/bottle.jpg", altText: "Old Brand Bottle", position: 1 }],
        warnings: [],
        rawPayload: {},
      },
    });

    // Individual edit
    const edited = await updateProductDraft(shop.id, draft.id, {
      title: "Old Brand Pro Bottle",
      vendor: "Old Brand",
    });
    expect(edited.editingStatus).toBe("EDITED");
    expect(edited.title).toBe("Old Brand Pro Bottle");

    // Duplicate generates fresh permanent IDs
    const copy = await duplicateProductDraft(shop.id, draft.id);
    expect(copy.importId).not.toBe(draft.importId);
    expect(copy.title).toContain("(Copy)");

    // Bulk Find & Replace preview + apply + undo
    const previews = await previewBulkOperation(shop.id, [draft.id], {
      type: "FIND_AND_REPLACE",
      find: "Old Brand",
      replace: "MerchMorph",
      fields: ["title", "vendor", "descriptionHtml", "altText"],
    });
    expect(previews.length).toBeGreaterThanOrEqual(3);

    const applied = await applyBulkOperation(shop.id, [draft.id], {
      type: "FIND_AND_REPLACE",
      find: "Old Brand",
      replace: "MerchMorph",
      fields: ["title", "vendor", "descriptionHtml", "altText"],
    });
    expect(applied.updatedCount).toBe(1);

    const afterApply = await updateProductDraft(shop.id, draft.id, {});
    expect(afterApply.title).toBe("MerchMorph Pro Bottle");
    expect(afterApply.vendor).toBe("MerchMorph");

    await restoreBulkUndoSnapshot(shop.id, applied.undoSnapshot);
    const afterUndo = await updateProductDraft(shop.id, draft.id, {});
    expect(afterUndo.title).toBe("Old Brand Pro Bottle");
    expect(afterUndo.vendor).toBe("Old Brand");
  });
});
