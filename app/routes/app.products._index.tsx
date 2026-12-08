import { useEffect, useState } from "react";
import {
  Link,
  useActionData,
  useLoaderData,
  useNavigate,
  useNavigation,
  useRevalidator,
  useSearchParams,
  useSubmit,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import {
  ActionList,
  Banner,
  BlockStack,
  Box,
  Button,
  Card,
  Checkbox,
  InlineStack,
  Modal,
  Page,
  Popover,
  Select,
  Text,
  TextField,
  Thumbnail,
} from "@shopify/polaris";
import { ImageIcon, SearchIcon } from "@shopify/polaris-icons";
import { downloadFromApp } from "~/lib/download";
import prisma from "~/db.server";
import { parseJsonSafe, stringifyJsonSafe } from "~/lib/json";
import { requireShopContext } from "~/lib/tenant.server";
import {
  applyBulkOperation,
  deleteProductDrafts,
  duplicateProductDraft,
  listProductDrafts,
} from "~/services/products/catalog.server";
import { extractProductFromUrl } from "~/services/extractor";
import { runShopifyImportBatch } from "~/services/jobs/runner.server";
import { importProductDraftToShopify } from "~/services/shopify/productImporter.server";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const url = new URL(request.url);

  const search = url.searchParams.get("q") || "";
  const workflowStatus = url.searchParams.get("workflowStatus") || "ALL";
  const importStatus = url.searchParams.get("importStatus") || "ALL";
  const sourcePlatform = url.searchParams.get("sourcePlatform") || "ALL";
  const sortBy = (url.searchParams.get("sortBy") || "createdAt") as
    | "createdAt"
    | "title"
    | "updatedAt";
  const sortDir = (url.searchParams.get("sortDir") || "desc") as "asc" | "desc";
  const page = Math.max(1, Number(url.searchParams.get("page") || "1") || 1);
  const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get("pageSize") || "20") || 20));

  const [catalog, totalAll, readyCount, importedCount] = await Promise.all([
    listProductDrafts(shop.id, {
      search,
      workflowStatus,
      importStatus,
      sourcePlatform,
      sortBy,
      sortDir,
      page,
      pageSize,
    }),
    prisma.productDraft.count({ where: { shopId: shop.id } }),
    prisma.productDraft.count({
      where: { shopId: shop.id, importStatus: { in: ["NOT_IMPORTED", "QUEUED"] } },
    }),
    prisma.productDraft.count({
      where: { shopId: shop.id, importStatus: "IMPORTED" },
    }),
  ]);

  return {
    catalog,
    counts: { totalAll, readyCount, importedCount },
    filters: { search, workflowStatus, importStatus, sourcePlatform, sortBy, sortDir, pageSize },
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, admin } = await requireShopContext(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const idsRaw = String(formData.get("ids") || "");
  const ids = idsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    if (intent === "delete") {
      const res = await deleteProductDrafts(shop.id, ids);
      return { ok: true, message: `Deleted ${res.count} product(s).` };
    }
    if (intent === "duplicate" && ids[0]) {
      const copy = await duplicateProductDraft(shop.id, ids[0]);
      return { ok: true, message: `Duplicated product as "${copy.title}".` };
    }
    if (intent === "import_one" || intent === "import_selected") {
      const targetIds = intent === "import_one" ? ids.slice(0, 1) : ids;
      if (targetIds.length === 0) {
        return { ok: false, error: "Select at least one product to import." };
      }

      const statusOverride = String(formData.get("statusOverride") || "KEEP").toUpperCase();
      const extraTags = String(formData.get("extraTags") || "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const stockRaw = String(formData.get("inventoryStock") || "").trim();
      const stockValue =
        stockRaw !== "" && Number.isFinite(Number(stockRaw))
          ? Math.max(0, Math.trunc(Number(stockRaw)))
          : null;
      const trackInventory = formData.get("trackInventory") !== "false";

      const drafts = await prisma.productDraft.findMany({
        where: { shopId: shop.id, id: { in: targetIds } },
      });

      await prisma.$transaction(async (tx) => {
        for (const d of drafts) {
          const existingTags = parseJsonSafe<string[]>(d.tagsJson, []);
          const mergedTags =
            extraTags.length > 0
              ? Array.from(new Set([...existingTags, ...extraTags]))
              : existingTags;
          await tx.productDraft.update({
            where: { id: d.id },
            data: {
              ...(statusOverride === "ACTIVE" || statusOverride === "DRAFT"
                ? { status: statusOverride }
                : {}),
              ...(extraTags.length > 0 ? { tagsJson: stringifyJsonSafe(mergedTags) } : {}),
              trackInventory,
            },
          });

          if (stockValue !== null) {
            await tx.productVariantDraft.updateMany({
              where: { shopId: shop.id, productDraftId: d.id },
              data: { inventoryQuantity: stockValue },
            });
          }
        }
      });

      if (intent === "import_one") {
        const res = await importProductDraftToShopify({
          shopId: shop.id,
          productDraftId: targetIds[0],
          admin,
        });
        return {
          ok: true,
          message: `Imported to Shopify (${res.shopifyProductId}) with ${res.variantsCreated} variants and ${res.imagesUploaded} images.`,
        };
      }

      const res = await runShopifyImportBatch({
        shopId: shop.id,
        productDraftIds: targetIds,
        admin,
      });
      const firstError = res.results.find((r) => !r.ok)?.error;
      if (res.batch.failedCount > 0) {
        return {
          ok: res.batch.successCount > 0,
          ...(res.batch.successCount === 0
            ? { error: firstError || "Shopify import failed." }
            : {}),
          message: `Shopify import finished: ${res.batch.successCount} succeeded, ${res.batch.failedCount} failed.${firstError ? ` Error: ${firstError}` : ""}`,
        };
      }
      return {
        ok: true,
        message: `Shopify import finished: ${res.batch.successCount} succeeded, 0 failed.`,
      };
    }
    if (intent === "bulk_vendor") {
      const vendor = String(formData.get("vendor") || "");
      const res = await applyBulkOperation(shop.id, ids, { type: "CHANGE_VENDOR", vendor });
      return { ok: true, message: `Updated vendor on ${res.updatedCount} product(s).` };
    }
    if (intent === "bulk_tags") {
      const tags = String(formData.get("tags") || "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await applyBulkOperation(shop.id, ids, { type: "ADD_TAGS", tags });
      return { ok: true, message: `Added tags to ${res.updatedCount} product(s).` };
    }
    if (intent === "retry_extract" && ids[0]) {
      const draft = await prisma.productDraft.findFirst({ where: { id: ids[0], shopId: shop.id } });
      if (!draft?.sourceUrl) {
        return { ok: false, error: "This product has no source URL to re-extract." };
      }
      const extracted = await extractProductFromUrl(draft.sourceUrl);
      await prisma.productDraft.update({
        where: { id: draft.id },
        data: {
          title: extracted.title,
          descriptionHtml: extracted.descriptionHtml,
          vendor: extracted.vendor,
          extractionStatus: "COMPLETED",
          workflowStatus: "COMPLETED",
        },
      });
      return { ok: true, message: `Re-extracted "${extracted.title}" from source URL.` };
    }

    return { ok: false, error: "Unknown action." };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

export default function ProductQueuePage() {
  const { catalog, counts, filters } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const submit = useSubmit();
  const isBusy = navigation.state === "submitting";

  const [searchValue, setSearchValue] = useState(filters.search);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [clientError, setClientError] = useState<string | null>(null);
  const [previewProductId, setPreviewProductId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [vendorModalOpen, setVendorModalOpen] = useState(false);
  const [vendorValue, setVendorValue] = useState("");
  const [tagsModalOpen, setTagsModalOpen] = useState(false);
  const [tagsValue, setTagsValue] = useState("");
  const [importModalTargetIds, setImportModalTargetIds] = useState<string[] | null>(null);
  const [pushStatus, setPushStatus] = useState("ACTIVE");
  const [pushTags, setPushTags] = useState("");
  const [pushStock, setPushStock] = useState("");
  const [pushTrackInventory, setPushTrackInventory] = useState(true);

  const pageIds = catalog.items.map((p) => p.id);
  const allOnPageSelected =
    pageIds.length > 0 && pageIds.every((id) => selectedIds.includes(id));
  const someOnPageSelected =
    pageIds.some((id) => selectedIds.includes(id)) && !allOnPageSelected;

  const toggleAll = (checked: boolean) => {
    if (checked) {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...pageIds])));
    } else {
      const pageSet = new Set(pageIds);
      setSelectedIds((prev) => prev.filter((id) => !pageSet.has(id)));
    }
  };

  const toggleOne = (id: string, checked: boolean) => {
    setSelectedIds((prev) =>
      checked ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id),
    );
  };

  const updateFilter = (key: string, val: string) => {
    const next = new URLSearchParams(searchParams);
    if (!val || val === "ALL") next.delete(key);
    else next.set(key, val);
    if (key !== "page") {
      next.delete("page");
    }
    setSearchParams(next);
  };

  const postAction = (intent: string, ids: string[], extra?: Record<string, string>) => {
    const fd = new FormData();
    fd.set("intent", intent);
    fd.set("ids", ids.join(","));
    if (extra) {
      for (const [k, v] of Object.entries(extra)) fd.set(k, v);
    }
    submit(fd, { method: "post" });
  };

  useEffect(() => {
    setSearchValue(filters.search);
  }, [filters.search]);

  useEffect(() => {
    if (actionData && "ok" in actionData && actionData.ok) {
      setSelectedIds([]);
      setVendorValue("");
      setTagsValue("");
      setPushStatus("ACTIVE");
      setPushTags("");
      setPushStock("");
      setPushTrackInventory(true);
      revalidator.revalidate();
    }
  }, [actionData]);

  const previewProduct = catalog.items.find((p) => p.id === previewProductId) ?? null;

  const startIdx = catalog.total === 0 ? 0 : (catalog.page - 1) * catalog.pageSize + 1;
  const endIdx = Math.min(catalog.total, catalog.page * catalog.pageSize);
  const pageWindowStart = Math.max(1, Math.min(catalog.page - 3, Math.max(1, catalog.totalPages - 6)));
  const pageWindowEnd = Math.min(catalog.totalPages, pageWindowStart + 6);
  const pageNumbers = Array.from(
    { length: Math.max(0, pageWindowEnd - pageWindowStart + 1) },
    (_, i) => pageWindowStart + i,
  );

  const activeTab =
    filters.importStatus === "NOT_IMPORTED"
      ? "READY"
      : filters.importStatus === "IMPORTED"
        ? "IMPORTED"
        : "ALL";

  return (
    <Page
      title="All products"
      subtitle="Manage your catalog from first import to Shopify."
      primaryAction={{ content: "+ Import products", url: "/app/import" }}
      secondaryActions={[{ content: "Open bulk editor", url: "/app/bulk-editor" }]}
    >
      <BlockStack gap="400">
        {clientError ? (
          <Banner tone="critical" title="Export failed" onDismiss={() => setClientError(null)}>
            <p>{clientError}</p>
          </Banner>
        ) : null}
        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Action failed">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}
        {actionData && "message" in actionData && actionData.message ? (
          <Banner
            tone={actionData.ok ? "success" : "warning"}
            title={actionData.ok ? "Success" : "Completed with warnings"}
          >
            <p>{actionData.message}</p>
          </Banner>
        ) : null}

        {/* Soft Mint Catalog Banner */}
        <div className="mm-mint-banner">
          <div>
            <div className="mm-mint-title">{counts.totalAll} products in catalog</div>
            <div className="mm-mint-sub">
              Extraction is complete. Review product details before importing to Shopify.
            </div>
          </div>
          <Button
            onClick={() => {
              const targetIds =
                selectedIds.length > 0 ? selectedIds : catalog.items.map((p) => p.id);
              if (targetIds.length > 0) setImportModalTargetIds(targetIds);
            }}
          >
            Review import queue →
          </Button>
        </div>

        <Card padding="0">
          {/* Card Filter Tabs */}
          <div className="mm-line-tabs">
            <button
              type="button"
              className={`mm-line-tab ${activeTab === "ALL" ? "mm-line-tab--active" : ""}`}
              onClick={() => updateFilter("importStatus", "ALL")}
            >
              <span>All products</span>
              <span className="mm-line-tab-count">{counts.totalAll}</span>
            </button>
            <button
              type="button"
              className={`mm-line-tab ${activeTab === "READY" ? "mm-line-tab--active" : ""}`}
              onClick={() => updateFilter("importStatus", "NOT_IMPORTED")}
            >
              <span>Ready for Shopify</span>
              <span className="mm-line-tab-count">{counts.readyCount}</span>
            </button>
            <button
              type="button"
              className={`mm-line-tab ${activeTab === "IMPORTED" ? "mm-line-tab--active" : ""}`}
              onClick={() => updateFilter("importStatus", "IMPORTED")}
            >
              <span>Imported</span>
              {counts.importedCount > 0 ? (
                <span className="mm-line-tab-count">{counts.importedCount}</span>
              ) : null}
            </button>
          </div>

          <Box padding="400">
            <BlockStack gap="300">
              <InlineStack gap="200" align="space-between" blockAlign="center" wrap>
                <form
                  style={{ flex: 1, minWidth: 240 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    updateFilter("q", searchValue);
                  }}
                >
                  <TextField
                    label="Search catalog"
                    labelHidden
                    prefix={<SearchIcon width={16} />}
                    value={searchValue}
                    onChange={setSearchValue}
                    placeholder="Search title, import ID or vendor..."
                    autoComplete="off"
                    connectedRight={
                      <Button submit>Search</Button>
                    }
                  />
                </form>

                <InlineStack gap="200" wrap>
                  <Select
                    label="Workflow"
                    labelHidden
                    options={[
                      { label: "All workflows", value: "ALL" },
                      { label: "Completed", value: "COMPLETED" },
                      { label: "Needs Review", value: "NEEDS_REVIEW" },
                      { label: "Editing", value: "EDITING" },
                      { label: "Ready to Import", value: "READY_TO_IMPORT" },
                      { label: "Imported", value: "IMPORTED" },
                      { label: "Failed", value: "FAILED" },
                    ]}
                    value={filters.workflowStatus}
                    onChange={(v) => updateFilter("workflowStatus", v)}
                  />

                  <Select
                    label="Shopify Import"
                    labelHidden
                    options={[
                      { label: "All import states", value: "ALL" },
                      { label: "Not Imported", value: "NOT_IMPORTED" },
                      { label: "Imported", value: "IMPORTED" },
                      { label: "Failed", value: "FAILED" },
                    ]}
                    value={filters.importStatus}
                    onChange={(v) => updateFilter("importStatus", v)}
                  />

                  <Select
                    label="Source"
                    labelHidden
                    options={[
                      { label: "All platforms", value: "ALL" },
                      { label: "Shopify", value: "SHOPIFY" },
                      { label: "WooCommerce", value: "WOOCOMMERCE" },
                      { label: "AliExpress", value: "ALIEXPRESS" },
                      { label: "Generic", value: "GENERIC" },
                      { label: "Spreadsheet", value: "SPREADSHEET" },
                    ]}
                    value={filters.sourcePlatform}
                    onChange={(v) => updateFilter("sourcePlatform", v)}
                  />
                </InlineStack>
              </InlineStack>

              {selectedIds.length > 0 ? (
                <Banner tone="info" title={`${selectedIds.length} product(s) selected`}>
                  <BlockStack gap="200">
                    <InlineStack gap="200" blockAlign="center" wrap>
                      {catalog.matchingIds.length > selectedIds.length ? (
                        <Button
                          size="slim"
                          variant="plain"
                          onClick={() => setSelectedIds(catalog.matchingIds)}
                        >
                          {`Select all ${catalog.total} matching products`}
                        </Button>
                      ) : null}
                      <Button
                        size="slim"
                        variant="plain"
                        onClick={() => setSelectedIds([])}
                      >
                        Clear selection
                      </Button>
                    </InlineStack>
                    <InlineStack gap="200" wrap>
                      <Button
                        size="slim"
                        variant="primary"
                        onClick={() => setImportModalTargetIds(selectedIds)}
                      >
                        {`Import Selected (${selectedIds.length}) to Shopify`}
                      </Button>
                      <Button
                        size="slim"
                        onClick={() => navigate(`/app/bulk-editor?ids=${selectedIds.join(",")}`)}
                      >
                        Bulk Edit Selected
                      </Button>
                      <Button
                        size="slim"
                        onClick={async () => {
                          setClientError(null);
                          try {
                            await downloadFromApp(
                              `/api/spreadsheets/export?format=XLSX&scope=SELECTED&ids=${encodeURIComponent(selectedIds.join(","))}`,
                              "merchmorph-selected.xlsx",
                            );
                          } catch (err) {
                            setClientError((err as Error).message);
                          }
                        }}
                      >
                        Export Selected XLSX
                      </Button>
                      <Button size="slim" onClick={() => setVendorModalOpen(true)}>
                        Change Vendor
                      </Button>
                      <Button size="slim" onClick={() => setTagsModalOpen(true)}>
                        Add Tags
                      </Button>
                      <Button
                        size="slim"
                        tone="critical"
                        onClick={() => {
                          postAction("delete", selectedIds);
                          setSelectedIds([]);
                        }}
                      >
                        Delete Selected
                      </Button>
                    </InlineStack>
                  </BlockStack>
                </Banner>
              ) : null}
            </BlockStack>
          </Box>

          {catalog.items.length === 0 ? (
            <Box padding="400" paddingBlockStart="0">
              <Text as="p" variant="bodySm" tone="subdued">
                No products match your filters. Try importing a product URL or uploading a
                spreadsheet.
              </Text>
            </Box>
          ) : (
            <div className="mm-table-wrap">
              <table className="mm-table">
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>
                      <Checkbox
                        label=""
                        labelHidden
                        checked={
                          allOnPageSelected
                            ? true
                            : someOnPageSelected
                              ? "indeterminate"
                              : false
                        }
                        onChange={toggleAll}
                      />
                    </th>
                    <th>Product</th>
                    <th>Price</th>
                    <th>Assets</th>
                    <th>Extraction</th>
                    <th>Import</th>
                    <th style={{ textAlign: "right" }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {catalog.items.map((p) => {
                    const thumb = p.images[0]?.sourceUrl;
                    const price = p.variants[0]?.price ?? 0;
                    const isChecked = selectedIds.includes(p.id);
                    return (
                      <tr key={p.id} className={isChecked ? "mm-row-selected" : ""}>
                        <td>
                          <Checkbox
                            label=""
                            labelHidden
                            checked={isChecked}
                            onChange={(checked) => toggleOne(p.id, checked)}
                          />
                        </td>
                        <td>
                          <div className="mm-product-cell">
                            <Thumbnail
                              source={thumb || ImageIcon}
                              alt={p.title}
                              size="small"
                            />
                            <div>
                              <Link
                                to={`/app/products/${p.id}`}
                                className="mm-product-title-link"
                              >
                                {p.title}
                              </Link>
                              <div className="mm-product-sub">
                                {p.importId}
                                <br />
                                {p.sourceDomain || p.vendor || "Manual"}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td style={{ fontWeight: 600 }}>${price.toFixed(2)}</td>
                        <td style={{ color: "var(--mm-muted)", fontSize: 12.5, lineHeight: 1.4 }}>
                          <div>{p.variants.length} variants</div>
                          <div>{p.images.length} images</div>
                        </td>
                        <td>
                          <StatusBadge status={p.extractionStatus} />
                        </td>
                        <td>
                          <StatusBadge status={p.importStatus} />
                        </td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          <InlineStack gap="100" align="end" wrap={false}>
                            <Button
                              size="slim"
                              loading={isBusy}
                              onClick={() => navigate(`/app/products/${p.id}`)}
                            >
                              Edit
                            </Button>
                            <Popover
                              active={openMenuId === p.id}
                              activator={
                                <Button
                                  size="slim"
                                  onClick={() =>
                                    setOpenMenuId((cur) => (cur === p.id ? null : p.id))
                                  }
                                >
                                  •••
                                </Button>
                              }
                              onClose={() => setOpenMenuId(null)}
                            >
                              <ActionList
                                items={[
                                  {
                                    content: "Import to Shopify",
                                    onAction: () => {
                                      setOpenMenuId(null);
                                      setImportModalTargetIds([p.id]);
                                    },
                                  },
                                  {
                                    content: "Quick Preview",
                                    onAction: () => {
                                      setOpenMenuId(null);
                                      setPreviewProductId(p.id);
                                    },
                                  },
                                  {
                                    content: "Duplicate",
                                    onAction: () => {
                                      setOpenMenuId(null);
                                      postAction("duplicate", [p.id]);
                                    },
                                  },
                                  ...(p.sourceUrl
                                    ? [
                                        {
                                          content: "Retry Extraction",
                                          onAction: () => {
                                            setOpenMenuId(null);
                                            postAction("retry_extract", [p.id]);
                                          },
                                        },
                                      ]
                                    : []),
                                  {
                                    content: "Remove",
                                    destructive: true,
                                    onAction: () => {
                                      setOpenMenuId(null);
                                      postAction("delete", [p.id]);
                                    },
                                  },
                                ]}
                              />
                            </Popover>
                          </InlineStack>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <Box padding="400" paddingBlockStart="300">
            <div className="mm-pagination">
              <Text as="span" variant="bodySm" tone="subdued">
                {`Showing ${startIdx}–${endIdx} of ${catalog.total} products`}
              </Text>
              <InlineStack gap="200" blockAlign="center">
                <Select
                  label="Per page"
                  labelHidden
                  options={[
                    { label: "20 per page", value: "20" },
                    { label: "50 per page", value: "50" },
                    { label: "100 per page", value: "100" },
                  ]}
                  value={String(filters.pageSize)}
                  onChange={(v) => updateFilter("pageSize", v)}
                />
                <div className="mm-page-buttons">
                  <button
                    type="button"
                    className="mm-page-btn"
                    disabled={catalog.page <= 1}
                    onClick={() => updateFilter("page", String(catalog.page - 1))}
                  >
                    Previous
                  </button>
                  {pageNumbers.map((num) => (
                    <button
                      key={num}
                      type="button"
                      className={`mm-page-btn ${num === catalog.page ? "mm-page-btn--active" : ""}`}
                      onClick={() => updateFilter("page", String(num))}
                    >
                      {num}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="mm-page-btn"
                    disabled={catalog.page >= catalog.totalPages}
                    onClick={() => updateFilter("page", String(catalog.page + 1))}
                  >
                    Next
                  </button>
                </div>
              </InlineStack>
            </div>
          </Box>
        </Card>

        {/* Bottom 3-Step Workflow Strip */}
        <div className="mm-footer-steps">
          <div>
            <Text as="p" variant="bodySm" fontWeight="semibold">
              <span className="mm-step-num">01</span> Import
            </Text>
            <Text as="p" variant="bodyXs" tone="subdued">
              Bring product details and images into your catalog.
            </Text>
          </div>
          <div>
            <Text as="p" variant="bodySm" fontWeight="semibold">
              <span className="mm-step-num">02</span> Make it yours
            </Text>
            <Text as="p" variant="bodyXs" tone="subdued">
              Edit products individually, in bulk or via spreadsheet.
            </Text>
          </div>
          <div>
            <Text as="p" variant="bodySm" fontWeight="semibold">
              <span className="mm-step-num">03</span> Send to Shopify
            </Text>
            <Text as="p" variant="bodyXs" tone="subdued">
              Review the final details, then import to your store.
            </Text>
          </div>
        </div>
      </BlockStack>

      <Modal
        open={Boolean(previewProduct)}
        onClose={() => setPreviewProductId(null)}
        title={previewProduct?.title || "Product Preview"}
        primaryAction={{
          content: "Open Full Editor",
          onAction: () => {
            if (previewProduct) navigate(`/app/products/${previewProduct.id}`);
          },
        }}
      >
        {previewProduct ? (
          <Modal.Section>
            <BlockStack gap="300">
              <InlineStack gap="300">
                {previewProduct.images.slice(0, 4).map((img) => (
                  <Thumbnail key={img.id} source={img.sourceUrl} alt={img.altText} size="large" />
                ))}
              </InlineStack>
              <Text as="p" variant="bodySm">
                <strong>Import ID:</strong> {previewProduct.importId} · <strong>Vendor:</strong>{" "}
                {previewProduct.vendor || "-"} · <strong>Status:</strong> {previewProduct.status}
              </Text>
              <Text as="p" variant="bodySm">
                <strong>Variants:</strong> {previewProduct.variants.length} ·{" "}
                <strong>Base Price:</strong> $
                {(previewProduct.variants[0]?.price ?? 0).toFixed(2)}
              </Text>
              {previewProduct.lastError ? (
                <Banner tone="critical" title="Last Shopify Error">
                  <p>{previewProduct.lastError}</p>
                </Banner>
              ) : null}
              <div
                style={{
                  maxHeight: 220,
                  overflow: "auto",
                  border: "1px solid #e5e7eb",
                  padding: 12,
                  borderRadius: 8,
                }}
                dangerouslySetInnerHTML={{
                  __html: previewProduct.descriptionHtml || "<p>No description</p>",
                }}
              />
            </BlockStack>
          </Modal.Section>
        ) : null}
      </Modal>

      <Modal
        open={vendorModalOpen}
        onClose={() => setVendorModalOpen(false)}
        title="Change Vendor for Selected Products"
        primaryAction={{
          content: "Apply Vendor",
          onAction: () => {
            postAction("bulk_vendor", selectedIds, { vendor: vendorValue });
            setVendorModalOpen(false);
          },
        }}
      >
        <Modal.Section>
          <TextField
            label="New Vendor Name"
            value={vendorValue}
            onChange={setVendorValue}
            autoComplete="off"
          />
        </Modal.Section>
      </Modal>

      <Modal
        open={tagsModalOpen}
        onClose={() => setTagsModalOpen(false)}
        title="Add Tags to Selected Products"
        primaryAction={{
          content: "Add Tags",
          onAction: () => {
            postAction("bulk_tags", selectedIds, { tags: tagsValue });
            setTagsModalOpen(false);
          },
        }}
      >
        <Modal.Section>
          <TextField
            label="Comma-separated tags"
            value={tagsValue}
            onChange={setTagsValue}
            placeholder="summer, dropship, bestseller"
            autoComplete="off"
          />
        </Modal.Section>
      </Modal>

      <Modal
        open={Boolean(importModalTargetIds && importModalTargetIds.length > 0)}
        onClose={() => setImportModalTargetIds(null)}
        title={`Import ${importModalTargetIds?.length || 0} Product(s) to Shopify`}
        primaryAction={{
          content: "Import to Shopify Now",
          onAction: () => {
            if (!importModalTargetIds) return;
            const intent = importModalTargetIds.length === 1 ? "import_one" : "import_selected";
            postAction(intent, importModalTargetIds, {
              statusOverride: pushStatus,
              extraTags: pushTags,
              inventoryStock: pushStock,
              trackInventory: String(pushTrackInventory),
            });
            setImportModalTargetIds(null);
          },
        }}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <Select
              label="Shopify Product Status"
              options={[
                { label: "Active (Publish directly in Shopify)", value: "ACTIVE" },
                { label: "Draft (Save as Draft in Shopify)", value: "DRAFT" },
                { label: "Keep each product's current status", value: "KEEP" },
              ]}
              value={pushStatus}
              onChange={setPushStatus}
            />
            <TextField
              label="Add Tags (comma-separated, optional)"
              value={pushTags}
              onChange={setPushTags}
              placeholder="new-arrival, bestseller"
              autoComplete="off"
            />
            <Checkbox
              label="Track inventory in Shopify"
              checked={pushTrackInventory}
              onChange={setPushTrackInventory}
            />
            <TextField
              label="Set Inventory Stock per Variant"
              type="number"
              value={pushStock}
              disabled={!pushTrackInventory}
              onChange={setPushStock}
              helpText="e.g. 10 sets 10 stock on each variant (leave blank to keep existing variant stock)"
              autoComplete="off"
            />
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}
