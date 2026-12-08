import { useEffect, useMemo, useState } from "react";
import {
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
  useRevalidator,
  useSubmit,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import {
  Banner,
  BlockStack,
  Box,
  Button,
  Card,
  Checkbox,
  DataTable,
  InlineGrid,
  InlineStack,
  Layout,
  Page,
  Select,
  Text,
  TextField,
  Thumbnail,
} from "@shopify/polaris";
import { ImageIcon } from "@shopify/polaris-icons";
import prisma from "~/db.server";
import { parseJsonSafe } from "~/lib/json";
import { requireShopContext } from "~/lib/tenant.server";
import { getShopEntitlements } from "~/services/billing/entitlements.server";
import {
  enqueueUrlExtractionBatch,
  importSelectedFromStoreScan,
  processExtractionBatch,
  retryFailedExtractionJobs,
  runCollectionImport,
  scanStoreCatalogForSelection,
  type StoreScanPreviewItem,
} from "~/services/jobs/runner.server";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop, isLiveShopifyConnected } = await requireShopContext(request);
  const url = new URL(request.url);
  const modeParam = url.searchParams.get("mode");
  const initialMode = modeParam === "collection" ? 2 : modeParam === "bulk" ? 1 : 0;

  const [entitlements, recentBatches] = await Promise.all([
    getShopEntitlements(shop.id),
    prisma.importBatch.findMany({
      where: { shopId: shop.id, type: "URL_EXTRACTION" },
      include: {
        jobs: {
          include: {
            productDraft: {
              select: { id: true, title: true, importId: true, warningsJson: true },
            },
          },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 5,
    }),
  ]);

  const maxCollectionProducts =
    entitlements.plan.code === "FREE"
      ? entitlements.limits.maxProductsPerStoreUrl
      : entitlements.plan.code === "BUSINESS"
        ? 1000
        : 500;

  return {
    initialMode,
    maxUrlsPerBatch: entitlements.limits.maxUrlsPerBatch,
    maxProductsPerStoreUrl: entitlements.limits.maxProductsPerStoreUrl,
    maxCollectionProducts,
    allowBulkUrlImport: entitlements.limits.features.bulkUrlImport,
    allowSelectiveStoreImport: entitlements.limits.features.selectiveStoreImport,
    freeOneTimeUsed: entitlements.freeOneTimeUsed,
    isLiveShopifyConnected,
    defaultStatus: shop.settingsJson
      ? JSON.parse(shop.settingsJson)?.general?.defaultStatus || "DRAFT"
      : "DRAFT",
    planName: entitlements.plan.name,
    recentBatches,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, admin } = await requireShopContext(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "extract");

  const statusRaw = String(formData.get("importStatus") || "DRAFT").toUpperCase();
  const importStatusOverride: "DRAFT" | "ACTIVE" =
    statusRaw === "ACTIVE" ? "ACTIVE" : "DRAFT";
  const tagsOverride = String(formData.get("importTags") || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const stockRaw = String(formData.get("inventoryStock") || "").trim();
  const inventoryStockOverride =
    stockRaw !== "" && Number.isFinite(Number(stockRaw))
      ? Math.max(0, Math.trunc(Number(stockRaw)))
      : null;
  const trackInventoryOverride = formData.get("trackInventory") !== "false";

  const importDefaults = {
    status: importStatusOverride,
    tags: tagsOverride,
    inventoryQuantity: inventoryStockOverride,
    trackInventory: trackInventoryOverride,
  };

  try {
    if (intent === "retry") {
      const batchId = String(formData.get("batchId") || "");
      const batch = await retryFailedExtractionJobs(shop.id, batchId);
      return {
        ok: true,
        mode: "extracted" as const,
        batchId: batch.id,
        message: `Retried failed URLs in batch ${batch.id}.`,
      };
    }

    if (intent === "import_collection") {
      const legalConfirmed = formData.get("legalConfirmed") === "true";
      const targetUrl = String(formData.get("url") || "").trim();
      const collectionNameOverride = String(formData.get("collectionName") || "").trim();
      const collectionHandle = String(formData.get("collectionHandle") || "").trim();
      const collectionImageUrl = String(formData.get("collectionImageUrl") || "").trim();
      const collectionDescription = String(formData.get("collectionDescription") || "").trim();
      const collectionSeoTitle = String(formData.get("collectionSeoTitle") || "").trim();
      const collectionSeoDescription = String(formData.get("collectionSeoDescription") || "").trim();
      const importScope =
        String(formData.get("collectionScope") || "ALL") === "CUSTOM" ? "CUSTOM" : "ALL";
      const customLimitRaw = String(formData.get("collectionCustomLimit") || "").trim();
      const customLimit = customLimitRaw ? Number(customLimitRaw) : undefined;
      const pushDirectlyToShopify = formData.get("pushDirectlyToShopify") === "true";

      const res = await runCollectionImport({
        shopId: shop.id,
        url: targetUrl,
        legalConfirmed,
        admin,
        collectionNameOverride,
        collectionOverrides: {
          title: collectionNameOverride || undefined,
          handle: collectionHandle || undefined,
          imageUrl: collectionImageUrl || undefined,
          descriptionHtml: collectionDescription || undefined,
          seoTitle: collectionSeoTitle || undefined,
          seoDescription: collectionSeoDescription || undefined,
        },
        importScope,
        customLimit,
        pushDirectlyToShopify,
        importDefaults,
      });

      const colLabel = res.shopifyCollection?.title || res.collectionTitle;
      return {
        ok: true,
        mode: "extracted" as const,
        batchId: res.batchId,
        message: res.pushSummary
          ? `Collection "${colLabel}" imported directly to Shopify: ${res.pushSummary.successCount}/${res.extractedCount} product(s) published & assigned to collection${res.pushSummary.failedCount > 0 ? ` (${res.pushSummary.failedCount} failed)` : ""}.`
          : `Extracted collection "${colLabel}" with ${res.extractedCount} product(s) into your catalog queue.`,
      };
    }

    if (intent === "scan_store") {
      const legalConfirmed = formData.get("legalConfirmed") === "true";
      const targetUrl = String(formData.get("url") || "").trim();
      const scanLimitRaw = String(formData.get("scanLimit") || "").trim();
      const customLimit = scanLimitRaw ? Number(scanLimitRaw) : undefined;
      const scanResult = await scanStoreCatalogForSelection({
        shopId: shop.id,
        url: targetUrl,
        legalConfirmed,
        customLimit,
      });
      return {
        ok: true,
        mode: "store_scan" as const,
        scanResult,
        message: `Found ${scanResult.items.length} product(s) from ${scanResult.collectionMeta?.title || scanResult.storeUrl}. Select the products you want to import below.`,
      };
    }

    if (intent === "import_selected_from_scan") {
      const scanBatchId = String(formData.get("scanBatchId") || "");
      const selectedIndices = JSON.parse(
        String(formData.get("selectedIndices") || "[]"),
      ) as number[];
      const createCollectionEnabled = formData.get("createCollection") === "true";
      const collectionTitleOverride = String(formData.get("collectionName") || "").trim();
      const collectionHandle = String(formData.get("collectionHandle") || "").trim();
      const collectionImageUrl = String(formData.get("collectionImageUrl") || "").trim();
      const collectionDescription = String(formData.get("collectionDescription") || "").trim();
      const collectionSeoTitle = String(formData.get("collectionSeoTitle") || "").trim();
      const collectionSeoDescription = String(formData.get("collectionSeoDescription") || "").trim();
      const pushDirectlyToShopify = formData.get("pushDirectlyToShopify") === "true";

      const res = await importSelectedFromStoreScan({
        shopId: shop.id,
        scanBatchId,
        selectedIndices,
        importDefaults,
        createCollection: createCollectionEnabled
          ? { enabled: true, titleOverride: collectionTitleOverride }
          : undefined,
        collectionOverrides: {
          title: collectionTitleOverride || undefined,
          handle: collectionHandle || undefined,
          imageUrl: collectionImageUrl || undefined,
          descriptionHtml: collectionDescription || undefined,
          seoTitle: collectionSeoTitle || undefined,
          seoDescription: collectionSeoDescription || undefined,
        },
        pushDirectlyToShopify,
        admin,
      });

      return {
        ok: true,
        mode: "extracted" as const,
        batchId: res.batch.id,
        message: res.pushSummary
          ? `Imported ${res.pushSummary.successCount}/${res.batch.successCount} selected product(s) directly to Shopify${res.shopifyCollection ? ` and assigned to collection "${res.shopifyCollection.title}"` : ""}.`
          : `Imported ${res.batch.successCount} selected product(s) into your catalog queue${res.shopifyCollection ? ` (linked to collection "${res.shopifyCollection.title}")` : ""}.`,
      };
    }

    const legalConfirmed = formData.get("legalConfirmed") === "true";
    const rawUrls = String(formData.get("urls") || "");
    const urls = rawUrls
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);

    const { batch, invalidUrls } = await enqueueUrlExtractionBatch({
      shopId: shop.id,
      urls,
      legalConfirmed,
      importDefaults,
    });

    const processed = await processExtractionBatch(shop.id, batch.id);
    return {
      ok: true,
      mode: "extracted" as const,
      batchId: processed.id,
      invalidUrls,
      message: `Extracted ${processed.successCount} product(s) (${processed.failedCount} failed). Review them below or in All Products.`,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

function clientAnalyzeUrl(raw: string): {
  valid: boolean;
  platform: string;
  normalized: string;
  isDirectProduct: boolean;
} {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { valid: false, platform: "INVALID", normalized: raw, isDirectProduct: false };
    }
    const host = parsed.hostname.toLowerCase();
    const isDirectProduct =
      /\/products\/[^/?#]+/i.test(parsed.pathname) ||
      /\/product\/[^/?#]+/i.test(parsed.pathname) ||
      host.includes("aliexpress.");
    let platform = "Generic";
    if (host.includes("aliexpress.")) platform = "AliExpress";
    else if (/\/products\/[^/]+/i.test(parsed.pathname)) platform = "Shopify";
    else if (/\/product\/[^/]+/i.test(parsed.pathname)) platform = "WooCommerce";
    else if (/\/collections\/[^/]+/i.test(parsed.pathname)) platform = "Shopify Collection";
    else platform = "Store / Catalog";
    parsed.hash = "";
    return { valid: true, platform, normalized: parsed.toString(), isDirectProduct };
  } catch {
    return { valid: false, platform: "INVALID", normalized: raw, isDirectProduct: false };
  }
}

export default function ImportProductsPage() {
  const {
    initialMode,
    maxUrlsPerBatch,
    maxProductsPerStoreUrl,
    maxCollectionProducts,
    allowBulkUrlImport,
    allowSelectiveStoreImport,
    freeOneTimeUsed,
    isLiveShopifyConnected,
    defaultStatus,
    planName,
    recentBatches,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const submit = useSubmit();
  const isSubmitting = navigation.state === "submitting";

  const [selectedTab, setSelectedTab] = useState(initialMode);
  const [singleUrl, setSingleUrl] = useState("");
  const [bulkUrlsText, setBulkUrlsText] = useState("");
  const [collectionUrl, setCollectionUrl] = useState("");
  const [collectionName, setCollectionName] = useState("");
  const [collectionHandle, setCollectionHandle] = useState("");
  const [collectionImageUrl, setCollectionImageUrl] = useState("");
  const [collectionDescription, setCollectionDescription] = useState("");
  const [collectionSeoTitle, setCollectionSeoTitle] = useState("");
  const [collectionSeoDescription, setCollectionSeoDescription] = useState("");
  const [showCollectionAdvanced, setShowCollectionAdvanced] = useState(false);
  const [collectionMode, setCollectionMode] = useState<"ALL" | "CUSTOM" | "SCAN">("ALL");
  const [collectionCustomLimit, setCollectionCustomLimit] = useState("20");
  const [collectionPushDirect, setCollectionPushDirect] = useState(isLiveShopifyConnected);
  const [legalConfirmed, setLegalConfirmed] = useState(false);
  const [importStatus, setImportStatus] = useState<"DRAFT" | "ACTIVE">(
    defaultStatus === "ACTIVE" ? "ACTIVE" : "DRAFT",
  );
  const [importTags, setImportTags] = useState("");
  const [inventoryStock, setInventoryStock] = useState("");
  const [trackInventory, setTrackInventory] = useState(true);

  const [scanFilter, setScanFilter] = useState("");
  const [selectedScanIndices, setSelectedScanIndices] = useState<number[]>([]);
  const [scanCreateCollection, setScanCreateCollection] = useState(true);
  const [scanCollectionName, setScanCollectionName] = useState("");
  const [scanPushDirect, setScanPushDirect] = useState(isLiveShopifyConnected);
  const [scanQuickSelectN, setScanQuickSelectN] = useState("10");

  const scanResult =
    actionData && "mode" in actionData && actionData.mode === "store_scan"
      ? actionData.scanResult
      : null;

  useEffect(() => {
    if (scanResult?.items) {
      setSelectedScanIndices(scanResult.items.map((item) => item.index));
      setScanCollectionName(scanResult.collectionMeta?.title || "");
      setScanFilter("");
    }
  }, [scanResult?.scanBatchId]);

  useEffect(() => {
    if (
      actionData &&
      "ok" in actionData &&
      actionData.ok &&
      "mode" in actionData &&
      actionData.mode === "extracted"
    ) {
      setSingleUrl("");
      setBulkUrlsText("");
      setCollectionUrl("");
      setCollectionName("");
      setCollectionHandle("");
      setCollectionImageUrl("");
      setCollectionDescription("");
      setCollectionSeoTitle("");
      setCollectionSeoDescription("");
      setShowCollectionAdvanced(false);
      setCollectionMode("ALL");
      setCollectionCustomLimit("20");
      setImportTags("");
      setInventoryStock("");
      setImportStatus(defaultStatus === "ACTIVE" ? "ACTIVE" : "DRAFT");
      setTrackInventory(true);
      setLegalConfirmed(false);
      setScanCollectionName("");
      setScanFilter("");
      setSelectedScanIndices([]);
      revalidator.revalidate();
    }
  }, [actionData]);

  const filteredScanItems: StoreScanPreviewItem[] = useMemo(() => {
    if (!scanResult?.items) return [];
    const q = scanFilter.trim().toLowerCase();
    if (!q) return scanResult.items;
    return scanResult.items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.vendor.toLowerCase().includes(q) ||
        item.productType.toLowerCase().includes(q),
    );
  }, [scanResult, scanFilter]);

  const parsedBulkRows = useMemo(() => {
    const lines = bulkUrlsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const seen = new Set<string>();
    return lines.map((raw, index) => {
      const info = clientAnalyzeUrl(raw);
      const isDuplicate = info.valid && seen.has(info.normalized);
      if (info.valid) seen.add(info.normalized);
      return { index, raw, ...info, isDuplicate };
    });
  }, [bulkUrlsText]);

  const singleAnalysis = useMemo(
    () => (singleUrl.trim() ? clientAnalyzeUrl(singleUrl) : null),
    [singleUrl],
  );

  const collectionAnalysis = useMemo(
    () => (collectionUrl.trim() ? clientAnalyzeUrl(collectionUrl) : null),
    [collectionUrl],
  );

  const handleTxtUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const merged = [bulkUrlsText, text].filter(Boolean).join("\n");
    setBulkUrlsText(merged);
  };

  const removeBulkIndex = (targetIdx: number) => {
    const lines = bulkUrlsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    lines.splice(targetIdx, 1);
    setBulkUrlsText(lines.join("\n"));
  };

  const deduplicateBulk = () => {
    const unique = Array.from(
      new Set(
        bulkUrlsText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
      ),
    );
    setBulkUrlsText(unique.join("\n"));
  };

  const handleStartExtraction = () => {
    const payload = selectedTab === 0 ? singleUrl.trim() : bulkUrlsText.trim();
    const formData = new FormData();
    formData.set("intent", "extract");
    formData.set("urls", payload);
    formData.set("legalConfirmed", String(legalConfirmed));
    formData.set("importStatus", importStatus);
    formData.set("importTags", importTags);
    formData.set("inventoryStock", inventoryStock);
    formData.set("trackInventory", String(trackInventory));
    submit(formData, { method: "post" });
  };

  const handleScanStore = (urlOverride?: string, scanLimit?: number) => {
    const formData = new FormData();
    formData.set("intent", "scan_store");
    formData.set("url", (urlOverride ?? singleUrl).trim());
    formData.set("legalConfirmed", String(legalConfirmed));
    if (scanLimit && Number.isFinite(scanLimit)) {
      formData.set("scanLimit", String(scanLimit));
    }
    submit(formData, { method: "post" });
  };

  const handleImportCollection = () => {
    if (collectionMode === "SCAN") {
      const scanCap = Number(collectionCustomLimit) || maxCollectionProducts;
      handleScanStore(collectionUrl, Math.min(maxCollectionProducts, Math.max(1, scanCap)));
      return;
    }
    const formData = new FormData();
    formData.set("intent", "import_collection");
    formData.set("url", collectionUrl.trim());
    formData.set("collectionName", collectionName.trim());
    formData.set("collectionHandle", collectionHandle.trim());
    formData.set("collectionImageUrl", collectionImageUrl.trim());
    formData.set("collectionDescription", collectionDescription.trim());
    formData.set("collectionSeoTitle", collectionSeoTitle.trim());
    formData.set("collectionSeoDescription", collectionSeoDescription.trim());
    formData.set("collectionScope", collectionMode);
    formData.set("collectionCustomLimit", collectionCustomLimit);
    formData.set("pushDirectlyToShopify", String(collectionPushDirect));
    formData.set("legalConfirmed", String(legalConfirmed));
    formData.set("importStatus", importStatus);
    formData.set("importTags", importTags);
    formData.set("inventoryStock", inventoryStock);
    formData.set("trackInventory", String(trackInventory));
    submit(formData, { method: "post" });
  };

  const handleImportSelectedFromScan = () => {
    if (!scanResult) return;
    const formData = new FormData();
    formData.set("intent", "import_selected_from_scan");
    formData.set("scanBatchId", scanResult.scanBatchId);
    formData.set("selectedIndices", JSON.stringify(selectedScanIndices));
    formData.set("createCollection", String(scanCreateCollection));
    formData.set("collectionName", scanCollectionName.trim());
    formData.set("collectionHandle", collectionHandle.trim());
    formData.set("collectionImageUrl", collectionImageUrl.trim());
    formData.set("collectionDescription", collectionDescription.trim());
    formData.set("collectionSeoTitle", collectionSeoTitle.trim());
    formData.set("collectionSeoDescription", collectionSeoDescription.trim());
    formData.set("pushDirectlyToShopify", String(scanPushDirect));
    formData.set("importStatus", importStatus);
    formData.set("importTags", importTags);
    formData.set("inventoryStock", inventoryStock);
    formData.set("trackInventory", String(trackInventory));
    submit(formData, { method: "post" });
  };

  const handleRetryBatch = (batchId: string) => {
    const formData = new FormData();
    formData.set("intent", "retry");
    formData.set("batchId", batchId);
    submit(formData, { method: "post" });
  };

  const allFilteredSelected =
    filteredScanItems.length > 0 &&
    filteredScanItems.every((item) => selectedScanIndices.includes(item.index));

  const currentStep = scanResult ? 2 : 1;

  return (
    <Page
      title="Import products"
      subtitle="Bring products into your catalog. Review everything before it goes live."
      secondaryActions={[{ content: "View import queue →", url: "/app/products" }]}
    >
      <BlockStack gap="400">
        {/* 3-Step Horizontal Stepper */}
        <div className="mm-stepper">
          <div className="mm-stepper-item">
            <span
              className={`mm-stepper-circle ${currentStep === 1 ? "mm-stepper-circle--active" : ""}`}
            >
              1
            </span>
            <div>
              <Text as="p" variant="bodySm" fontWeight="semibold">
                Add your source
              </Text>
              <Text as="p" variant="bodyXs" tone="subdued">
                Paste a product, collection or store URL
              </Text>
            </div>
          </div>

          <div className="mm-stepper-item">
            <span
              className={`mm-stepper-circle ${currentStep === 2 ? "mm-stepper-circle--active" : ""}`}
            >
              2
            </span>
            <div>
              <Text as="p" variant="bodySm" fontWeight="semibold">
                Select products
              </Text>
              <Text as="p" variant="bodyXs" tone="subdued">
                Choose what belongs in your store
              </Text>
            </div>
          </div>

          <div className="mm-stepper-item">
            <span className="mm-stepper-circle">3</span>
            <div>
              <Text as="p" variant="bodySm" fontWeight="semibold">
                Review &amp; import
              </Text>
              <Text as="p" variant="bodyXs" tone="subdued">
                Edit details and send to Shopify
              </Text>
            </div>
          </div>
        </div>

        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Import failed">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}

        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Success">
            <p>{actionData.message}</p>
          </Banner>
        ) : null}

        <Layout>
          <Layout.Section>
            <Card>
              <BlockStack gap="400">
                {/* Segmented Pill Switcher */}
                <div className="mm-seg-bar">
                  <button
                    type="button"
                    className={`mm-seg-btn ${selectedTab === 0 ? "mm-seg-btn--active" : ""}`}
                    onClick={() => setSelectedTab(0)}
                  >
                    Product / Store URL
                  </button>
                  <button
                    type="button"
                    className={`mm-seg-btn ${selectedTab === 1 ? "mm-seg-btn--active" : ""}`}
                    onClick={() => setSelectedTab(1)}
                  >
                    {`Bulk URLs · up to ${maxUrlsPerBatch}`}
                  </button>
                  <button
                    type="button"
                    className={`mm-seg-btn ${selectedTab === 2 ? "mm-seg-btn--active" : ""}`}
                    onClick={() => setSelectedTab(2)}
                  >
                    Collection Import
                  </button>
                </div>

                {freeOneTimeUsed ? (
                  <Banner tone="warning" title="Free plan one-time import already used">
                    <p>
                      Your <strong>{planName}</strong> plan includes a one-time URL import (up to{" "}
                      {maxProductsPerStoreUrl} products).{" "}
                      <Link to="/app/pricing">Upgrade to Pro or Business</Link> to unlock additional
                      imports and selective store product picking.
                    </p>
                  </Banner>
                ) : null}

                {selectedTab === 0 ? (
                  <>
                    <TextField
                      label="Product, store or collection URL"
                      value={singleUrl}
                      onChange={setSingleUrl}
                      disabled={freeOneTimeUsed}
                      placeholder="https://example-store.com/products/item"
                      autoComplete="off"
                      helpText={
                        allowSelectiveStoreImport
                          ? `On ${planName}, scan up to ${maxProductsPerStoreUrl} products from a store or collection URL, then hand-pick the items to import.`
                          : `On ${planName}, pasting a store or collection URL imports the first ${maxProductsPerStoreUrl} products automatically.`
                      }
                      error={
                        singleAnalysis && !singleAnalysis.valid
                          ? "Enter a valid http:// or https:// product or store URL."
                          : undefined
                      }
                    />
                    {singleAnalysis && singleAnalysis.valid ? (
                      <InlineStack gap="200" blockAlign="center" wrap>
                        <Text as="span" variant="bodySm" tone="subdued">
                          Detected source type:
                        </Text>
                        <StatusBadge status={singleAnalysis.platform} />
                        {!singleAnalysis.isDirectProduct ? (
                          <Button
                            size="slim"
                            variant="plain"
                            onClick={() => {
                              setCollectionUrl(singleUrl);
                              setSelectedTab(2);
                            }}
                          >
                            Switch to Collection Importer (auto-create collection &amp; custom size) →
                          </Button>
                        ) : null}
                      </InlineStack>
                    ) : null}
                  </>
                ) : selectedTab === 1 ? (
                  <>
                    {!allowBulkUrlImport ? (
                      <Banner
                        tone="warning"
                        title={`Bulk URL import requires Pro or Business (${planName})`}
                      >
                        <p>
                          Your current plan allows 1 URL per batch.{" "}
                          <Link to="/app/pricing">Upgrade your plan</Link> to extract up to 100–500
                          URLs simultaneously.
                        </p>
                      </Banner>
                    ) : null}

                    <TextField
                      label="Multiple product URLs (one URL per line)"
                      value={bulkUrlsText}
                      onChange={setBulkUrlsText}
                      multiline={6}
                      placeholder={
                        "https://example-store.com/products/product-one\nhttps://example-store.com/products/product-two"
                      }
                      autoComplete="off"
                    />

                    <InlineStack align="space-between" blockAlign="center">
                      <label style={{ fontSize: 13 }}>
                        Upload <code>.txt</code> URL list:{" "}
                        <input type="file" accept=".txt,text/plain" onChange={handleTxtUpload} />
                      </label>
                      <Button onClick={deduplicateBulk} disabled={parsedBulkRows.length === 0}>
                        Remove duplicates
                      </Button>
                    </InlineStack>

                    {parsedBulkRows.length > 0 ? (
                      <DataTable
                        columnContentTypes={["text", "text", "text", "text"]}
                        headings={["URL", "Platform", "Validation", "Action"]}
                        rows={parsedBulkRows.slice(0, 50).map((row) => [
                          row.raw,
                          row.platform,
                          !row.valid
                            ? "Invalid URL"
                            : row.isDuplicate
                              ? "Duplicate (will skip)"
                              : "Valid",
                          <Button
                            key={row.index}
                            size="slim"
                            tone="critical"
                            variant="plain"
                            onClick={() => removeBulkIndex(row.index)}
                          >
                            Remove
                          </Button>,
                        ])}
                      />
                    ) : null}
                  </>
                ) : (
                  <BlockStack gap="300">
                    <TextField
                      label="Collection or category URL"
                      value={collectionUrl}
                      onChange={setCollectionUrl}
                      disabled={freeOneTimeUsed}
                      placeholder="https://example-store.com/collections/crossbody-bags"
                      autoComplete="off"
                      helpText={`Extracts the collection name and products automatically (up to ${maxCollectionProducts} products on ${planName}).`}
                      error={
                        collectionAnalysis && !collectionAnalysis.valid
                          ? "Enter a valid http:// or https:// collection URL."
                          : undefined
                      }
                    />

                    <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
                      <TextField
                        label="Collection name (optional)"
                        value={collectionName}
                        onChange={setCollectionName}
                        disabled={freeOneTimeUsed}
                        placeholder="Auto-detect from website"
                        helpText="Leave blank to keep source title."
                        autoComplete="off"
                      />
                      <Select
                        label="Collection size / mode"
                        options={[
                          {
                            label: `All products in collection (up to ${maxCollectionProducts})`,
                            value: "ALL",
                          },
                          { label: "Custom product count", value: "CUSTOM" },
                          ...(allowSelectiveStoreImport
                            ? [{ label: "Scan & hand-pick products", value: "SCAN" }]
                            : []),
                        ]}
                        value={collectionMode}
                        disabled={freeOneTimeUsed}
                        onChange={(v) => setCollectionMode(v as "ALL" | "CUSTOM" | "SCAN")}
                      />
                      {collectionMode === "CUSTOM" || collectionMode === "SCAN" ? (
                        <TextField
                          label={
                            collectionMode === "SCAN"
                              ? "Max products to scan"
                              : "Custom product count"
                          }
                          type="number"
                          min={1}
                          max={maxCollectionProducts}
                          value={collectionCustomLimit}
                          disabled={freeOneTimeUsed}
                          onChange={setCollectionCustomLimit}
                          helpText={`Customizable: 1 to ${maxCollectionProducts} products`}
                          autoComplete="off"
                        />
                      ) : (
                        <Box paddingBlockStart="600">
                          <span className="mm-chip mm-chip--mint">
                            {`All items · up to ${maxCollectionProducts}`}
                          </span>
                        </Box>
                      )}
                    </InlineGrid>

                    <Checkbox
                      label="Create collection in Shopify & import all products directly to my store (assigns every product to this collection)"
                      checked={collectionPushDirect}
                      disabled={freeOneTimeUsed || !isLiveShopifyConnected}
                      onChange={setCollectionPushDirect}
                      helpText={
                        isLiveShopifyConnected
                          ? "When checked, MerchMorph creates/matches the collection in Shopify, sets stock & status, and assigns every imported product automatically."
                          : "Open inside Shopify Admin to push directly; products will still be saved to your queue."
                      }
                    />

                    <div>
                      <Button
                        size="slim"
                        onClick={() => setShowCollectionAdvanced((v) => !v)}
                        disabled={freeOneTimeUsed}
                      >
                        {showCollectionAdvanced
                          ? "Hide collection image, description & SEO ▲"
                          : "Customize collection image, description & SEO (optional) ▼"}
                      </Button>
                    </div>

                    {showCollectionAdvanced ? (
                      <div
                        style={{
                          background: "var(--mm-surface-muted)",
                          border: "1px solid var(--mm-border)",
                          borderRadius: 10,
                          padding: 16,
                        }}
                      >
                        <BlockStack gap="300">
                          <Text as="p" variant="bodySm" fontWeight="semibold">
                            Optional collection details (synced directly to Shopify — no need to edit in Shopify Admin)
                          </Text>

                          <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
                            <TextField
                              label="Featured image URL (optional)"
                              value={collectionImageUrl}
                              onChange={setCollectionImageUrl}
                              disabled={freeOneTimeUsed}
                              placeholder="https://cdn.example.com/collection-banner.jpg"
                              helpText="Leave blank to use source collection's image if available."
                              autoComplete="off"
                            />
                            <TextField
                              label="Collection URL handle / slug (optional)"
                              value={collectionHandle}
                              onChange={setCollectionHandle}
                              disabled={freeOneTimeUsed}
                              placeholder="e.g. summer-globe-heels"
                              helpText="Sets /collections/<handle> URL in Shopify."
                              autoComplete="off"
                            />
                          </InlineGrid>

                          {collectionImageUrl.trim() && /^https?:\/\//i.test(collectionImageUrl.trim()) ? (
                            <InlineStack gap="200" blockAlign="center">
                              <Thumbnail
                                source={collectionImageUrl.trim()}
                                alt={collectionName || "Collection preview"}
                                size="medium"
                              />
                              <Text as="span" variant="bodyXs" tone="subdued">
                                Collection featured image preview
                              </Text>
                            </InlineStack>
                          ) : null}

                          <TextField
                            label="Collection description (optional)"
                            value={collectionDescription}
                            onChange={setCollectionDescription}
                            disabled={freeOneTimeUsed}
                            multiline={3}
                            placeholder="Write or customize collection description (HTML or plain text)..."
                            autoComplete="off"
                          />

                          <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
                            <TextField
                              label="SEO meta title (optional)"
                              value={collectionSeoTitle}
                              onChange={setCollectionSeoTitle}
                              disabled={freeOneTimeUsed}
                              maxLength={70}
                              showCharacterCount
                              placeholder="Collection SEO title"
                              autoComplete="off"
                            />
                            <TextField
                              label="SEO meta description (optional)"
                              value={collectionSeoDescription}
                              onChange={setCollectionSeoDescription}
                              disabled={freeOneTimeUsed}
                              maxLength={320}
                              showCharacterCount
                              placeholder="Short summary for Google search results"
                              autoComplete="off"
                            />
                          </InlineGrid>
                        </BlockStack>
                      </div>
                    ) : null}
                  </BlockStack>
                )}

                <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
                  <Select
                    label="Product status"
                    options={[
                      { label: "Draft (review first)", value: "DRAFT" },
                      { label: "Active (live in store)", value: "ACTIVE" },
                    ]}
                    value={importStatus}
                    disabled={freeOneTimeUsed}
                    onChange={(val) => setImportStatus(val as "DRAFT" | "ACTIVE")}
                  />
                  <TextField
                    label="Inventory per variant"
                    type="number"
                    value={inventoryStock}
                    disabled={freeOneTimeUsed || !trackInventory}
                    onChange={setInventoryStock}
                    placeholder="10"
                    autoComplete="off"
                  />
                  <TextField
                    label="Add tags"
                    value={importTags}
                    disabled={freeOneTimeUsed}
                    onChange={setImportTags}
                    placeholder="new-arrival, trending"
                    autoComplete="off"
                  />
                </InlineGrid>

                <BlockStack gap="150">
                  <Checkbox
                    label="Track inventory quantities in Shopify"
                    checked={trackInventory}
                    disabled={freeOneTimeUsed}
                    onChange={setTrackInventory}
                  />
                  <Checkbox
                    label="I confirm I have the legal right and permission to import these product details and media assets."
                    checked={legalConfirmed}
                    disabled={freeOneTimeUsed}
                    onChange={setLegalConfirmed}
                  />
                </BlockStack>

                <BlockStack gap="200">
                  <InlineStack gap="200" blockAlign="center" wrap>
                    {selectedTab === 2 ? (
                      <Button
                        variant="primary"
                        loading={isSubmitting}
                        disabled={freeOneTimeUsed || !legalConfirmed || !collectionAnalysis?.valid}
                        onClick={handleImportCollection}
                      >
                        {collectionMode === "SCAN"
                          ? "Scan collection & pick products"
                          : collectionPushDirect
                            ? "Import collection directly to Shopify"
                            : "Extract collection to queue"}
                      </Button>
                    ) : selectedTab === 0 &&
                    allowSelectiveStoreImport &&
                    !singleAnalysis?.isDirectProduct ? (
                      <>
                        <Button
                          variant="primary"
                          loading={isSubmitting}
                          disabled={freeOneTimeUsed || !legalConfirmed || !singleAnalysis?.valid}
                          onClick={() => handleScanStore()}
                        >
                          Scan &amp; select products
                        </Button>
                        <Button
                          loading={isSubmitting}
                          disabled={freeOneTimeUsed || !legalConfirmed || !singleAnalysis?.valid}
                          onClick={handleStartExtraction}
                        >
                          {`Quick import · up to ${maxProductsPerStoreUrl}`}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          variant="primary"
                          loading={isSubmitting}
                          disabled={
                            freeOneTimeUsed ||
                            !legalConfirmed ||
                            (selectedTab === 0
                              ? !singleAnalysis?.valid
                              : parsedBulkRows.filter((r) => r.valid).length === 0)
                          }
                          onClick={handleStartExtraction}
                        >
                          {selectedTab === 0 ? "Extract product" : "Start bulk extraction"}
                        </Button>
                        {selectedTab === 0 && allowSelectiveStoreImport ? (
                          <Button
                            loading={isSubmitting}
                            disabled={freeOneTimeUsed || !legalConfirmed || !singleAnalysis?.valid}
                            onClick={() => handleScanStore()}
                          >
                            Scan store catalog instead
                          </Button>
                        ) : null}
                      </>
                    )}
                  </InlineStack>

                  <Text as="p" variant="bodyXs" tone="subdued">
                    Add a source URL and confirm permission to enable importing.
                  </Text>
                  <Box paddingBlockStart="100">
                    <Link to="/app/products" style={{ fontSize: 12.5, fontWeight: 600 }}>
                      Already imported products? Go to product queue →
                    </Link>
                  </Box>
                </BlockStack>
              </BlockStack>
            </Card>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            <BlockStack gap="400">
              <Card>
                <BlockStack gap="150">
                  <Text as="h2" variant="headingSm">
                    You stay in control
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued">
                    Imported products are saved as drafts. Nothing is published to Shopify until you
                    review and choose to import.
                  </Text>
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingSm">
                    Store &amp; product importing
                  </Text>
                  <div>
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        color: "var(--mm-emerald)",
                        letterSpacing: "0.04em",
                        marginBottom: 4,
                      }}
                    >
                      FREE PLAN
                    </div>
                    <Text as="p" variant="bodySm" tone="subdued">
                      Store and collection URLs automatically extract the first 5 products (one-time).
                    </Text>
                  </div>
                  <div>
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        color: "var(--mm-emerald)",
                        letterSpacing: "0.04em",
                        marginBottom: 4,
                      }}
                    >
                      PRO &amp; BUSINESS
                    </div>
                    <Text as="p" variant="bodySm" tone="subdued">
                      Scan 50–250 products from compatible stores and choose the products you want.
                    </Text>
                  </div>
                  <Text as="p" variant="bodyXs" tone="subdued">
                    MerchMorph never bypasses CAPTCHAs, login walls, or anti-bot protections.
                  </Text>
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>
        </Layout>

        {/* Paid Plan Interactive Store Product Selection Table */}
        {scanResult ? (
          <Card padding="0">
            <Box padding="400" paddingBlockEnd="300">
              <BlockStack gap="300">
                <InlineStack align="space-between" blockAlign="center" wrap>
                  <BlockStack gap="050">
                    <Text as="h2" variant="headingMd">
                      Select products to import ({selectedScanIndices.length} of{" "}
                      {scanResult.items.length} selected)
                    </Text>
                    <Text as="p" variant="bodySm" tone="subdued">
                      Scanned from {scanResult.storeUrl} (plan limit: up to {scanResult.maxLimit}{" "}
                      products)
                    </Text>
                  </BlockStack>

                  <InlineStack gap="200" blockAlign="center" wrap>
                    <Button
                      size="slim"
                      onClick={() =>
                        setSelectedScanIndices(scanResult.items.map((item) => item.index))
                      }
                    >
                      {`Select all (${scanResult.items.length})`}
                    </Button>
                    <div style={{ width: 82 }}>
                      <TextField
                        label="First N"
                        labelHidden
                        type="number"
                        min={1}
                        max={scanResult.items.length}
                        value={scanQuickSelectN}
                        onChange={setScanQuickSelectN}
                        autoComplete="off"
                      />
                    </div>
                    <Button
                      size="slim"
                      onClick={() => {
                        const n = Math.max(1, Number(scanQuickSelectN) || 10);
                        setSelectedScanIndices(
                          scanResult.items.slice(0, n).map((item) => item.index),
                        );
                      }}
                    >
                      {`Select first ${Math.max(1, Number(scanQuickSelectN) || 10)}`}
                    </Button>
                    <Button size="slim" onClick={() => setSelectedScanIndices([])}>
                      Clear
                    </Button>
                    <Button
                      variant="primary"
                      loading={isSubmitting}
                      disabled={selectedScanIndices.length === 0}
                      onClick={handleImportSelectedFromScan}
                    >
                      {scanPushDirect
                        ? `Import ${selectedScanIndices.length} directly to Shopify`
                        : `Queue selected (${selectedScanIndices.length})`}
                    </Button>
                  </InlineStack>
                </InlineStack>

                <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
                  <Checkbox
                    label="Create & assign Shopify collection"
                    checked={scanCreateCollection}
                    disabled={!isLiveShopifyConnected}
                    onChange={setScanCreateCollection}
                  />
                  <TextField
                    label="Collection name"
                    labelHidden
                    placeholder="Collection title in Shopify"
                    value={scanCollectionName}
                    disabled={!scanCreateCollection || !isLiveShopifyConnected}
                    onChange={setScanCollectionName}
                    autoComplete="off"
                  />
                  <Checkbox
                    label="Push selected products directly to Shopify store"
                    checked={scanPushDirect}
                    disabled={!isLiveShopifyConnected}
                    onChange={setScanPushDirect}
                  />
                </InlineGrid>

                <TextField
                  label="Filter scanned products"
                  labelHidden
                  value={scanFilter}
                  onChange={setScanFilter}
                  placeholder="Filter by title, vendor, or category..."
                  autoComplete="off"
                />
              </BlockStack>
            </Box>

            <div className="mm-table-wrap">
              <table className="mm-table">
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>
                      <Checkbox
                        label=""
                        labelHidden
                        checked={allFilteredSelected}
                        onChange={(checked) => {
                          const visibleIndices = filteredScanItems.map((i) => i.index);
                          if (checked) {
                            setSelectedScanIndices((prev) =>
                              Array.from(new Set([...prev, ...visibleIndices])),
                            );
                          } else {
                            const hiddenSet = new Set(visibleIndices);
                            setSelectedScanIndices((prev) =>
                              prev.filter((id) => !hiddenSet.has(id)),
                            );
                          }
                        }}
                      />
                    </th>
                    <th>Product</th>
                    <th>Vendor / Type</th>
                    <th>Price</th>
                    <th>Variants</th>
                    <th>Images</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredScanItems.map((item) => {
                    const isSel = selectedScanIndices.includes(item.index);
                    return (
                      <tr key={item.index} className={isSel ? "mm-row-selected" : ""}>
                        <td>
                          <Checkbox
                            label=""
                            labelHidden
                            checked={isSel}
                            onChange={(checked) =>
                              setSelectedScanIndices((prev) =>
                                checked
                                  ? Array.from(new Set([...prev, item.index]))
                                  : prev.filter((i) => i !== item.index),
                              )
                            }
                          />
                        </td>
                        <td>
                          <div className="mm-product-cell">
                            <Thumbnail
                              source={item.thumbnailUrl || ImageIcon}
                              alt={item.title}
                              size="small"
                            />
                            <div>
                              <div style={{ fontWeight: 600 }}>{item.title}</div>
                              <div className="mm-product-sub">/{item.handle}</div>
                            </div>
                          </div>
                        </td>
                        <td>{[item.vendor, item.productType].filter(Boolean).join(" · ") || "-"}</td>
                        <td>${item.price.toFixed(2)}</td>
                        <td>{item.variantCount}</td>
                        <td>{item.imageCount}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        ) : null}

        {/* Recent Extraction Batches */}
        <Card padding="0">
          {recentBatches.length === 0 ? (
            <Box padding="400">
              <BlockStack gap="150">
                <Text as="h2" variant="headingMd">
                  Recent extraction batches
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  No URL extraction batches run yet.
                </Text>
              </BlockStack>
            </Box>
          ) : (
            recentBatches.map((batch, batchIdx) => (
              <div
                key={batch.id}
                style={{ borderTop: batchIdx > 0 ? "1px solid var(--mm-border)" : undefined }}
              >
                <Box padding="400" paddingBlockEnd="300">
                  <InlineStack align="space-between" blockAlign="center" wrap>
                    <div>
                      {batchIdx === 0 ? (
                        <Text as="h2" variant="headingMd">
                          Recent extraction batches
                        </Text>
                      ) : null}
                      <Text as="p" variant="bodyXs" tone="subdued">
                        <span style={{ color: "var(--mm-emerald)", fontWeight: 600 }}>
                          Batch {batch.id.slice(-8)} · {batch.status.toLowerCase()}
                        </span>
                      </Text>
                    </div>

                    <InlineStack gap="300" blockAlign="center">
                      <Text as="span" variant="bodySm" tone="subdued">
                        {batch.successCount}/{batch.totalCount} succeeded · {batch.totalImages}{" "}
                        images · {((batch.durationMs ?? 0) / 1000).toFixed(1)}s
                      </Text>
                      {batch.failedCount > 0 ? (
                        <Button size="slim" onClick={() => handleRetryBatch(batch.id)}>
                          {`Retry failed URLs (${batch.failedCount})`}
                        </Button>
                      ) : null}
                    </InlineStack>
                  </InlineStack>
                </Box>

                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th>Target URL</th>
                        <th>Status</th>
                        <th>Extraction notes</th>
                        <th style={{ textAlign: "right" }}>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batch.jobs.map((job) => {
                        const warnings = parseJsonSafe<Array<{ message: string }>>(
                          job.productDraft?.warningsJson,
                          [],
                        );
                        return (
                          <tr key={job.id}>
                            <td style={{ fontFamily: "ui-monospace, monospace", fontSize: 12.5 }}>
                              {job.targetUrl || "-"}
                            </td>
                            <td>
                              {job.status === "SUCCEEDED" ? (
                                <span className="mm-status-dot-inline">Succeeded</span>
                              ) : (
                                <StatusBadge status={job.status} />
                              )}
                            </td>
                            <td style={{ color: "var(--mm-muted)" }}>
                              {job.errorMessage
                                ? job.errorMessage
                                : warnings.length > 0
                                  ? `${warnings.length} extraction note${warnings.length === 1 ? "" : "s"}`
                                  : "Clean extraction"}
                            </td>
                            <td style={{ textAlign: "right" }}>
                              {job.productDraft ? (
                                <Link
                                  to={`/app/products/${job.productDraft.id}`}
                                  style={{ fontWeight: 600 }}
                                >
                                  Edit product
                                </Link>
                              ) : (
                                "-"
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ))
          )}
        </Card>
      </BlockStack>
    </Page>
  );
}
