import { useEffect, useMemo, useState } from "react";
import {
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
  useSearchParams,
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
  TextField,
} from "@shopify/polaris";
import prisma from "~/db.server";
import { parseJsonSafe } from "~/lib/json";
import { requireShopContext } from "~/lib/tenant.server";
import { assertFeatureAllowed } from "~/services/billing/entitlements.server";
import {
  calculateRecommendedPrice,
  type PricingMethod,
} from "~/services/pricing/calculator";
import {
  applyBulkOperation,
  previewBulkOperation,
  restoreBulkUndoSnapshot,
  type BulkOperation,
  type BulkPreviewRow,
  type BulkUndoSnapshot,
} from "~/services/products/catalog.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const url = new URL(request.url);
  const preselectedIds = (url.searchParams.get("ids") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const [products, totalCatalogCount, pricingRules, entitlements] = await Promise.all([
    prisma.productDraft.findMany({
      where: { shopId: shop.id },
      include: { variants: { orderBy: { position: "asc" } }, images: true },
      orderBy: { updatedAt: "desc" },
      take: 100,
    }),
    prisma.productDraft.count({ where: { shopId: shop.id } }),
    prisma.pricingRule.findMany({ where: { shopId: shop.id }, orderBy: { createdAt: "desc" } }),
    import("~/services/billing/entitlements.server").then((m) => m.getShopEntitlements(shop.id)),
  ]);

  return {
    products,
    totalCatalogCount,
    pricingRules,
    preselectedIds,
    allowBulkEditor: entitlements.limits.features.bulkEditor,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  try {
    if (intent === "preview" || intent === "apply") {
      await assertFeatureAllowed(shop.id, "bulkEditor");
      const ids = JSON.parse(String(formData.get("ids") || "[]")) as string[];
      const operation = JSON.parse(String(formData.get("operation") || "{}")) as BulkOperation;

      if (intent === "preview") {
        const previews = await previewBulkOperation(shop.id, ids, operation);
        return { ok: true, mode: "preview" as const, previews };
      }

      const res = await applyBulkOperation(shop.id, ids, operation);
      return {
        ok: true,
        mode: "applied" as const,
        message: `Updated ${res.updatedCount} product(s).`,
        undoSnapshot: res.undoSnapshot,
      };
    }

    if (intent === "undo") {
      const snapshot = JSON.parse(String(formData.get("snapshot") || "{}")) as BulkUndoSnapshot;
      await restoreBulkUndoSnapshot(shop.id, snapshot);
      return { ok: true, mode: "undone" as const, message: "Reverted last bulk operation." };
    }

    if (intent === "save_pricing_rule") {
      await assertFeatureAllowed(shop.id, "advancedPricingRules");
      const rule = JSON.parse(String(formData.get("rule") || "{}")) as {
        name: string;
        targetGroup: string;
        markupType: string;
        markupValue: number;
        shippingCost: number;
        additionalCost: number;
        roundTo: number | null;
        compareAtMultiplier: number | null;
      };
      await prisma.pricingRule.create({
        data: {
          shopId: shop.id,
          name: rule.name || "Custom Margin Rule",
          targetGroup: rule.targetGroup || "ALL",
          markupType: rule.markupType,
          markupValue: Number(rule.markupValue) || 40,
          shippingCost: Number(rule.shippingCost) || 0,
          additionalCost: Number(rule.additionalCost) || 0,
          roundTo: rule.roundTo,
          compareAtMultiplier: rule.compareAtMultiplier,
        },
      });
      return {
        ok: true,
        mode: "rule_saved" as const,
        message: `Saved pricing rule "${rule.name}".`,
      };
    }

    if (intent === "apply_pricing_rule") {
      await assertFeatureAllowed(shop.id, "bulkEditor");
      const ids = JSON.parse(String(formData.get("ids") || "[]")) as string[];
      const pricing = JSON.parse(String(formData.get("pricing") || "{}")) as {
        supplierFallbackCost: number;
        shippingCost: number;
        additionalCost: number;
        method: PricingMethod;
        value: number;
        roundTo: number | null;
        compareAtMultiplier: number | null;
      };

      const drafts = await prisma.productDraft.findMany({
        where: { shopId: shop.id, id: { in: ids } },
        include: { variants: true },
      });

      let updated = 0;
      await prisma.$transaction(async (tx) => {
        for (const d of drafts) {
          for (const v of d.variants) {
            const baseCost =
              v.cost !== null && v.cost > 0 ? v.cost : pricing.supplierFallbackCost || v.price;
            const calc = calculateRecommendedPrice({
              supplierCost: baseCost,
              shippingCost: pricing.shippingCost,
              additionalCost: pricing.additionalCost,
              method: pricing.method,
              value: pricing.value,
              roundTo: pricing.roundTo,
              compareAtMultiplier: pricing.compareAtMultiplier,
            });
            await tx.productVariantDraft.update({
              where: { id: v.id },
              data: {
                cost: baseCost,
                shippingCost: pricing.shippingCost,
                additionalCost: pricing.additionalCost,
                price: calc.sellingPrice,
                compareAtPrice: calc.compareAtPrice,
              },
            });
          }
          await tx.productDraft.update({
            where: { id: d.id },
            data: { editingStatus: "EDITED", editedAt: new Date() },
          });
          updated += 1;
        }
      });

      return {
        ok: true,
        mode: "pricing_applied" as const,
        message: `Applied pricing rule to ${updated} product(s).`,
      };
    }

    return { ok: false, error: "Unsupported bulk action." };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

export default function BulkEditorPage() {
  const { products, totalCatalogCount, pricingRules, preselectedIds, allowBulkEditor } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const [searchParams] = useSearchParams();
  const navigation = useNavigation();
  const submit = useSubmit();
  const isSubmitting = navigation.state === "submitting";

  const [tab, setTab] = useState(searchParams.get("tab") === "pricing" ? 1 : 0);
  const [showAllRows, setShowAllRows] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>(
    preselectedIds.length > 0 ? preselectedIds : products.slice(0, 10).map((p) => p.id),
  );

  const [opType, setOpType] = useState<BulkOperation["type"]>("FIND_AND_REPLACE");
  const [findStr, setFindStr] = useState("");
  const [replaceStr, setReplaceStr] = useState("");
  const [vendorVal, setVendorVal] = useState("");
  const [typeVal, setTypeVal] = useState("");
  const [tagsVal, setTagsVal] = useState("");
  const [statusVal, setStatusVal] = useState<"DRAFT" | "ACTIVE" | "ARCHIVED">("ACTIVE");
  const [percentVal, setPercentVal] = useState("15");
  const [amountVal, setAmountVal] = useState("5");
  const [seoTitleTpl, setSeoTitleTpl] = useState("{{title}} | Official Store");
  const [altTextTpl, setAltTextTpl] = useState("{{title}} - View {{index}}");
  const [undoStack, setUndoStack] = useState<BulkUndoSnapshot[]>([]);

  useEffect(() => {
    if (preselectedIds.length > 0) {
      setSelectedIds(preselectedIds);
    }
  }, [preselectedIds.join(",")]);

  useEffect(() => {
    if (actionData && "undoSnapshot" in actionData && actionData.undoSnapshot) {
      setUndoStack((prev) => [actionData.undoSnapshot as BulkUndoSnapshot, ...prev.slice(0, 4)]);
    }
  }, [actionData]);

  const [calcSupplier, setCalcSupplier] = useState("10");
  const [calcShipping, setCalcShipping] = useState("3");
  const [calcAdditional, setCalcAdditional] = useState("2");
  const [calcMethod, setCalcMethod] = useState<PricingMethod>("MARGIN_PERCENT");
  const [calcValue, setCalcValue] = useState("40");
  const [calcRoundTo, setCalcRoundTo] = useState("0.99");
  const [calcCompareMult, setCalcCompareMult] = useState("1.25");
  const [ruleName, setRuleName] = useState("Standard 40% Margin");

  const calcPreview = useMemo(
    () =>
      calculateRecommendedPrice({
        supplierCost: Number(calcSupplier) || 0,
        shippingCost: Number(calcShipping) || 0,
        additionalCost: Number(calcAdditional) || 0,
        method: calcMethod,
        value: Number(calcValue) || 0,
        roundTo: calcRoundTo === "none" ? null : Number(calcRoundTo),
        compareAtMultiplier: calcCompareMult ? Number(calcCompareMult) : null,
      }),
    [
      calcSupplier,
      calcShipping,
      calcAdditional,
      calcMethod,
      calcValue,
      calcRoundTo,
      calcCompareMult,
    ],
  );

  const buildOperation = (): BulkOperation => {
    switch (opType) {
      case "FIND_AND_REPLACE":
        return {
          type: "FIND_AND_REPLACE",
          find: findStr,
          replace: replaceStr,
          fields: [
            "title",
            "descriptionHtml",
            "vendor",
            "productType",
            "seoTitle",
            "seoDescription",
            "altText",
          ],
        };
      case "CHANGE_VENDOR":
        return { type: "CHANGE_VENDOR", vendor: vendorVal };
      case "CHANGE_PRODUCT_TYPE":
        return { type: "CHANGE_PRODUCT_TYPE", productType: typeVal };
      case "CHANGE_STATUS":
        return { type: "CHANGE_STATUS", status: statusVal };
      case "ADD_TAGS":
        return {
          type: "ADD_TAGS",
          tags: tagsVal
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        };
      case "REMOVE_TAGS":
        return {
          type: "REMOVE_TAGS",
          tags: tagsVal
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        };
      case "REPLACE_TAGS":
        return {
          type: "REPLACE_TAGS",
          tags: tagsVal
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        };
      case "PRICE_PERCENT_INCREASE":
        return {
          type: "PRICE_PERCENT_INCREASE",
          percent: Number(percentVal) || 0,
          roundTo: 0.99,
        };
      case "PRICE_PERCENT_DECREASE":
        return {
          type: "PRICE_PERCENT_DECREASE",
          percent: Number(percentVal) || 0,
          roundTo: 0.99,
        };
      case "PRICE_FIXED_INCREASE":
        return { type: "PRICE_FIXED_INCREASE", amount: Number(amountVal) || 0 };
      case "SET_COMPARE_AT_MULTIPLIER":
        return {
          type: "SET_COMPARE_AT_MULTIPLIER",
          multiplier: Number(calcCompareMult) || 1.25,
          roundTo: 0.99,
        };
      case "UPDATE_SEO":
        return { type: "UPDATE_SEO", seoTitleTemplate: seoTitleTpl };
      case "UPDATE_IMAGE_ALT_TEXT":
        return { type: "UPDATE_IMAGE_ALT_TEXT", altTextTemplate: altTextTpl };
      default:
        return { type: "CHANGE_VENDOR", vendor: vendorVal };
    }
  };

  const runBulk = (intent: "preview" | "apply") => {
    const fd = new FormData();
    fd.set("intent", intent);
    fd.set("ids", JSON.stringify(selectedIds));
    fd.set("operation", JSON.stringify(buildOperation()));
    submit(fd, { method: "post" });
  };

  const latestUndoSnapshot =
    (actionData && "undoSnapshot" in actionData ? actionData.undoSnapshot : undefined) ||
    undoStack[0];

  const handleUndo = () => {
    if (!latestUndoSnapshot) return;
    const fd = new FormData();
    fd.set("intent", "undo");
    fd.set("snapshot", JSON.stringify(latestUndoSnapshot));
    submit(fd, { method: "post" });
    setUndoStack((prev) => prev.slice(1));
  };

  const previews: BulkPreviewRow[] =
    actionData && "previews" in actionData && Array.isArray(actionData.previews)
      ? actionData.previews
      : [];

  const visibleProducts = showAllRows ? products : products.slice(0, 6);
  const allSelected = products.length > 0 && products.every((p) => selectedIds.includes(p.id));

  return (
    <Page
      title="Bulk editor"
      subtitle="Make changes at scale, with a preview before every update."
      secondaryActions={[{ content: "Back to products", url: "/app/products" }]}
    >
      <BlockStack gap="400">
        {!allowBulkEditor ? (
          <Banner tone="warning" title="Bulk Editor requires Pro or Business plan">
            <p>Upgrade your plan in Pricing &amp; Usage to apply bulk operations across products.</p>
          </Banner>
        ) : null}

        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Error">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}

        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Bulk Operation Result">
            <InlineStack align="space-between" blockAlign="center">
              <p>{actionData.message}</p>
              {latestUndoSnapshot && (!("mode" in actionData) || actionData.mode !== "undone") ? (
                <Button size="slim" onClick={handleUndo} loading={isSubmitting}>
                  Undo last change
                </Button>
              ) : null}
            </InlineStack>
          </Banner>
        ) : null}

        {/* Pill Switcher */}
        <div className="mm-pill-switch">
          <button
            type="button"
            className={`mm-pill-switch-btn ${tab === 0 ? "mm-pill-switch-btn--active" : ""}`}
            onClick={() => setTab(0)}
          >
            Product editor &amp; find / replace
          </button>
          <button
            type="button"
            className={`mm-pill-switch-btn ${tab === 1 ? "mm-pill-switch-btn--active" : ""}`}
            onClick={() => setTab(1)}
          >
            Profit calculator &amp; pricing rules
          </button>
        </div>

        {/* Step 1: Select target products */}
        <Card padding="0">
          <Box padding="400" paddingBlockEnd="300">
            <InlineStack align="space-between" blockAlign="center" wrap>
              <div>
                <Text as="h2" variant="headingMd">
                  1. Select target products
                </Text>
                <Text as="p" variant="bodySm">
                  <span style={{ color: "var(--mm-emerald)", fontWeight: 500 }}>
                    {selectedIds.length} of {products.length} products selected
                  </span>
                </Text>
              </div>
              <InlineStack gap="200">
                <Button size="slim" onClick={() => setSelectedIds(products.map((p) => p.id))}>
                  Select all
                </Button>
                <Button size="slim" onClick={() => setSelectedIds([])}>
                  Clear selection
                </Button>
              </InlineStack>
            </InlineStack>
          </Box>

          <div className="mm-table-wrap">
            <table className="mm-table">
              <thead>
                <tr>
                  <th style={{ width: 38 }}>
                    <Checkbox
                      label=""
                      labelHidden
                      checked={allSelected}
                      onChange={(c) => setSelectedIds(c ? products.map((p) => p.id) : [])}
                    />
                  </th>
                  <th>Product / Import ID</th>
                  <th>Vendor</th>
                  <th>Price</th>
                  <th>Tags</th>
                </tr>
              </thead>
              <tbody>
                {visibleProducts.map((p) => {
                  const isSel = selectedIds.includes(p.id);
                  const tags = parseJsonSafe<string[]>(p.tagsJson, []);
                  return (
                    <tr key={p.id} className={isSel ? "mm-row-selected" : ""}>
                      <td>
                        <Checkbox
                          label=""
                          labelHidden
                          checked={isSel}
                          onChange={(c) =>
                            setSelectedIds((prev) =>
                              c
                                ? Array.from(new Set([...prev, p.id]))
                                : prev.filter((x) => x !== p.id),
                            )
                          }
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{p.title}</div>
                        <div className="mm-product-sub">{p.importId}</div>
                      </td>
                      <td style={{ color: "var(--mm-muted)" }}>{p.vendor || "-"}</td>
                      <td style={{ fontWeight: 600 }}>
                        ${(p.variants[0]?.price ?? 0).toFixed(2)}
                      </td>
                      <td style={{ color: "var(--mm-muted)", maxWidth: 260 }}>
                        {tags.slice(0, 4).join(", ") || "-"}
                        {tags.length > 4 ? ` +${tags.length - 4}` : ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <Box
            padding="300"
            paddingInlineStart="400"
            paddingInlineEnd="400"
            borderBlockStartWidth="025"
            borderColor="border"
          >
            <InlineStack align="space-between" blockAlign="center">
              <Text as="span" variant="bodyXs" tone="subdued">
                {`${visibleProducts.length} products shown · ${Math.max(0, totalCatalogCount - visibleProducts.length)} more in your catalog`}
              </Text>
              <InlineStack gap="300">
                {products.length > 6 ? (
                  <Button variant="plain" size="slim" onClick={() => setShowAllRows((v) => !v)}>
                    {showAllRows ? "Show fewer" : `View all ${products.length} loaded`}
                  </Button>
                ) : null}
                <Link to="/app/products" style={{ fontSize: 12.5, fontWeight: 600 }}>
                  {`View all ${totalCatalogCount} products →`}
                </Link>
              </InlineStack>
            </InlineStack>
          </Box>
        </Card>

        {tab === 0 ? (
          <>
            <Layout>
              <Layout.Section>
                <Card>
                  <BlockStack gap="300">
                    <Text as="h2" variant="headingMd">
                      2. Configure your changes
                    </Text>

                    <Select
                      label="Bulk operation"
                      options={[
                        {
                          label: "Find & replace",
                          value: "FIND_AND_REPLACE",
                        },
                        { label: "Change vendor", value: "CHANGE_VENDOR" },
                        { label: "Change product type", value: "CHANGE_PRODUCT_TYPE" },
                        { label: "Change product status", value: "CHANGE_STATUS" },
                        { label: "Add tags", value: "ADD_TAGS" },
                        { label: "Remove tags", value: "REMOVE_TAGS" },
                        { label: "Replace all tags", value: "REPLACE_TAGS" },
                        { label: "Increase prices by %", value: "PRICE_PERCENT_INCREASE" },
                        { label: "Decrease prices by %", value: "PRICE_PERCENT_DECREASE" },
                        { label: "Increase prices by fixed amount ($)", value: "PRICE_FIXED_INCREASE" },
                        { label: "Set compare-at price multiplier", value: "SET_COMPARE_AT_MULTIPLIER" },
                        { label: "Update SEO title template", value: "UPDATE_SEO" },
                        { label: "Update image alt text template", value: "UPDATE_IMAGE_ALT_TEXT" },
                      ]}
                      value={opType}
                      onChange={(v) => setOpType(v as BulkOperation["type"])}
                      helpText="Applies to titles, descriptions, vendors, SEO and image alt text."
                    />

                    {opType === "FIND_AND_REPLACE" ? (
                      <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
                        <TextField
                          label="Find"
                          value={findStr}
                          onChange={setFindStr}
                          placeholder="Old Brand"
                          autoComplete="off"
                        />
                        <TextField
                          label="Replace with"
                          value={replaceStr}
                          onChange={setReplaceStr}
                          placeholder="New Brand"
                          autoComplete="off"
                        />
                      </InlineGrid>
                    ) : opType === "CHANGE_VENDOR" ? (
                      <TextField
                        label="New vendor"
                        value={vendorVal}
                        onChange={setVendorVal}
                        autoComplete="off"
                      />
                    ) : opType === "CHANGE_PRODUCT_TYPE" ? (
                      <TextField
                        label="New product type"
                        value={typeVal}
                        onChange={setTypeVal}
                        autoComplete="off"
                      />
                    ) : opType === "CHANGE_STATUS" ? (
                      <Select
                        label="New status"
                        options={[
                          { label: "Active", value: "ACTIVE" },
                          { label: "Draft", value: "DRAFT" },
                          { label: "Archived", value: "ARCHIVED" },
                        ]}
                        value={statusVal}
                        onChange={(v) => setStatusVal(v as "DRAFT" | "ACTIVE" | "ARCHIVED")}
                      />
                    ) : opType === "ADD_TAGS" ||
                      opType === "REMOVE_TAGS" ||
                      opType === "REPLACE_TAGS" ? (
                      <TextField
                        label="Tags (comma-separated)"
                        value={tagsVal}
                        onChange={setTagsVal}
                        autoComplete="off"
                      />
                    ) : opType === "PRICE_PERCENT_INCREASE" ||
                      opType === "PRICE_PERCENT_DECREASE" ? (
                      <TextField
                        label="Percentage (%)"
                        type="number"
                        value={percentVal}
                        onChange={setPercentVal}
                        autoComplete="off"
                      />
                    ) : opType === "PRICE_FIXED_INCREASE" ? (
                      <TextField
                        label="Fixed amount ($)"
                        type="number"
                        value={amountVal}
                        onChange={setAmountVal}
                        autoComplete="off"
                      />
                    ) : opType === "UPDATE_SEO" ? (
                      <TextField
                        label="SEO title template ({{title}}, {{vendor}})"
                        value={seoTitleTpl}
                        onChange={setSeoTitleTpl}
                        autoComplete="off"
                      />
                    ) : opType === "UPDATE_IMAGE_ALT_TEXT" ? (
                      <TextField
                        label="Alt text template ({{title}}, {{index}})"
                        value={altTextTpl}
                        onChange={setAltTextTpl}
                        autoComplete="off"
                      />
                    ) : (
                      <TextField
                        label="Compare-at multiplier"
                        type="number"
                        value={calcCompareMult}
                        onChange={setCalcCompareMult}
                        autoComplete="off"
                      />
                    )}

                    <BlockStack gap="150">
                      <div>
                        <Button
                          variant="primary"
                          loading={isSubmitting}
                          disabled={selectedIds.length === 0}
                          onClick={() => runBulk("preview")}
                        >
                          {`Preview changes · ${selectedIds.length} selected`}
                        </Button>
                      </div>
                      <Text as="p" variant="bodyXs" tone="subdued">
                        Preview the exact changes before applying them to your catalog.
                      </Text>
                    </BlockStack>
                  </BlockStack>
                </Card>
              </Layout.Section>

              <Layout.Section variant="oneThird">
                <Card>
                  <BlockStack gap="300">
                    <Text as="h2" variant="headingMd">
                      3. Review &amp; apply
                    </Text>

                    {previews.length === 0 ? (
                      <div
                        style={{
                          background: "#f3f5f4",
                          borderRadius: 8,
                          padding: 14,
                        }}
                      >
                        <Text as="p" variant="bodySm" fontWeight="semibold">
                          No preview yet
                        </Text>
                        <Text as="p" variant="bodyXs" tone="subdued">
                          Your before-and-after changes will appear here after you run a preview.
                        </Text>
                      </div>
                    ) : (
                      <div
                        style={{
                          background: "var(--mm-mint-bg)",
                          borderRadius: 8,
                          padding: 12,
                        }}
                      >
                        <Text as="p" variant="bodySm" fontWeight="semibold">
                          {previews.length} field change(s) ready
                        </Text>
                        <Text as="p" variant="bodyXs" tone="subdued">
                          Review the diff table below and click Apply when ready.
                        </Text>
                      </div>
                    )}

                    <div>
                      <Text as="p" variant="bodyXs" tone="subdued">
                        Target products
                      </Text>
                      <Text as="p" variant="headingMd">
                        {`${selectedIds.length} selected`}
                      </Text>
                    </div>

                    <div>
                      <Button
                        variant={previews.length > 0 ? "primary" : "secondary"}
                        loading={isSubmitting}
                        disabled={selectedIds.length === 0}
                        onClick={() => runBulk("apply")}
                      >
                        {`Apply to ${selectedIds.length} products`}
                      </Button>
                    </div>

                    <Text as="p" variant="bodyXs" tone="subdued">
                      Review your preview to verify changes before applying.
                    </Text>
                  </BlockStack>
                </Card>
              </Layout.Section>
            </Layout>

            {previews.length > 0 ? (
              <Card padding="0">
                <Box padding="400" paddingBlockEnd="200">
                  <Text as="h3" variant="headingMd">
                    {`Previewed differences (${previews.length} changes)`}
                  </Text>
                </Box>
                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th>Product</th>
                        <th>Field</th>
                        <th>Current</th>
                        <th>New value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {previews.slice(0, 60).map((row) => (
                        <tr key={`${row.productDraftId}-${row.field}`}>
                          <td style={{ fontWeight: 500 }}>
                            {row.title}{" "}
                            <span style={{ color: "var(--mm-muted)", fontSize: 11.5 }}>
                              ({row.importId})
                            </span>
                          </td>
                          <td>{row.field}</td>
                          <td>
                            <span className="mm-diff-old">{row.before || "(empty)"}</span>
                          </td>
                          <td>
                            <span className="mm-diff-new">{row.after || "(empty)"}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            ) : null}

            {/* Bottom Mint Safety Guide */}
            <div className="mm-mint-banner">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13.5, color: "var(--mm-emerald)" }}>
                  A safer way to edit in bulk
                </div>
                <div className="mm-mint-sub">
                  Select products → Configure changes → Preview the differences → Apply when you are
                  ready.
                </div>
              </div>
            </div>
          </>
        ) : (
          <Layout>
            <Layout.Section>
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    2. Dropshipping profit calculator &amp; pricing rules
                  </Text>
                  <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
                    <TextField
                      label="Supplier cost ($)"
                      type="number"
                      value={calcSupplier}
                      onChange={setCalcSupplier}
                      autoComplete="off"
                    />
                    <TextField
                      label="Shipping cost ($)"
                      type="number"
                      value={calcShipping}
                      onChange={setCalcShipping}
                      autoComplete="off"
                    />
                    <TextField
                      label="Additional cost ($)"
                      type="number"
                      value={calcAdditional}
                      onChange={setCalcAdditional}
                      autoComplete="off"
                    />
                    <Select
                      label="Pricing formula"
                      options={[
                        { label: "Target profit margin (%)", value: "MARGIN_PERCENT" },
                        { label: "Cost markup (%)", value: "MARKUP_PERCENT" },
                        { label: "Fixed profit ($)", value: "FIXED_AMOUNT" },
                        { label: "Multiplier (x)", value: "MULTIPLIER" },
                      ]}
                      value={calcMethod}
                      onChange={(v) => setCalcMethod(v as PricingMethod)}
                    />
                    <TextField
                      label="Target value"
                      type="number"
                      value={calcValue}
                      onChange={setCalcValue}
                      autoComplete="off"
                    />
                    <Select
                      label="Cents rounding"
                      options={[
                        { label: "End in .99", value: "0.99" },
                        { label: "End in .95", value: "0.95" },
                        { label: "Exact cents", value: "none" },
                      ]}
                      value={calcRoundTo}
                      onChange={setCalcRoundTo}
                    />
                  </InlineGrid>

                  <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
                    <TextField
                      label="Compare-at multiplier (optional)"
                      type="number"
                      value={calcCompareMult}
                      onChange={setCalcCompareMult}
                      autoComplete="off"
                    />
                    <TextField
                      label="Save rule name"
                      value={ruleName}
                      onChange={setRuleName}
                      autoComplete="off"
                    />
                  </InlineGrid>

                  <InlineStack gap="200">
                    <Button
                      variant="primary"
                      loading={isSubmitting}
                      disabled={selectedIds.length === 0}
                      onClick={() => {
                        const fd = new FormData();
                        fd.set("intent", "apply_pricing_rule");
                        fd.set("ids", JSON.stringify(selectedIds));
                        fd.set(
                          "pricing",
                          JSON.stringify({
                            supplierFallbackCost: Number(calcSupplier) || 0,
                            shippingCost: Number(calcShipping) || 0,
                            additionalCost: Number(calcAdditional) || 0,
                            method: calcMethod,
                            value: Number(calcValue) || 0,
                            roundTo: calcRoundTo === "none" ? null : Number(calcRoundTo),
                            compareAtMultiplier: calcCompareMult ? Number(calcCompareMult) : null,
                          }),
                        );
                        submit(fd, { method: "post" });
                      }}
                    >
                      {`Apply rule to ${selectedIds.length} selected product(s)`}
                    </Button>
                    <Button
                      onClick={() => {
                        const fd = new FormData();
                        fd.set("intent", "save_pricing_rule");
                        fd.set(
                          "rule",
                          JSON.stringify({
                            name: ruleName,
                            targetGroup: "ALL",
                            markupType: calcMethod,
                            markupValue: Number(calcValue) || 40,
                            shippingCost: Number(calcShipping) || 0,
                            additionalCost: Number(calcAdditional) || 0,
                            roundTo: calcRoundTo === "none" ? null : Number(calcRoundTo),
                            compareAtMultiplier: calcCompareMult ? Number(calcCompareMult) : null,
                          }),
                        );
                        submit(fd, { method: "post" });
                      }}
                    >
                      Save pricing rule
                    </Button>
                  </InlineStack>
                </BlockStack>
              </Card>
            </Layout.Section>

            <Layout.Section variant="oneThird">
              <Card>
                <BlockStack gap="200">
                  <Text as="h3" variant="headingSm">
                    Recommended price preview
                  </Text>
                  <Text as="p" variant="bodySm">
                    Total landed cost: <strong>${calcPreview.totalCost.toFixed(2)}</strong>
                  </Text>
                  <Text as="p" variant="headingLg">
                    Selling price: ${calcPreview.sellingPrice.toFixed(2)}
                  </Text>
                  {calcPreview.compareAtPrice ? (
                    <Text as="p" variant="bodySm" tone="subdued">
                      Compare-at price: ${calcPreview.compareAtPrice.toFixed(2)}
                    </Text>
                  ) : null}
                  <Text as="p" variant="bodySm">
                    Net profit:{" "}
                    <span className="mm-profit-emerald">
                      ${calcPreview.profitAmount.toFixed(2)}
                    </span>{" "}
                    ({calcPreview.profitMarginPercent.toFixed(1)}% margin /{" "}
                    {calcPreview.markupPercent.toFixed(1)}% markup)
                  </Text>
                  {pricingRules.length > 0 ? (
                    <Text as="p" variant="bodyXs" tone="subdued">
                      Saved rules: {pricingRules.map((r) => r.name).join(", ")}
                    </Text>
                  ) : null}
                </BlockStack>
              </Card>
            </Layout.Section>
          </Layout>
        )}
      </BlockStack>
    </Page>
  );
}
