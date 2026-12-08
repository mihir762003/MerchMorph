import ExcelJS from "exceljs";
import { afterEach, describe, expect, it } from "vitest";
import prisma from "~/db.server";
import type { AdminGraphqlClient } from "~/lib/tenant.server";
import { updateShopPlan } from "~/services/billing/entitlements.server";
import { persistExtractedProductForShop } from "~/services/extractor";
import { runShopifyImportBatch } from "~/services/jobs/runner.server";
import {
  importProductDraftToShopify,
  selectPrimaryFulfillmentLocation,
} from "~/services/shopify/productImporter.server";
import { generateCatalogExport } from "~/services/spreadsheet/exporter";
import {
  applySpreadsheetUploadChanges,
  parseAndStageSpreadsheetUpload,
} from "~/services/spreadsheet/importer";
import { WORKSHEET_NAMES } from "~/services/spreadsheet/schema";
import { cleanupTestShop, createIsolatedTestShop } from "./helpers/testDb";

describe("Complete Round-Trip: Extract -> Edit -> Export XLSX -> Modify -> Re-import -> Diff -> Shopify GraphQL", () => {
  const createdShopIds: string[] = [];

  afterEach(async () => {
    for (const id of createdShopIds.splice(0)) {
      await cleanupTestShop(id);
    }
  });

  it("protects CSV exports against formula injection and rejects dangerous formulas on upload", async () => {
    const shop = await createIsolatedTestShop("csv-sec");
    createdShopIds.push(shop.id);
    await updateShopPlan(shop.id, "PRO");

    await persistExtractedProductForShop({
      shopId: shop.id,
      legalConfirmed: true,
      extracted: {
        sourceUrl: "https://example.com/products/mug",
        normalizedUrl: "https://example.com/products/mug",
        sourceDomain: "example.com",
        sourcePlatform: "SHOPIFY",
        title: "=CMD|' /C calc'!A0",
        descriptionHtml: "<p>Test</p>",
        vendor: "+EvilVendor",
        productType: "Mugs",
        category: "Mugs",
        handle: "mug",
        tags: [],
        status: "DRAFT",
        seoTitle: "Mug",
        seoDescription: "Mug desc",
        options: [],
        variants: [
          {
            title: "Default Title",
            option1: "Default Title",
            option2: null,
            option3: null,
            sku: "MUG-1",
            barcode: "",
            price: 12,
            compareAtPrice: null,
            cost: 4,
            weight: 200,
            weightUnit: "GRAMS",
            inventoryQuantity: 10,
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

    const csvExport = await generateCatalogExport(shop.id, { format: "CSV", scope: "ALL" });
    const csvText = csvExport.buffer.toString("utf-8");
    expect(csvText).toContain("'=CMD|' /C calc'!A0");
    expect(csvText).toContain("'+EvilVendor");

    // Attempting to upload raw formula in CSV must be blocked with a validation error
    const maliciousCsv = Buffer.from(
      `import_id,title,price\nNEW-1,=HYPERLINK("http://evil.com"),10\n`,
      "utf-8",
    );
    const staged = await parseAndStageSpreadsheetUpload(shop.id, {
      filename: "malicious.csv",
      buffer: maliciousCsv,
    });
    expect(staged.errors.length).toBeGreaterThan(0);
  });

  it("matches renamed products strictly by import_id, detects diffs, applies changes, and imports to Shopify without duplicates", async () => {
    const shop = await createIsolatedTestShop("roundtrip");
    createdShopIds.push(shop.id);
    await updateShopPlan(shop.id, "PRO");

    const draft = await persistExtractedProductForShop({
      shopId: shop.id,
      legalConfirmed: true,
      extracted: {
        sourceUrl: "https://source-store.com/products/leather-wallet",
        normalizedUrl: "https://source-store.com/products/leather-wallet",
        sourceDomain: "source-store.com",
        sourcePlatform: "SHOPIFY",
        title: "Original Leather Wallet",
        descriptionHtml: "<p>Full-grain leather bifold wallet.</p>",
        vendor: "SourceBrand",
        productType: "Accessories",
        category: "Wallets",
        handle: "original-leather-wallet",
        tags: ["leather", "wallet"],
        status: "DRAFT",
        seoTitle: "Original Leather Wallet",
        seoDescription: "Full-grain leather wallet",
        options: [{ name: "Color", position: 1, values: ["Cognac"] }],
        variants: [
          {
            title: "Cognac",
            option1: "Cognac",
            option2: null,
            option3: null,
            sku: "WL-COG",
            barcode: "900100200",
            price: 39.99,
            compareAtPrice: 49.99,
            cost: 12,
            weight: 120,
            weightUnit: "GRAMS",
            inventoryQuantity: 25,
            inventoryPolicy: "DENY",
            requiresShipping: true,
            taxable: true,
            imageSourceUrl: "https://cdn.example.com/wallet-1.jpg",
            position: 1,
          },
        ],
        images: [
          {
            sourceUrl: "https://cdn.example.com/wallet-1.jpg",
            altText: "Cognac Leather Wallet",
            position: 1,
          },
        ],
        warnings: [],
        rawPayload: {},
      },
    });

    // 1. Export multi-sheet XLSX
    const exported = await generateCatalogExport(shop.id, { format: "XLSX", scope: "ALL" });
    expect(exported.rowCount).toBe(1);

    // 2. Modify workbook offline (rename title, change price, update SEO, update image alt, add new product)
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(exported.buffer as unknown as ArrayBuffer);

    const pSheet = wb.getWorksheet(WORKSHEET_NAMES.PRODUCTS)!;
    expect(wb.getWorksheet(WORKSHEET_NAMES.VARIANTS)).toBeDefined();
    expect(wb.getWorksheet(WORKSHEET_NAMES.IMAGES)).toBeDefined();
    expect(wb.getWorksheet(WORKSHEET_NAMES.SEO)).toBeDefined();
    expect(wb.getWorksheet(WORKSHEET_NAMES.INSTRUCTIONS)).toBeDefined();

    // Row 2 is our existing product; rename title (col 3) & vendor (col 5)
    pSheet.getRow(2).getCell(3).value = "Renamed Premium Bifold Wallet";
    pSheet.getRow(2).getCell(5).value = "MerchMorph Brand";

    // Add a second brand-new product row
    pSheet.addRow([
      "NEW-2",
      "canvas-keychain",
      "Canvas Keychain",
      "<p>Durable keychain.</p>",
      "MerchMorph Brand",
      "Accessories",
      "Keychains",
      "keychain",
      "ACTIVE",
      "READY_TO_IMPORT",
      "",
      "",
      "SPREADSHEET",
    ]);

    const vSheet = wb.getWorksheet(WORKSHEET_NAMES.VARIANTS)!;
    // Update price (col 12) from 39.99 to 44.99
    vSheet.getRow(2).getCell(12).value = 44.99;

    const iSheet = wb.getWorksheet(WORKSHEET_NAMES.IMAGES)!;
    iSheet.getRow(2).getCell(5).value = "Updated Cognac Wallet Alt";

    const sSheet = wb.getWorksheet(WORKSHEET_NAMES.SEO)!;
    sSheet.getRow(2).getCell(3).value = "Renamed Premium Bifold Wallet | Store";

    const modifiedBuffer = Buffer.from(await wb.xlsx.writeBuffer());

    // 3. Upload modified spreadsheet and verify change detection
    const staged = await parseAndStageSpreadsheetUpload(shop.id, {
      filename: "edited-catalog.xlsx",
      buffer: modifiedBuffer,
    });
    expect(staged.errors).toEqual([]);
    expect(staged.modifiedProducts).toBe(1);
    expect(staged.addedProducts).toBe(1);

    const titleDiff = staged.changes.find(
      (c) => c.importId === draft.importId && c.field === "title",
    );
    expect(titleDiff?.originalValue).toBe("Original Leather Wallet");
    expect(titleDiff?.newValue).toBe("Renamed Premium Bifold Wallet");

    const priceDiff = staged.changes.find(
      (c) => c.importId === draft.importId && c.field === "price",
    );
    expect(priceDiff?.originalValue).toBe("39.99");
    expect(priceDiff?.newValue).toBe("44.99");

    // 4. Apply all changes
    const applied = await applySpreadsheetUploadChanges(shop.id, staged.uploadId, {
      mode: "APPLY_ALL",
    });
    expect(applied.touchedProductIds).toHaveLength(2);

    const updatedDraft = await prisma.productDraft.findUniqueOrThrow({
      where: { id: draft.id },
      include: { variants: true, images: true },
    });
    expect(updatedDraft.title).toBe("Renamed Premium Bifold Wallet");
    expect(updatedDraft.vendor).toBe("MerchMorph Brand");
    expect(updatedDraft.variants[0].price).toBe(44.99);
    expect(updatedDraft.images[0].altText).toBe("Updated Cognac Wallet Alt");
    expect(updatedDraft.seoTitle).toBe("Renamed Premium Bifold Wallet | Store");

    // 5. Push to mocked Shopify Admin GraphQL & verify mutations + duplicate prevention
    const capturedProductSetInputs: Array<Record<string, unknown>> = [];
    const publishedCalls: Array<{ id: string; publicationIds: string[] }> = [];
    let callCounter = 0;

    const mockAdmin: AdminGraphqlClient = {
      graphql: async (query, options) => {
        if (query.includes("MerchMorphPrimaryLocation")) {
          return new Response(
            JSON.stringify({
              data: { locations: { nodes: [{ id: "gid://shopify/Location/1", name: "Main" }] } },
            }),
          );
        }
        if (query.includes("MerchMorphPublications")) {
          return new Response(
            JSON.stringify({
              data: {
                publications: {
                  nodes: [
                    { id: "gid://shopify/Publication/1", name: "Online Store" },
                    { id: "gid://shopify/Publication/2", name: "Point of Sale" },
                    { id: "gid://shopify/Publication/3", name: "Shop" },
                  ],
                },
              },
            }),
          );
        }
        if (query.includes("MerchMorphPublishProduct")) {
          const vars = options?.variables as {
            id: string;
            input: Array<{ publicationId: string }>;
          };
          publishedCalls.push({
            id: vars.id,
            publicationIds: vars.input.map((p) => p.publicationId),
          });
          return new Response(
            JSON.stringify({
              data: {
                publishablePublish: {
                  publishable: { publicationCount: vars.input.length },
                  userErrors: [],
                },
              },
            }),
          );
        }
        callCounter += 1;
        const input = options?.variables?.input as Record<string, unknown>;
        capturedProductSetInputs.push(input);

        return new Response(
          JSON.stringify({
            data: {
              productSet: {
                product: {
                  id: (input.id as string) || `gid://shopify/Product/${1000 + callCounter}`,
                  handle: String(input.handle || "product"),
                  status: String(input.status || "DRAFT"),
                  variants: {
                    nodes: [{ id: `gid://shopify/ProductVariant/${2000 + callCounter}`, sku: "WL-COG", title: "Cognac" }],
                  },
                  media: {
                    nodes: ((input.files as unknown[]) || []).map((_, idx) => ({
                      id: `gid://shopify/MediaImage/${3000 + idx}`,
                      status: "READY",
                    })),
                  },
                },
                userErrors: [],
              },
            },
            extensions: {
              cost: {
                throttleStatus: {
                  maximumAvailable: 2000,
                  currentlyAvailable: 1950,
                  restoreRate: 100,
                },
              },
            },
          }),
        );
      },
    };

    const batchRes = await runShopifyImportBatch({
      shopId: shop.id,
      productDraftIds: applied.touchedProductIds,
      admin: mockAdmin,
    });
    expect(batchRes.batch.successCount).toBe(2);
    expect(batchRes.batch.failedCount).toBe(0);

    const firstPushInput = capturedProductSetInputs.find(
      (i) => i.title === "Renamed Premium Bifold Wallet",
    );
    expect(firstPushInput).toBeDefined();
    expect((firstPushInput?.files as Array<{ originalSource: string }>)[0].originalSource).toBe(
      "https://cdn.example.com/wallet-1.jpg",
    );

    // Re-importing the already-imported draft passes its shopifyProductId (updates instead of duplicating)
    await importProductDraftToShopify({
      shopId: shop.id,
      productDraftId: draft.id,
      admin: mockAdmin,
    });
    const lastInput = capturedProductSetInputs[capturedProductSetInputs.length - 1];
    expect(lastInput.id).toMatch(/^gid:\/\/shopify\/Product\//);

    // Override status=ACTIVE, tags, and inventoryQuantity=10 and verify GraphQL payload
    const activeDraft = await persistExtractedProductForShop({
      shopId: shop.id,
      legalConfirmed: true,
      overrides: {
        status: "ACTIVE",
        tags: ["summer-drop"],
        inventoryQuantity: 10,
        trackInventory: true,
      },
      extracted: {
        sourceUrl: "https://source-store.com/products/canvas-tote",
        normalizedUrl: "https://source-store.com/products/canvas-tote",
        sourceDomain: "source-store.com",
        sourcePlatform: "SHOPIFY",
        title: "Canvas Tote",
        descriptionHtml: "<p>Heavy canvas tote.</p>",
        vendor: "MerchMorph",
        productType: "Bags",
        category: "Bags",
        handle: "canvas-tote",
        tags: ["tote"],
        status: "DRAFT",
        seoTitle: "Canvas Tote",
        seoDescription: "Heavy canvas tote",
        options: [],
        variants: [
          {
            title: "Default Title",
            option1: "Default Title",
            option2: null,
            option3: null,
            sku: "TOTE-1",
            barcode: "",
            price: 29,
            compareAtPrice: null,
            cost: 8,
            weight: 300,
            weightUnit: "GRAMS",
            inventoryQuantity: 0,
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
    await importProductDraftToShopify({
      shopId: shop.id,
      productDraftId: activeDraft.id,
      admin: mockAdmin,
    });
    const activePush = capturedProductSetInputs[capturedProductSetInputs.length - 1];
    expect(activePush.status).toBe("ACTIVE");
    expect(activePush.tags).toEqual(["tote", "summer-drop"]);
    expect(
      (activePush.variants as Array<{ inventoryQuantities?: Array<{ quantity: number }> }>)[0]
        .inventoryQuantities?.[0].quantity,
    ).toBe(10);
    expect(publishedCalls.length).toBeGreaterThanOrEqual(1);
    expect(publishedCalls[publishedCalls.length - 1].publicationIds).toEqual([
      "gid://shopify/Publication/1",
      "gid://shopify/Publication/2",
      "gid://shopify/Publication/3",
    ]);
  });

  it("prefers primary shipping location over non-shipping custom locations", () => {
    const selected = selectPrimaryFulfillmentLocation([
      {
        id: "gid://shopify/Location/90909671657",
        name: "My Custom Location",
        isActive: true,
        isPrimary: false,
        fulfillsOnlineOrders: true,
        shipsInventory: false,
      },
      {
        id: "gid://shopify/Location/90909638889",
        name: "Shop location",
        isActive: true,
        isPrimary: true,
        fulfillsOnlineOrders: true,
        shipsInventory: true,
      },
    ]);
    expect(selected?.id).toBe("gid://shopify/Location/90909638889");
    expect(selected?.name).toBe("Shop location");
  });
});
