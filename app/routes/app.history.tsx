import { useState } from "react";
import {
  Link,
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
  InlineStack,
  Modal,
  Page,
  Text,
} from "@shopify/polaris";
import prisma from "~/db.server";
import { neutralizeSpreadsheetCell } from "~/lib/sanitize";
import { requireShopContext } from "~/lib/tenant.server";
import {
  retryFailedExtractionJobs,
  runShopifyImportBatch,
} from "~/services/jobs/runner.server";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const batches = await prisma.importBatch.findMany({
    where: { shopId: shop.id },
    include: {
      jobs: {
        include: { productDraft: { select: { id: true, title: true, importId: true } } },
      },
      histories: true,
    },
    orderBy: { createdAt: "desc" },
    take: 30,
  });

  return { batches };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, admin } = await requireShopContext(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const batchId = String(formData.get("batchId") || "");

  try {
    const batch = await prisma.importBatch.findFirst({
      where: { id: batchId, shopId: shop.id },
      include: { jobs: true },
    });
    if (!batch) return { ok: false, error: "Import batch not found." };

    if (intent === "retry_failed") {
      if (batch.type === "URL_EXTRACTION") {
        const res = await retryFailedExtractionJobs(shop.id, batch.id);
        return {
          ok: true,
          message: `Retried failed URL extractions: ${res.successCount}/${res.totalCount} succeeded.`,
        };
      }
      const failedDraftIds = batch.jobs
        .filter((j) => j.status === "FAILED" && j.productDraftId)
        .map((j) => j.productDraftId!);
      if (failedDraftIds.length === 0) {
        return { ok: false, error: "No failed products in this batch to retry." };
      }
      const res = await runShopifyImportBatch({
        shopId: shop.id,
        productDraftIds: failedDraftIds,
        admin,
      });
      return {
        ok: true,
        message: `Retried ${failedDraftIds.length} failed product(s): ${res.batch.successCount} succeeded, ${res.batch.failedCount} failed.`,
      };
    }

    return { ok: false, error: "Unsupported history action." };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

export default function ImportHistoryPage() {
  const { batches } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  const isRetrying = navigation.state === "submitting";
  const [inspectBatchId, setInspectBatchId] = useState<string | null>(null);

  const inspectedBatch = batches.find((b) => b.id === inspectBatchId) ?? null;

  const downloadErrorReport = (batch: (typeof batches)[number]) => {
    const rows = [
      ["batch_id", "job_id", "target_url", "product_import_id", "status", "error_message"].join(","),
      ...batch.jobs.map((j) =>
        [
          batch.id,
          j.id,
          j.targetUrl || "",
          j.productDraft?.importId || "",
          j.status,
          j.errorMessage || "",
        ]
          .map((cell) => `"${neutralizeSpreadsheetCell(cell).replaceAll('"', '""')}"`)
          .join(","),
      ),
    ];
    const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `merchmorph-report-${batch.id.slice(-8)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Page
      title="Import history"
      subtitle="Track every URL extraction batch and Shopify push with per-item error diagnostics and safe retries."
    >
      <BlockStack gap="400">
        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Retry Error">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}
        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Retry Completed">
            <p>{actionData.message}</p>
          </Banner>
        ) : null}

        <Card padding="0">
          {batches.length === 0 ? (
            <Box padding="400">
              <Text as="p" variant="bodySm" tone="subdued">
                No import batches recorded yet.
              </Text>
            </Box>
          ) : (
            <div className="mm-table-wrap">
              <table className="mm-table">
                <thead>
                  <tr>
                    <th>Batch ID</th>
                    <th>Date</th>
                    <th>Type</th>
                    <th>Platform</th>
                    <th>Result</th>
                    <th>Images</th>
                    <th>Duration</th>
                    <th>Status</th>
                    <th style={{ textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {batches.map((b) => (
                    <tr key={b.id}>
                      <td style={{ fontFamily: "monospace", fontSize: 12, fontWeight: 600 }}>
                        {b.id.slice(-8)}
                      </td>
                      <td style={{ color: "var(--mm-muted)", fontSize: 12 }}>
                        {new Date(b.createdAt).toLocaleString()}
                      </td>
                      <td>{b.type.replaceAll("_", " ")}</td>
                      <td>{b.sourcePlatform}</td>
                      <td>
                        <span style={{ fontWeight: 600, color: "var(--mm-emerald)" }}>
                          {b.successCount}/{b.totalCount}
                        </span>
                        {b.failedCount > 0 ? (
                          <span style={{ color: "#b91c1c", fontSize: 12, marginLeft: 6 }}>
                            ({b.failedCount} failed)
                          </span>
                        ) : null}
                      </td>
                      <td>{b.totalImages}</td>
                      <td style={{ color: "var(--mm-muted)" }}>
                        {b.durationMs !== null ? `${(b.durationMs / 1000).toFixed(1)}s` : "-"}
                      </td>
                      <td>
                        <StatusBadge status={b.status} />
                      </td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <InlineStack gap="100" align="end" wrap={false}>
                          <Button size="slim" onClick={() => setInspectBatchId(b.id)}>
                            Details
                          </Button>
                          {b.failedCount > 0 ? (
                            <Button
                              size="slim"
                              variant="primary"
                              loading={isRetrying}
                              onClick={() => {
                                const fd = new FormData();
                                fd.set("intent", "retry_failed");
                                fd.set("batchId", b.id);
                                submit(fd, { method: "post" });
                              }}
                            >
                              Retry Failed
                            </Button>
                          ) : null}
                          <Button size="slim" onClick={() => downloadErrorReport(b)}>
                            Export CSV
                          </Button>
                        </InlineStack>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </BlockStack>

      <Modal
        open={Boolean(inspectedBatch)}
        onClose={() => setInspectBatchId(null)}
        title={`Batch Details (${inspectedBatch?.id.slice(-8) || ""})`}
      >
        {inspectedBatch ? (
          <Modal.Section>
            <div className="mm-table-wrap">
              <table className="mm-table">
                <thead>
                  <tr>
                    <th>Item / URL</th>
                    <th>Status</th>
                    <th>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {inspectedBatch.jobs.map((j) => (
                    <tr key={j.id}>
                      <td style={{ fontSize: 12.5 }}>
                        {j.productDraftId ? (
                          <Link
                            to={`/app/products/${j.productDraftId}`}
                            style={{ fontWeight: 600 }}
                          >
                            {j.productDraft?.title || j.targetUrl || j.id}
                          </Link>
                        ) : (
                          j.targetUrl || j.id
                        )}
                      </td>
                      <td>
                        <StatusBadge status={j.status} />
                      </td>
                      <td style={{ fontSize: 12.5, color: "var(--mm-muted)" }}>
                        {j.errorMessage || "Completed successfully"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Modal.Section>
        ) : null}
      </Modal>
    </Page>
  );
}
