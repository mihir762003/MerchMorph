import { Link, useLoaderData, type LoaderFunctionArgs } from "react-router";
import {
  BlockStack,
  Box,
  Button,
  Card,
  InlineGrid,
  InlineStack,
  Layout,
  Page,
  Text,
} from "@shopify/polaris";
import prisma from "~/db.server";
import { requireShopContext } from "~/lib/tenant.server";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const shopId = shop.id;

  const [
    totalProducts,
    waitingForImport,
    successfulImports,
    failedImports,
    totalImages,
    editedProducts,
    recentProducts,
    recentUploads,
    recentHistory,
  ] = await Promise.all([
    prisma.productDraft.count({ where: { shopId } }),
    prisma.productDraft.count({
      where: {
        shopId,
        importStatus: { in: ["NOT_IMPORTED", "QUEUED"] },
      },
    }),
    prisma.importHistory.count({ where: { shopId, status: "SUCCEEDED" } }),
    prisma.importHistory.count({ where: { shopId, status: "FAILED" } }),
    prisma.productImage.count({ where: { shopId } }),
    prisma.productDraft.count({ where: { shopId, editingStatus: "EDITED" } }),
    prisma.productDraft.findMany({
      where: { shopId },
      include: { variants: true, images: true },
      orderBy: { updatedAt: "desc" },
      take: 5,
    }),
    prisma.spreadsheetUpload.findMany({
      where: { shopId },
      orderBy: { createdAt: "desc" },
      take: 4,
    }),
    prisma.importHistory.findMany({
      where: { shopId },
      orderBy: { createdAt: "desc" },
      take: 4,
    }),
  ]);

  return {
    metrics: {
      totalProducts,
      waitingForImport,
      successfulImports,
      failedImports,
      totalImages,
      editedProducts,
    },
    recentProducts,
    recentUploads,
    recentHistory,
  };
};

