import crypto from "node:crypto";
import { prisma } from "~/db.server";
import { parseJsonSafe, stringifyJsonSafe } from "~/lib/json";
import type { AdminGraphqlClient } from "~/lib/tenant.server";
import {
  assertAndConsumeUsage,
  assertFeatureAllowed,
  getShopEntitlements,
} from "~/services/billing/entitlements.server";
import {
  detectSourcePlatform,
  extractCollectionFromUrl,
  extractProductsFromUrl,
  persistExtractedProductForShop,
  type ExtractionOverrides,
} from "~/services/extractor";
import type {
  ExtractedCollection,
  ExtractedProduct,
  FetcherFn,
} from "~/services/extractor/types";
import { validateExternalUrlSyntax } from "~/services/extractor/urlSecurity";
import {
  ensureShopifyCollection,
  importProductDraftToShopify,
} from "~/services/shopify/productImporter.server";

export async function enqueueUrlExtractionBatch(params: {
  shopId: string;
  urls: string[];
  legalConfirmed: boolean;
  importDefaults?: ExtractionOverrides;
}) {
  const { shopId, urls, legalConfirmed, importDefaults } = params;
  if (!legalConfirmed) {
    throw new Error(
      "You must confirm you have the legal right to import the submitted product content and media.",
    );
  }

  // Deduplicate & validate URLs
  const uniqueNormalized = new Map<string, { raw: string; normalized: string }>();
  const invalidUrls: Array<{ url: string; reason: string }> = [];

  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const res = validateExternalUrlSyntax(trimmed);
    if (!res.valid || !res.normalizedUrl) {
      invalidUrls.push({ url: trimmed, reason: res.error ?? "Invalid URL" });
      continue;
    }
    if (!uniqueNormalized.has(res.normalizedUrl)) {
      uniqueNormalized.set(res.normalizedUrl, { raw: trimmed, normalized: res.normalizedUrl });
    }
  }

  const validList = Array.from(uniqueNormalized.values());
  if (validList.length === 0) {
    throw new Error(invalidUrls[0]?.reason || "No valid product URLs provided.");
  }

  const entitlements = await getShopEntitlements(shopId);
  if (entitlements.freeOneTimeUsed) {
    throw new Error(
      `Your ${entitlements.plan.name} plan allows only a one-time URL import (up to ${entitlements.limits.maxProductsPerStoreUrl} products). Upgrade to Pro or Business to import more products.`,
    );
  }

  if (validList.length > 1) {
    if (!entitlements.limits.features.bulkUrlImport) {
      throw new Error(
        `Your current ${entitlements.plan.name} plan does not include bulk URL import. Upgrade to Pro or Business.`,
      );
    }
    if (validList.length > entitlements.limits.maxUrlsPerBatch) {
      throw new Error(
        `Batch contains ${validList.length} URLs, exceeding your plan limit of ${entitlements.limits.maxUrlsPerBatch} URLs per batch.`,
      );
    }
  }

  await assertAndConsumeUsage(shopId, "urlExtractions", validList.length);

  const batch = await prisma.importBatch.create({
    data: {
      shopId,
      type: "URL_EXTRACTION",
      sourcePlatform:
        validList.length === 1 ? detectSourcePlatform(validList[0].raw) : "MIXED",
      totalCount: validList.length,
      status: "QUEUED",
      configJson: stringifyJsonSafe({ invalidUrls, importDefaults: importDefaults ?? {} }),
      startedAt: new Date(),
    },
  });

  for (const item of validList) {
    await prisma.importJob.create({
      data: {
        shopId,
        batchId: batch.id,
        targetUrl: item.normalized,
        jobType: "EXTRACT_URL",
        status: "QUEUED",
        idempotencyKey: crypto
          .createHash("sha256")
          .update(`${shopId}:${batch.id}:${item.normalized}`)
          .digest("hex"),
        payloadJson: stringifyJsonSafe({ legalConfirmed }),
      },
    });
  }

  return { batch, invalidUrls, queuedCount: validList.length };
}

