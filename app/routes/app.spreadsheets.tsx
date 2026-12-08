import { useEffect, useState } from "react";
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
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
  InlineGrid,
  InlineStack,
  Layout,
  Page,
  Select,
  Text,
} from "@shopify/polaris";
import { downloadFromApp } from "~/lib/download";
import prisma from "~/db.server";
import { parseJsonSafe } from "~/lib/json";
import { requireShopContext } from "~/lib/tenant.server";
import { runShopifyImportBatch } from "~/services/jobs/runner.server";
import {
  applySpreadsheetUploadChanges,
  parseAndStageSpreadsheetUpload,
} from "~/services/spreadsheet/importer";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);

  const [exportsList, uploadsList, pendingUpload, productCount] = await Promise.all([
    prisma.spreadsheetExport.findMany({
      where: { shopId: shop.id },
      orderBy: { createdAt: "desc" },
      take: 8,
    }),
    prisma.spreadsheetUpload.findMany({
      where: { shopId: shop.id },
      orderBy: { createdAt: "desc" },
      take: 8,
    }),
    prisma.spreadsheetUpload.findFirst({
      where: { shopId: shop.id, status: "PARSED" },
      include: { changes: { orderBy: { createdAt: "asc" } } },
      orderBy: { createdAt: "desc" },
    }),
    prisma.productDraft.count({ where: { shopId: shop.id } }),
  ]);

  return { exportsList, uploadsList, pendingUpload, productCount };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, admin } = await requireShopContext(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  try {
    if (intent === "upload") {
      const uploaded = formData.get("spreadsheet");
      if (!(uploaded instanceof File) || uploaded.size === 0) {
        return { ok: false, error: "Select a valid .xlsx or .csv file to upload." };
      }
      const buffer = Buffer.from(await uploaded.arrayBuffer());
      const summary = await parseAndStageSpreadsheetUpload(shop.id, {
        filename: uploaded.name,
        buffer,
      });
      return {
        ok: summary.errors.length === 0,
        mode: "staged" as const,
        summary,
        message:
          summary.errors.length > 0
            ? `Validation found ${summary.errors.length} error(s). Fix them in your spreadsheet and re-upload.`
            : `Parsed ${summary.filename}: ${summary.addedProducts} added, ${summary.modifiedProducts} modified, ${summary.unchangedProducts} unchanged.`,
      };
    }

    if (intent === "apply_all" || intent === "apply_selected" || intent === "cancel_upload") {
      const uploadId = String(formData.get("uploadId") || "");
      const approvedChangeIds = JSON.parse(String(formData.get("approvedChangeIds") || "[]")) as string[];
      const mode =
        intent === "cancel_upload"
          ? "CANCEL"
          : intent === "apply_all"
            ? "APPLY_ALL"
            : "APPLY_SELECTED";

      const result = await applySpreadsheetUploadChanges(shop.id, uploadId, {
        mode,
        approvedChangeIds,
      });

      const alsoPush = formData.get("pushToShopify") === "true";
      if (alsoPush && result.touchedProductIds.length > 0 && mode !== "CANCEL") {
        const pushRes = await runShopifyImportBatch({
          shopId: shop.id,
          productDraftIds: result.touchedProductIds,
          admin,
        });
        return {
          ok: true,
          mode: "applied_and_pushed" as const,
          message: `Applied ${result.appliedCount} change(s) and imported ${pushRes.batch.successCount}/${pushRes.batch.totalCount} product(s) to Shopify.`,
        };
      }

      return {
        ok: true,
        mode: "applied" as const,
        touchedProductIds: result.touchedProductIds,
        message:
          mode === "CANCEL"
            ? "Upload cancelled. No existing product drafts were modified."
            : `Applied ${result.appliedCount} change(s) (${result.ignoredCount} ignored) to your import queue.`,
      };
    }

    if (intent === "import_changed_to_shopify") {
      const ids = JSON.parse(String(formData.get("productIds") || "[]")) as string[];
      const pushRes = await runShopifyImportBatch({
        shopId: shop.id,
        productDraftIds: ids,
        admin,
      });
      return {
        ok: true,
        message: `Shopify import finished: ${pushRes.batch.successCount} succeeded, ${pushRes.batch.failedCount} failed.`,
      };
    }

    return { ok: false, error: "Unsupported spreadsheet action." };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

export default function SpreadsheetManagerPage() {
  const { exportsList, uploadsList, pendingUpload, productCount } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  const isSubmitting = navigation.state === "submitting";

  const [exportFormat, setExportFormat] = useState("XLSX");
  const [exportScope, setExportScope] = useState("ALL");
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const activeChanges = pendingUpload?.changes ?? [];
  const [selectedChangeIds, setSelectedChangeIds] = useState<string[]>(
    activeChanges.map((c) => c.id),
  );

  useEffect(() => {
    setSelectedChangeIds((pendingUpload?.changes ?? []).map((c) => c.id));
  }, [pendingUpload?.id]);

  const stagedErrors = pendingUpload
    ? parseJsonSafe<string[]>(pendingUpload.errorsJson, [])
    : [];
  const stagedSummary = pendingUpload
    ? parseJsonSafe<{
        addedProducts: number;
        modifiedProducts: number;
        unchangedProducts: number;
        deletedEntities: number;
      }>(pendingUpload.summaryJson, {
        addedProducts: 0,
        modifiedProducts: 0,
        unchangedProducts: 0,
        deletedEntities: 0,
      })
    : null;

  const submitDecision = (
    intent: "apply_all" | "apply_selected" | "cancel_upload",
    pushToShopify = false,
  ) => {
    if (!pendingUpload) return;
    const fd = new FormData();
    fd.set("intent", intent);
    fd.set("uploadId", pendingUpload.id);
    fd.set("approvedChangeIds", JSON.stringify(selectedChangeIds));
    fd.set("pushToShopify", String(pushToShopify));
    submit(fd, { method: "post" });
  };

  return (
    <Page
      title="Spreadsheet manager"
      subtitle="Export workbooks, edit offline in Excel or Google Sheets, preview diffs, and launch to Shopify."
    >
      <BlockStack gap="400">
        <div className="mm-mint-banner">
          <div>
            <div className="mm-mint-eyebrow">Safe round-trip workflow</div>
            <div className="mm-mint-title">{`${productCount} products ready for export`}</div>
            <div className="mm-mint-sub">
              Every row keeps its permanent import ID so renamed titles or handles always match back cleanly.
            </div>
          </div>
          <Button
            variant="primary"
            loading={isDownloading}
            disabled={productCount === 0}
            onClick={async () => {
              setDownloadError(null);
              setIsDownloading(true);
              try {
                await downloadFromApp(
                  `/api/spreadsheets/export?format=${exportFormat}&scope=${exportScope}`,
                  `merchmorph-catalog.${exportFormat.toLowerCase()}`,
                );
              } catch (err) {
                setDownloadError((err as Error).message);
              } finally {
                setIsDownloading(false);
              }
            }}
          >
            {`Download ${exportFormat} export`}
          </Button>
        </div>

        {downloadError ? (
          <Banner tone="critical" title="Download failed" onDismiss={() => setDownloadError(null)}>
            <p>{downloadError}</p>
          </Banner>
        ) : null}

        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Spreadsheet Error">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}

        {actionData && "message" in actionData && actionData.message ? (
          <Banner
            tone={actionData.ok ? "success" : "warning"}
            title="Spreadsheet Operation"
          >
            <InlineStack align="space-between" blockAlign="center">
              <p>{actionData.message}</p>
              {actionData &&
              "touchedProductIds" in actionData &&
              Array.isArray(actionData.touchedProductIds) &&
              actionData.touchedProductIds.length > 0 ? (
                <Button
                  size="slim"
                  variant="primary"
                  onClick={() => {
                    const fd = new FormData();
                    fd.set("intent", "import_changed_to_shopify");
                    fd.set("productIds", JSON.stringify(actionData.touchedProductIds));
                    submit(fd, { method: "post" });
                  }}
                >
                  {`Import Changed Products to Shopify (${actionData.touchedProductIds.length})`}
                </Button>
              ) : null}
            </InlineStack>
          </Banner>
        ) : null}

        <InlineGrid columns={{ xs: 1, md: 2 }} gap="400">
          {/* Export Panel */}
          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                1. Export Catalog Spreadsheet
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Generates a workbook with permanent <code>import_id</code>,{" "}
                <code>variant_import_id</code>, and <code>image_import_id</code> keys across{" "}
                <strong>Products</strong>, <strong>Variants</strong>, <strong>Images</strong>,{" "}
                <strong>SEO</strong>, and <strong>Instructions</strong> sheets.
              </Text>
              <InlineGrid columns={2} gap="300">
                <Select
                  label="Export Scope"
                  options={[
                    { label: `All Products (${productCount})`, value: "ALL" },
                    { label: "Only Edited Products", value: "EDITED" },
                    { label: "Only Ready-to-Import", value: "READY" },
                  ]}
                  value={exportScope}
                  onChange={setExportScope}
                />
                <Select
                  label="Format"
                  options={[
                    { label: "Excel (.xlsx — 5 Worksheets)", value: "XLSX" },
                    { label: "CSV (.csv — Formula-safe)", value: "CSV" },
                    { label: "ZIP Bundle (XLSX + Images + Manifest)", value: "ZIP" },
                  ]}
                  value={exportFormat}
                  onChange={setExportFormat}
                />
              </InlineGrid>

              <div>
                <Button
                  variant="primary"
                  loading={isDownloading}
                  disabled={productCount === 0}
                  onClick={async () => {
                    setDownloadError(null);
                    setIsDownloading(true);
                    try {
                      await downloadFromApp(
                        `/api/spreadsheets/export?format=${exportFormat}&scope=${exportScope}`,
                        `merchmorph-catalog.${exportFormat.toLowerCase()}`,
                      );
                    } catch (err) {
                      setDownloadError((err as Error).message);
                    } finally {
                      setIsDownloading(false);
                    }
                  }}
                >
                  {`Download ${exportFormat} Export`}
                </Button>
              </div>
            </BlockStack>
          </Card>

          {/* Upload & Re-import Panel */}
          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                2. Upload Modified Spreadsheet
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Even if you rename product titles or handles in Excel, MerchMorph matches every row
                through its permanent <code>import_id</code> and previews changes before saving.
              </Text>
              <Form method="post" encType="multipart/form-data">
                <input type="hidden" name="intent" value="upload" />
                <BlockStack gap="300">
                  <input
                    type="file"
                    name="spreadsheet"
                    accept=".xlsx,.csv"
                    required
                    style={{
                      padding: 12,
                      border: "1px dashed var(--mm-border-strong)",
                      borderRadius: 8,
                      background: "var(--mm-surface-muted)",
                      width: "100%",
                      boxSizing: "border-box",
                    }}
                  />
                  <div>
                    <Button submit variant="primary" loading={isSubmitting}>
                      Upload &amp; Detect Changes
                    </Button>
                  </div>
                </BlockStack>
              </Form>
            </BlockStack>
          </Card>
        </InlineGrid>

        {/* Change Detection Comparison Table */}
        {pendingUpload ? (
          <Card>
            <BlockStack gap="400">
              <InlineStack align="space-between" blockAlign="center" wrap>
                <BlockStack gap="050">
                  <Text as="h2" variant="headingMd">
                    Change Detection Preview: {pendingUpload.filename}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued">
                    {stagedSummary
                      ? `Added: ${stagedSummary.addedProducts} · Modified: ${stagedSummary.modifiedProducts} · Unchanged: ${stagedSummary.unchangedProducts} · Deleted entities: ${stagedSummary.deletedEntities}`
                      : ""}
                  </Text>
                </BlockStack>
                <InlineStack gap="200">
                  <Button onClick={() => submitDecision("cancel_upload")} tone="critical">
                    Cancel Upload
                  </Button>
                  <Button
                    disabled={selectedChangeIds.length === 0}
                    onClick={() => submitDecision("apply_selected", false)}
                  >
                    {`Apply Selected (${selectedChangeIds.length})`}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={activeChanges.length === 0}
                    onClick={() => submitDecision("apply_all", false)}
                  >
                    Apply All Changes
                  </Button>
                  <Button
                    variant="primary"
                    disabled={activeChanges.length === 0}
                    onClick={() => submitDecision("apply_all", true)}
                  >
                    Apply & Import to Shopify
                  </Button>
                </InlineStack>
              </InlineStack>

              {stagedErrors.length > 0 ? (
                <Banner tone="critical" title="Validation Errors">
                  <ul>
                    {stagedErrors.map((err, i) => (
                      <li key={i}>{err}</li>
                    ))}
                  </ul>
                </Banner>
              ) : null}

              {activeChanges.length === 0 ? (
                <Text as="p" variant="bodySm" tone="subdued">
                  No differences detected between the uploaded spreadsheet and your existing drafts.
                </Text>
              ) : (
                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th style={{ width: 38 }}>Apply</th>
                        <th>Import ID</th>
                        <th>Entity / Field</th>
                        <th>Original Value</th>
                        <th>New Value</th>
                        <th>Status</th>
                        <th>Identifier</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeChanges.map((ch) => (
                        <tr key={ch.id}>
                          <td>
                            <Checkbox
                              label=""
                              labelHidden
                              checked={selectedChangeIds.includes(ch.id)}
                              onChange={(checked) =>
                                setSelectedChangeIds((prev) =>
                                  checked
                                    ? Array.from(new Set([...prev, ch.id]))
                                    : prev.filter((id) => id !== ch.id),
                                )
                              }
                            />
                          </td>
                          <td style={{ fontFamily: "monospace", fontSize: 12 }}>{ch.importId}</td>
                          <td>{`${ch.entityType} · ${ch.field}`}</td>
                          <td>
                            <span className="mm-diff-old">
                              {(ch.originalValue || "(empty)").slice(0, 120)}
                            </span>
                          </td>
                          <td>
                            <span className="mm-diff-new">
                              {(ch.newValue || "(deleted)").slice(0, 120)}
                            </span>
                          </td>
                          <td>
                            <StatusBadge status={ch.changeType} />
                          </td>
                          <td style={{ fontFamily: "monospace", fontSize: 12 }}>
                            {ch.variantImportId || ch.imageImportId || "-"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </BlockStack>
          </Card>
        ) : null}

        <Layout>
          <Layout.Section variant="oneHalf">
            <Card padding="0">
              <Box padding="400" paddingBlockEnd="200">
                <Text as="h2" variant="headingMd">
                  Recent Exports
                </Text>
              </Box>
              {exportsList.length === 0 ? (
                <Box padding="400" paddingBlockStart="0">
                  <Text as="p" variant="bodySm" tone="subdued">
                    No exports generated yet.
                  </Text>
                </Box>
              ) : (
                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th>File</th>
                        <th>Format</th>
                        <th>Scope</th>
                        <th>Products</th>
                        <th>Date</th>
                      </tr>
                    </thead>
                    <tbody>
                      {exportsList.map((e) => (
                        <tr key={e.id}>
                          <td style={{ fontWeight: 500 }}>{e.fileName}</td>
                          <td>{e.format}</td>
                          <td>{e.filterScope}</td>
                          <td>{e.rowCount}</td>
                          <td style={{ color: "var(--mm-muted)", fontSize: 12 }}>
                            {new Date(e.createdAt).toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </Layout.Section>

          <Layout.Section variant="oneHalf">
            <Card padding="0">
              <Box padding="400" paddingBlockEnd="200">
                <Text as="h2" variant="headingMd">
                  Recent Uploads
                </Text>
              </Box>
              {uploadsList.length === 0 ? (
                <Box padding="400" paddingBlockStart="0">
                  <Text as="p" variant="bodySm" tone="subdued">
                    No spreadsheet uploads yet.
                  </Text>
                </Box>
              ) : (
                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th>Filename</th>
                        <th>Format</th>
                        <th>Status</th>
                        <th>Uploaded</th>
                      </tr>
                    </thead>
                    <tbody>
                      {uploadsList.map((u) => (
                        <tr key={u.id}>
                          <td style={{ fontWeight: 500 }}>{u.filename}</td>
                          <td>{u.format}</td>
                          <td>
                            <StatusBadge status={u.status} />
                          </td>
                          <td style={{ color: "var(--mm-muted)", fontSize: 12 }}>
                            {new Date(u.createdAt).toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </Layout.Section>
        </Layout>
      </BlockStack>
    </Page>
  );
}