export default function OverviewDashboard() {
  const { metrics, recentProducts, recentUploads, recentHistory } =
    useLoaderData<typeof loader>();

  return (
    <Page
      title="Overview"
      subtitle="Your catalog, ready for its next move."
      primaryAction={{ content: "+ Import products", url: "/app/import" }}
      secondaryActions={[{ content: "Upload spreadsheet", url: "/app/spreadsheets" }]}
    >
      <BlockStack gap="400">
        {/* Hero Next-Step Mint Banner */}
        <div className="mm-mint-banner">
          <div>
            <div className="mm-mint-eyebrow">Your next step</div>
            <div className="mm-mint-title">
              {metrics.waitingForImport > 0
                ? `${metrics.waitingForImport} products are ready for Shopify`
                : "Your catalog is synced and ready"}
            </div>
            <div className="mm-mint-sub">
              Review your imported products, make them yours, then publish with confidence.
            </div>
          </div>
          <Link to="/app/products" style={{ textDecoration: "none" }}>
            <Button variant="primary">Review product queue →</Button>
          </Link>
        </div>

        {/* 6-Card KPI Row */}
        <div className="mm-kpi-grid">
          <div className="mm-kpi-card">
            <div className="mm-kpi-label">Catalog drafts</div>
            <div className="mm-kpi-value">{metrics.totalProducts}</div>
            <div className="mm-kpi-sub">Permanent IDs</div>
          </div>
          <div className="mm-kpi-card">
            <div className="mm-kpi-label">Ready to push</div>
            <div className="mm-kpi-value">{metrics.waitingForImport}</div>
            <div className="mm-kpi-sub">Pending Shopify</div>
          </div>
          <div className="mm-kpi-card">
            <div className="mm-kpi-label">Successful imports</div>
            <div className="mm-kpi-value">{metrics.successfulImports}</div>
            <div className="mm-kpi-sub">Live in Shopify</div>
          </div>
          <div className="mm-kpi-card">
            <div className="mm-kpi-label">Failed imports</div>
            <div className="mm-kpi-value">{metrics.failedImports}</div>
            <div className="mm-kpi-sub">
              {metrics.failedImports === 0 ? "Zero errors" : "Retry in history"}
            </div>
          </div>
          <div className="mm-kpi-card">
            <div className="mm-kpi-label">Total images</div>
            <div className="mm-kpi-value">{metrics.totalImages}</div>
            <div className="mm-kpi-sub">Mapped assets</div>
          </div>
          <div className="mm-kpi-card">
            <div className="mm-kpi-label">Products edited</div>
            <div className="mm-kpi-value">{metrics.editedProducts}</div>
            <div className="mm-kpi-sub">Via editor / XLSX</div>
          </div>
        </div>

        {/* 3 Numbered Workflow Cards */}
        <InlineGrid columns={{ xs: 1, md: 3 }} gap="400">
          <Card>
            <BlockStack gap="200">
              <Text as="h2" variant="headingSm">
                <span className="mm-step-num">01</span> Import from URLs
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Bring in products from Shopify, WooCommerce or structured product pages.
              </Text>
              <Box paddingBlockStart="100">
                <Link to="/app/import" style={{ fontWeight: 600, fontSize: 13 }}>
                  Open Smart Importer →
                </Link>
              </Box>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="200">
              <Text as="h2" variant="headingSm">
                <span className="mm-step-num">02</span> Edit via spreadsheet
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Export XLSX or CSV, edit offline, and re-import with a clear diff review.
              </Text>
              <Box paddingBlockStart="100">
                <Link to="/app/spreadsheets" style={{ fontWeight: 600, fontSize: 13 }}>
                  Open Spreadsheet Manager →
                </Link>
              </Box>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="200">
              <Text as="h2" variant="headingSm">
                <span className="mm-step-num">03</span> Optimize your catalog
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Use bulk find &amp; replace, profit rules or AI-powered product copy.
              </Text>
              <Box paddingBlockStart="100">
                <InlineStack gap="200" blockAlign="center">
                  <Link to="/app/bulk-editor" style={{ fontWeight: 600, fontSize: 13 }}>
                    Bulk Editor
                  </Link>
                  <Text as="span" variant="bodySm" tone="subdued">
                    /
                  </Text>
                  <Link to="/app/ai-studio" style={{ fontWeight: 600, fontSize: 13 }}>
                    AI Studio →
                  </Link>
                </InlineStack>
              </Box>
            </BlockStack>
          </Card>
        </InlineGrid>

        {/* Bottom 2-Column Layout */}
        <Layout>
          <Layout.Section>
            <Card padding="0">
              <Box padding="400" paddingBlockEnd="300">
                <InlineStack align="space-between" blockAlign="center">
                  <Text as="h2" variant="headingMd">
                    Recent products
                  </Text>
                  <Link to="/app/products" style={{ fontSize: 13, fontWeight: 600 }}>
                    View all products →
                  </Link>
                </InlineStack>
              </Box>

              {recentProducts.length === 0 ? (
                <Box padding="400" paddingBlockStart="0">
                  <Text as="p" variant="bodySm" tone="subdued">
                    No products imported yet. Click "+ Import products" to get started.
                  </Text>
                </Box>
              ) : (
                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th>Product</th>
                        <th>Source</th>
                        <th>Price</th>
                        <th>Variants</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recentProducts.map((p) => (
                        <tr key={p.id}>
                          <td>
                            <Link to={`/app/products/${p.id}`} className="mm-product-title-link">
                              {p.title}
                            </Link>
                          </td>
                          <td style={{ color: "var(--mm-muted)" }}>
                            {p.sourceDomain || p.sourcePlatform || "Manual"}
                          </td>
                          <td>${(p.variants[0]?.price ?? 0).toFixed(2)}</td>
                          <td>{p.variants.length}</td>
                          <td>
                            <StatusBadge status={p.workflowStatus} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <Box
                padding="300"
                paddingInlineStart="400"
                paddingInlineEnd="400"
                borderBlockStartWidth="025"
                borderColor="border"
              >
                <InlineStack align="space-between" blockAlign="center">
                  <Text as="span" variant="bodyXs" tone="subdued">
                    14-day catalog activity
                  </Text>
                  <Link to="/app/products" style={{ fontSize: 12, fontWeight: 600 }}>
                    {metrics.totalProducts} products in your queue
                  </Link>
                </InlineStack>
              </Box>
            </Card>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            <BlockStack gap="400">
              <Card>
                <BlockStack gap="300">
                  <InlineStack align="space-between" blockAlign="center">
                    <Text as="h2" variant="headingMd">
                      Shopify activity
                    </Text>
                    <Link to="/app/history" style={{ fontSize: 12.5, fontWeight: 600 }}>
                      History ↗
                    </Link>
                  </InlineStack>

                  {recentHistory.length === 0 ? (
                    <Text as="p" variant="bodySm" tone="subdued">
                      No Shopify push attempts recorded yet.
                    </Text>
                  ) : (
                    <BlockStack gap="200">
                      {recentHistory.map((h) => (
                        <div key={h.id} style={{ paddingBottom: 6 }}>
                          <Text as="p" variant="bodySm" fontWeight="semibold">
                            {h.productTitle}
                          </Text>
                          <Text as="p" variant="bodyXs" tone="subdued">
                            {h.variantsCreated} variants · {h.imagesUploaded} images ·{" "}
                            {(h.durationMs / 1000).toFixed(1)}s ·{" "}
                            <span
                              style={{
                                color:
                                  h.status === "SUCCEEDED" ? "var(--mm-emerald)" : "#b91c1c",
                                fontWeight: 600,
                              }}
                            >
                              {h.status === "SUCCEEDED" ? "Succeeded" : "Failed"}
                            </span>
                          </Text>
                        </div>
                      ))}
                    </BlockStack>
                  )}
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="200">
                  <Text as="h2" variant="headingMd">
                    Spreadsheet uploads
                  </Text>
                  {recentUploads.length === 0 ? (
                    <BlockStack gap="150">
                      <Text as="p" variant="bodySm" tone="subdued">
                        No spreadsheet uploads yet.
                      </Text>
                      <Link to="/app/spreadsheets" style={{ fontSize: 13, fontWeight: 600 }}>
                        Upload XLSX or CSV →
                      </Link>
                    </BlockStack>
                  ) : (
                    <BlockStack gap="150">
                      {recentUploads.map((up) => (
                        <InlineStack key={up.id} align="space-between" blockAlign="center">
                          <Text as="span" variant="bodySm">
                            {up.filename}
                          </Text>
                          <StatusBadge status={up.status} />
                        </InlineStack>
                      ))}
                    </BlockStack>
                  )}
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>
        </Layout>
      </BlockStack>
    </Page>
  );
}