export async function processExtractionBatch(shopId: string, batchId: string) {
  const [batch, entitlements] = await Promise.all([
    prisma.importBatch.findFirst({
      where: { id: batchId, shopId },
      include: { jobs: { where: { status: "QUEUED" } } },
    }),
    getShopEntitlements(shopId),
  ]);
  if (!batch) throw new Error("Batch not found.");

  await prisma.importBatch.update({
    where: { id: batch.id },
    data: { status: "PROCESSING", startedAt: batch.startedAt ?? new Date() },
  });

  let totalCount = batch.totalCount;
  let successCount = batch.successCount;
  let failedCount = batch.failedCount;
  let totalImages = batch.totalImages;
  const batchConfig = parseJsonSafe<{ importDefaults?: ExtractionOverrides }>(batch.configJson, {});
  const importDefaults = batchConfig.importDefaults;

  let lastHost: string | null = null;
  for (const job of batch.jobs) {
    if (!job.targetUrl) continue;
    try {
      const host = new URL(job.targetUrl).hostname;
      if (lastHost && lastHost === host) {
        // Space out requests to the same storefront so burst limits (HTTP 429) are avoided
        await new Promise((resolve) => setTimeout(resolve, 750));
      }
      lastHost = host;
    } catch {
      // Ignore malformed URL here; extractProductsFromUrl handles validation
    }
    await prisma.importJob.update({
      where: { id: job.id },
      data: { status: "RUNNING", startedAt: new Date(), attempts: { increment: 1 } },
    });

    try {
      const extractedList = await extractProductsFromUrl(job.targetUrl, {
        maxProductsFromStore: entitlements.limits.maxProductsPerStoreUrl,
      });

      for (let idx = 0; idx < extractedList.length; idx++) {
        const extracted = extractedList[idx];
        const draft = await persistExtractedProductForShop({
          shopId,
          extracted,
          legalConfirmed: true,
          overrides: importDefaults,
        });

        totalImages += draft.images.length;
        successCount += 1;

        if (idx === 0) {
          await prisma.importJob.update({
            where: { id: job.id },
            data: {
              status: "SUCCEEDED",
              productDraftId: draft.id,
              targetUrl: extracted.normalizedUrl,
              completedAt: new Date(),
              errorMessage: null,
            },
          });
        } else {
          totalCount += 1;
          await prisma.importJob.create({
            data: {
              shopId,
              batchId: batch.id,
              productDraftId: draft.id,
              targetUrl: extracted.normalizedUrl,
              jobType: "EXTRACT_URL",
              status: "SUCCEEDED",
              attempts: 1,
              startedAt: new Date(),
              completedAt: new Date(),
              idempotencyKey: crypto
                .createHash("sha256")
                .update(`${shopId}:${batch.id}:${extracted.normalizedUrl}:${idx}`)
                .digest("hex"),
            },
          });
        }
      }
    } catch (err) {
      failedCount += 1;
      await prisma.importJob.update({
        where: { id: job.id },
        data: {
          status: "FAILED",
          errorMessage: (err as Error).message,
          completedAt: new Date(),
        },
      });
    }
  }

  const finalStatus =
    failedCount === 0 ? "COMPLETED" : successCount === 0 ? "FAILED" : "PARTIAL";

  const durationMs = batch.startedAt ? Date.now() - batch.startedAt.getTime() : 0;

  return prisma.importBatch.update({
    where: { id: batch.id },
    data: {
      totalCount,
      successCount,
      failedCount,
      totalImages,
      status: finalStatus,
      durationMs,
      completedAt: new Date(),
    },
    include: { jobs: true },
  });
}

export interface StoreScanPreviewItem {
  index: number;
  title: string;
  handle: string;
  vendor: string;
  productType: string;
  price: number;
  compareAtPrice: number | null;
  variantCount: number;
  imageCount: number;
  thumbnailUrl: string | null;
  sourceUrl: string;
  warningsCount: number;
}

export async function scanStoreCatalogForSelection(params: {
  shopId: string;
  url: string;
  legalConfirmed: boolean;
  customLimit?: number;
  fetcher?: FetcherFn;
}): Promise<{
  scanBatchId: string;
  storeUrl: string;
  maxLimit: number;
  collectionMeta: ExtractedCollection | null;
  items: StoreScanPreviewItem[];
}> {
  const { shopId, url, legalConfirmed, customLimit, fetcher } = params;
  if (!legalConfirmed) {
    throw new Error(
      "You must confirm you have the legal right to import the submitted product content and media.",
    );
  }

  const entitlements = await assertFeatureAllowed(shopId, "selectiveStoreImport");
  const syntax = validateExternalUrlSyntax(url);
  if (!syntax.valid || !syntax.normalizedUrl) {
    throw new Error(syntax.error ?? "Invalid store or collection URL.");
  }

  const maxAllowed = entitlements.plan.code === "BUSINESS" ? 1000 : 500;
  const requestedLimit =
    typeof customLimit === "number" && Number.isFinite(customLimit) && customLimit >= 1
      ? Math.min(maxAllowed, Math.trunc(customLimit))
      : entitlements.limits.maxProductsPerStoreUrl;

  const { collection: collectionMeta, products: extracted } = await extractCollectionFromUrl(
    syntax.normalizedUrl,
    {
      maxProducts: requestedLimit,
      fetcher,
    },
  );

  const compactProducts: ExtractedProduct[] = extracted.map((p) => ({
    ...p,
    rawPayload: null,
  }));

  const batch = await prisma.importBatch.create({
    data: {
      shopId,
      type: "STORE_SCAN",
      sourcePlatform: compactProducts[0]?.sourcePlatform || detectSourcePlatform(syntax.normalizedUrl),
      totalCount: compactProducts.length,
      status: "AWAITING_SELECTION",
      configJson: stringifyJsonSafe({
        storeUrl: syntax.normalizedUrl,
        collectionMeta,
        products: compactProducts,
      }),
      startedAt: new Date(),
    },
  });

  const items: StoreScanPreviewItem[] = compactProducts.map((p, index) => ({
    index,
    title: p.title,
    handle: p.handle,
    vendor: p.vendor,
    productType: p.productType,
    price: p.variants[0]?.price ?? 0,
    compareAtPrice: p.variants[0]?.compareAtPrice ?? null,
    variantCount: p.variants.length,
    imageCount: p.images.length,
    thumbnailUrl: p.images[0]?.sourceUrl ?? null,
    sourceUrl: p.sourceUrl,
    warningsCount: p.warnings.length,
  }));

  return {
    scanBatchId: batch.id,
    storeUrl: syntax.normalizedUrl,
    maxLimit: maxAllowed,
    collectionMeta,
    items,
  };
}

export interface CollectionOverrides {
  title?: string;
  handle?: string;
  descriptionHtml?: string;
  imageUrl?: string;
  seoTitle?: string;
  seoDescription?: string;
}

export async function importSelectedFromStoreScan(params: {
  shopId: string;
  scanBatchId: string;
  selectedIndices: number[];
  importDefaults?: ExtractionOverrides;
  createCollection?: { enabled: boolean; titleOverride?: string };
  collectionOverrides?: CollectionOverrides;
  pushDirectlyToShopify?: boolean;
  admin?: AdminGraphqlClient | null;
}) {
  const {
    shopId,
    scanBatchId,
    selectedIndices,
    importDefaults,
    createCollection,
    collectionOverrides,
    pushDirectlyToShopify,
    admin,
  } = params;
  const entitlements = await assertFeatureAllowed(shopId, "selectiveStoreImport");

  const batch = await prisma.importBatch.findFirst({
    where: { id: scanBatchId, shopId, type: "STORE_SCAN" },
  });
  if (!batch) {
    throw new Error("Store scan session not found or already imported. Please scan the store URL again.");
  }

  const parsed = parseJsonSafe<{
    storeUrl?: string;
    collectionMeta?: ExtractedCollection;
    products?: ExtractedProduct[];
  }>(batch.configJson, {});
  const products = parsed.products ?? [];

  const uniqueIndices = Array.from(
    new Set(selectedIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < products.length)),
  );
  if (uniqueIndices.length === 0) {
    throw new Error("Select at least one product to import.");
  }
  const maxAllowed = entitlements.plan.code === "BUSINESS" ? 1000 : 500;
  if (uniqueIndices.length > maxAllowed) {
    throw new Error(
      `Selected ${uniqueIndices.length} products, exceeding your plan limit of ${maxAllowed}.`,
    );
  }

  await assertAndConsumeUsage(shopId, "urlExtractions", 1);

  let shopifyCollection: { id: string; title: string; handle: string; created: boolean } | null =
    null;
  if (createCollection?.enabled && admin) {
    const colTitle =
      collectionOverrides?.title?.trim() ||
      createCollection.titleOverride?.trim() ||
      parsed.collectionMeta?.title ||
      "Imported Collection";
    shopifyCollection = await ensureShopifyCollection(admin, {
      title: colTitle,
      descriptionHtml:
        collectionOverrides?.descriptionHtml?.trim() ||
        parsed.collectionMeta?.descriptionHtml,
      handle:
        collectionOverrides?.handle?.trim() ||
        (createCollection.titleOverride?.trim() ? undefined : parsed.collectionMeta?.handle),
      imageUrl:
        collectionOverrides?.imageUrl?.trim() ||
        parsed.collectionMeta?.imageUrl,
      seoTitle: collectionOverrides?.seoTitle?.trim(),
      seoDescription: collectionOverrides?.seoDescription?.trim(),
    });
  }

  const mergedOverrides: ExtractionOverrides | undefined = shopifyCollection
    ? {
        ...importDefaults,
        collectionIds: Array.from(
          new Set([...(importDefaults?.collectionIds ?? []), shopifyCollection.id]),
        ),
      }
    : importDefaults;

  let successCount = 0;
  let totalImages = 0;
  const importedDraftIds: string[] = [];

  for (const idx of uniqueIndices) {
    const extracted = products[idx];
    const draft = await persistExtractedProductForShop({
      shopId,
      extracted,
      legalConfirmed: true,
      overrides: mergedOverrides,
    });
    importedDraftIds.push(draft.id);
    totalImages += draft.images.length;
    successCount += 1;

    await prisma.importJob.create({
      data: {
        shopId,
        batchId: batch.id,
        productDraftId: draft.id,
        targetUrl: extracted.normalizedUrl,
        jobType: "EXTRACT_URL",
        status: "SUCCEEDED",
        attempts: 1,
        startedAt: batch.startedAt ?? new Date(),
        completedAt: new Date(),
        idempotencyKey: crypto
          .createHash("sha256")
          .update(`${shopId}:${batch.id}:${extracted.normalizedUrl}:${idx}`)
          .digest("hex"),
      },
    });
  }

  const updatedBatch = await prisma.importBatch.update({
    where: { id: batch.id },
    data: {
      type: "URL_EXTRACTION",
      totalCount: successCount,
      successCount,
      failedCount: 0,
      totalImages,
      status: "COMPLETED",
      configJson: stringifyJsonSafe({
        storeUrl: parsed.storeUrl,
        importedCount: successCount,
        shopifyCollectionId: shopifyCollection?.id ?? null,
        collectionTitle: shopifyCollection?.title ?? null,
      }),
      durationMs: batch.startedAt ? Date.now() - batch.startedAt.getTime() : 0,
      completedAt: new Date(),
    },
  });

  let pushSummary: { successCount: number; failedCount: number } | null = null;
  if (pushDirectlyToShopify && importedDraftIds.length > 0) {
    const pushRes = await runShopifyImportBatch({
      shopId,
      productDraftIds: importedDraftIds,
      admin: admin ?? null,
    });
    pushSummary = {
      successCount: pushRes.batch.successCount,
      failedCount: pushRes.batch.failedCount,
    };
  }

  return { batch: updatedBatch, importedDraftIds, shopifyCollection, pushSummary };
}

/**
 * Full or custom-sized Collection Importer:
 * Extracts the collection name + all (or N customizable) products, optionally creates
 * the collection on Shopify, pushes every product directly to the store, and assigns
 * all imported products to that Shopify collection.
 */
export async function runCollectionImport(params: {
  shopId: string;
  url: string;
  legalConfirmed: boolean;
  admin: AdminGraphqlClient | null;
  collectionNameOverride?: string;
  collectionOverrides?: CollectionOverrides;
  importScope: "ALL" | "CUSTOM";
  customLimit?: number;
  pushDirectlyToShopify: boolean;
  importDefaults?: ExtractionOverrides;
  fetcher?: FetcherFn;
}) {
  const {
    shopId,
    url,
    legalConfirmed,
    admin,
    collectionNameOverride,
    collectionOverrides,
    importScope,
    customLimit,
    pushDirectlyToShopify,
    importDefaults,
    fetcher,
  } = params;

  if (!legalConfirmed) {
    throw new Error(
      "You must confirm you have the legal right to import the submitted collection and product assets.",
    );
  }

  const entitlements = await getShopEntitlements(shopId);
  if (entitlements.freeOneTimeUsed) {
    throw new Error(
      `Your ${entitlements.plan.name} plan allows only a one-time URL import (up to ${entitlements.limits.maxProductsPerStoreUrl} products). Upgrade to Pro or Business to import collections.`,
    );
  }

  const syntax = validateExternalUrlSyntax(url);
  if (!syntax.valid || !syntax.normalizedUrl) {
    throw new Error(syntax.error ?? "Invalid collection URL.");
  }

  const planCap =
    entitlements.plan.code === "FREE"
      ? entitlements.limits.maxProductsPerStoreUrl
      : entitlements.plan.code === "BUSINESS"
        ? 1000
        : 500;

  let requestedLimit = planCap;
  if (importScope === "CUSTOM") {
    const parsedLimit = Number(customLimit);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
      throw new Error("Enter a valid custom product count (at least 1).");
    }
    requestedLimit = Math.min(planCap, Math.trunc(parsedLimit));
  }

  if (pushDirectlyToShopify) {
    const remainingMonthly = Math.max(
      0,
      entitlements.limits.monthlyProductImports - entitlements.usage.productsImported,
    );
    if (remainingMonthly <= 0) {
      throw new Error(
        `Monthly Shopify product import limit (${entitlements.limits.monthlyProductImports}) reached. Upgrade your plan or queue as drafts.`,
      );
    }
    requestedLimit = Math.min(requestedLimit, remainingMonthly);
  }

  await assertAndConsumeUsage(shopId, "urlExtractions", 1);

  const { collection: collectionMeta, products } = await extractCollectionFromUrl(
    syntax.normalizedUrl,
    { maxProducts: requestedLimit, fetcher },
  );

  if (products.length === 0) {
    throw new Error("No products found in this collection URL.");
  }

  const finalCollectionTitle =
    collectionOverrides?.title?.trim() ||
    collectionNameOverride?.trim() ||
    collectionMeta.title;
  const finalCollectionHandle =
    collectionOverrides?.handle?.trim() ||
    (collectionNameOverride?.trim() ? undefined : collectionMeta.handle);
  const finalCollectionDescription =
    collectionOverrides?.descriptionHtml?.trim() ||
    collectionMeta.descriptionHtml;
  const finalCollectionImage =
    collectionOverrides?.imageUrl?.trim() ||
    collectionMeta.imageUrl;
  const finalSeoTitle = collectionOverrides?.seoTitle?.trim();
  const finalSeoDescription = collectionOverrides?.seoDescription?.trim();

  let shopifyCollection: { id: string; title: string; handle: string; created: boolean } | null =
    null;

  if (pushDirectlyToShopify) {
    if (!admin) {
      throw new Error(
        "Live Shopify store connection is not active yet. Install/open the app inside Shopify Admin to import collections directly into your store.",
      );
    }
    shopifyCollection = await ensureShopifyCollection(admin, {
      title: finalCollectionTitle,
      descriptionHtml: finalCollectionDescription,
      handle: finalCollectionHandle,
      imageUrl: finalCollectionImage,
      seoTitle: finalSeoTitle,
      seoDescription: finalSeoDescription,
    });
  } else if (admin) {
    // Best-effort pre-create collection in Shopify even when saving to queue so collectionIdsJson is linked
    try {
      shopifyCollection = await ensureShopifyCollection(admin, {
        title: finalCollectionTitle,
        descriptionHtml: finalCollectionDescription,
        handle: finalCollectionHandle,
        imageUrl: finalCollectionImage,
        seoTitle: finalSeoTitle,
        seoDescription: finalSeoDescription,
      });
    } catch {
      // Queueing drafts can still proceed without blocking
    }
  }

  const mergedOverrides: ExtractionOverrides | undefined = shopifyCollection
    ? {
        ...importDefaults,
        collectionIds: Array.from(
          new Set([...(importDefaults?.collectionIds ?? []), shopifyCollection.id]),
        ),
      }
    : importDefaults;

  const startedAt = new Date();
  const batch = await prisma.importBatch.create({
    data: {
      shopId,
      type: "URL_EXTRACTION",
      sourcePlatform: products[0]?.sourcePlatform || detectSourcePlatform(syntax.normalizedUrl),
      totalCount: products.length,
      status: "PROCESSING",
      configJson: stringifyJsonSafe({
        collectionUrl: syntax.normalizedUrl,
        collectionTitle: finalCollectionTitle,
        shopifyCollectionId: shopifyCollection?.id ?? null,
        importScope,
        requestedLimit,
      }),
      startedAt,
    },
  });

  let totalImages = 0;
  const importedDraftIds: string[] = [];

  for (let idx = 0; idx < products.length; idx++) {
    const extracted = products[idx];
    const draft = await persistExtractedProductForShop({
      shopId,
      extracted,
      legalConfirmed: true,
      overrides: mergedOverrides,
    });
    importedDraftIds.push(draft.id);
    totalImages += draft.images.length;

    await prisma.importJob.create({
      data: {
        shopId,
        batchId: batch.id,
        productDraftId: draft.id,
        targetUrl: extracted.normalizedUrl,
        jobType: "EXTRACT_URL",
        status: "SUCCEEDED",
        attempts: 1,
        startedAt,
        completedAt: new Date(),
        idempotencyKey: crypto
          .createHash("sha256")
          .update(`${shopId}:${batch.id}:${extracted.normalizedUrl}:${idx}`)
          .digest("hex"),
      },
    });
  }

  await prisma.importBatch.update({
    where: { id: batch.id },
    data: {
      successCount: importedDraftIds.length,
      failedCount: 0,
      totalImages,
      status: "COMPLETED",
      durationMs: Date.now() - startedAt.getTime(),
      completedAt: new Date(),
    },
  });

  let pushSummary: { successCount: number; failedCount: number; batchId: string } | null = null;
  if (pushDirectlyToShopify && importedDraftIds.length > 0) {
    const pushRes = await runShopifyImportBatch({
      shopId,
      productDraftIds: importedDraftIds,
      admin,
    });
    pushSummary = {
      successCount: pushRes.batch.successCount,
      failedCount: pushRes.batch.failedCount,
      batchId: pushRes.batch.id,
    };
  }

  return {
    batchId: batch.id,
    collectionTitle: finalCollectionTitle,
    shopifyCollection,
    extractedCount: importedDraftIds.length,
    importedDraftIds,
    pushSummary,
  };
}

export async function retryFailedExtractionJobs(shopId: string, batchId: string) {
  await prisma.importJob.updateMany({
    where: { shopId, batchId, status: "FAILED", jobType: "EXTRACT_URL" },
    data: { status: "QUEUED", errorMessage: null },
  });
  const batch = await prisma.importBatch.findFirstOrThrow({ where: { id: batchId, shopId } });
  const succeeded = await prisma.importJob.count({
    where: { shopId, batchId, status: "SUCCEEDED" },
  });
  await prisma.importBatch.update({
    where: { id: batch.id },
    data: { successCount: succeeded, failedCount: 0, status: "QUEUED" },
  });
  return processExtractionBatch(shopId, batchId);
}

export async function runShopifyImportBatch(params: {
  shopId: string;
  productDraftIds: string[];
  admin: AdminGraphqlClient | null;
}) {
  const { shopId, productDraftIds, admin } = params;
  const drafts = await prisma.productDraft.findMany({
    where: { shopId, id: { in: productDraftIds } },
    select: { id: true, sourcePlatform: true },
  });
  if (drafts.length === 0) {
    throw new Error("No matching products found to import.");
  }

  const startTime = Date.now();
  const batch = await prisma.importBatch.create({
    data: {
      shopId,
      type: "SHOPIFY_IMPORT",
      sourcePlatform: drafts[0]?.sourcePlatform || "MIXED",
      totalCount: drafts.length,
      status: "PROCESSING",
      startedAt: new Date(),
    },
  });

  let successCount = 0;
  let failedCount = 0;
  let totalImages = 0;
  const results: Array<{ productDraftId: string; ok: boolean; error?: string; shopifyProductId?: string }> = [];

  for (const d of drafts) {
    const job = await prisma.importJob.create({
      data: {
        shopId,
        batchId: batch.id,
        productDraftId: d.id,
        jobType: "PUSH_TO_SHOPIFY",
        status: "RUNNING",
        attempts: 1,
        startedAt: new Date(),
        idempotencyKey: `${shopId}:${batch.id}:${d.id}`,
      },
    });

    try {
      const res = await importProductDraftToShopify({
        shopId,
        productDraftId: d.id,
        admin,
        batchId: batch.id,
      });
      successCount += 1;
      totalImages += res.imagesUploaded;
      await prisma.importJob.update({
        where: { id: job.id },
        data: { status: "SUCCEEDED", completedAt: new Date() },
      });
      results.push({ productDraftId: d.id, ok: true, shopifyProductId: res.shopifyProductId });
    } catch (err) {
      failedCount += 1;
      const message = (err as Error).message;
      await prisma.importJob.update({
        where: { id: job.id },
        data: { status: "FAILED", errorMessage: message, completedAt: new Date() },
      });
      results.push({ productDraftId: d.id, ok: false, error: message });
    }
  }

  const status = failedCount === 0 ? "COMPLETED" : successCount === 0 ? "FAILED" : "PARTIAL";
  const updatedBatch = await prisma.importBatch.update({
    where: { id: batch.id },
    data: {
      successCount,
      failedCount,
      totalImages,
      status,
      durationMs: Date.now() - startTime,
      completedAt: new Date(),
    },
  });

  return { batch: updatedBatch, results };
}
