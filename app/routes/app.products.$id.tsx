import { useMemo, useState } from "react";
import {
  Link,
  redirect,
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
  FormLayout,
  InlineGrid,
  InlineStack,
  Layout,
  Page,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import prisma from "~/db.server";
import { generateImportId } from "~/lib/ids";
import { parseJsonSafe } from "~/lib/json";
import { requireShopContext } from "~/lib/tenant.server";
import {
  duplicateProductDraft,
  getProductDraftById,
  updateProductDraft,
} from "~/services/products/catalog.server";
import {
  fetchShopCollections,
  importProductDraftToShopify,
} from "~/services/shopify/productImporter.server";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { shop, admin } = await requireShopContext(request);
  const product = await getProductDraftById(shop.id, params.id!);

  const [nextProduct, collections] = await Promise.all([
    prisma.productDraft.findFirst({
      where: { shopId: shop.id, createdAt: { lt: product.createdAt } },
      orderBy: { createdAt: "desc" },
      select: { id: true, title: true },
    }),
    fetchShopCollections(admin),
  ]);

  return {
    product,
    shopDomain: shop.shopDomain,
    nextProductId: nextProduct?.id ?? null,
    collections,
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { shop, admin } = await requireShopContext(request);
  const id = params.id!;
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "save");

  try {
    if (intent === "duplicate") {
      const copy = await duplicateProductDraft(shop.id, id);
      return redirect(`/app/products/${copy.id}`);
    }

    const payloadJson = String(formData.get("payload") || "{}");
    const payload = JSON.parse(payloadJson) as {
      title: string;
      descriptionHtml: string;
      vendor: string;
      productType: string;
      category: string;
      handle: string;
      tags: string[];
      status: "DRAFT" | "ACTIVE" | "ARCHIVED";
      workflowStatus?: string;
      seoTitle: string;
      seoDescription: string;
      collectionIds: string[];
      trackInventory: boolean;
      variants: Array<{
        variantImportId: string;
        title: string;
        option1: string | null;
        option2: string | null;
        option3: string | null;
        sku: string;
        barcode: string;
        price: number;
        compareAtPrice: number | null;
        cost: number | null;
        shippingCost: number | null;
        additionalCost: number | null;
        weight: number | null;
        weightUnit: string;
        inventoryQuantity: number;
        inventoryPolicy: string;
        imageImportId: string | null;
      }>;
      images: Array<{
        imageImportId: string;
        sourceUrl: string;
        altText: string;
        position: number;
      }>;
      nextProductId?: string | null;
    };

    const nextWorkflow =
      intent === "queue" ? "READY_TO_IMPORT" : payload.workflowStatus || "EDITING";

    const updatedDraft = await updateProductDraft(shop.id, id, {
      ...payload,
      workflowStatus: nextWorkflow,
    });

    if (intent === "save_next" && payload.nextProductId) {
      return redirect(`/app/products/${payload.nextProductId}`);
    }

    if (intent === "import_shopify" || (intent === "save" && updatedDraft.shopifyProductId && admin)) {
      const res = await importProductDraftToShopify({
        shopId: shop.id,
        productDraftId: id,
        admin,
      });
      return {
        ok: true,
        message:
          intent === "save"
            ? `Saved and synced inventory & details to Shopify (${res.shopifyProductId}).`
            : `Imported to Shopify (${res.shopifyProductId}) with ${res.variantsCreated} variant(s) and ${res.imagesUploaded} image(s).`,
      };
    }

    return {
      ok: true,
      message:
        intent === "queue" ? "Saved and marked Ready to Import." : "Product draft changes saved.",
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

export default function ProductEditorPage() {
  const { product, shopDomain, nextProductId, collections } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  const isSaving = navigation.state === "submitting";

  const [title, setTitle] = useState(product.title);
  const [descriptionHtml, setDescriptionHtml] = useState(product.descriptionHtml);
  const [vendor, setVendor] = useState(product.vendor);
  const [productType, setProductType] = useState(product.productType);
  const [category, setCategory] = useState(product.category);
  const [handle, setHandle] = useState(product.handle);
  const [tagsText, setTagsText] = useState(
    parseJsonSafe<string[]>(product.tagsJson, []).join(", "),
  );
  const [status, setStatus] = useState<"DRAFT" | "ACTIVE" | "ARCHIVED">(
    (product.status as "DRAFT" | "ACTIVE" | "ARCHIVED") || "DRAFT",
  );
  const [seoTitle, setSeoTitle] = useState(product.seoTitle);
  const [seoDescription, setSeoDescription] = useState(product.seoDescription);
  const [trackInventory, setTrackInventory] = useState(product.trackInventory);
  const [selectedCollections, setSelectedCollections] = useState<string[]>(
    parseJsonSafe<string[]>(product.collectionIdsJson, []),
  );
  const [collectionsText, setCollectionsText] = useState(
    parseJsonSafe<string[]>(product.collectionIdsJson, []).join(", "),
  );
  const [showAllVariants, setShowAllVariants] = useState(false);

  const [variants, setVariants] = useState(
    product.variants.map((v) => ({
      variantImportId: v.variantImportId,
      title: v.title,
      option1: v.option1 ?? "",
      option2: v.option2 ?? "",
      option3: v.option3 ?? "",
      sku: v.sku,
      barcode: v.barcode,
      price: String(v.price),
      compareAtPrice: v.compareAtPrice !== null ? String(v.compareAtPrice) : "",
      cost: v.cost !== null ? String(v.cost) : "",
      shippingCost: v.shippingCost !== null ? String(v.shippingCost) : "",
      additionalCost: v.additionalCost !== null ? String(v.additionalCost) : "",
      weight: v.weight !== null ? String(v.weight) : "",
      weightUnit: v.weightUnit,
      inventoryQuantity: String(v.inventoryQuantity),
      inventoryPolicy: v.inventoryPolicy,
      imageImportId: v.imageImportId ?? "",
    })),
  );

  const [images, setImages] = useState(
    product.images.map((img) => ({
      imageImportId: img.imageImportId,
      sourceUrl: img.sourceUrl,
      altText: img.altText,
      position: img.position,
    })),
  );
  const [newImageUrl, setNewImageUrl] = useState("");
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const warnings = useMemo(
    () =>
      parseJsonSafe<Array<{ field: string; message: string; severity: string }>>(
        product.warningsJson,
        [],
      ),
    [product.warningsJson],
  );

  const primaryPricing = useMemo(() => {
    const v0 = variants[0];
    if (!v0) return { price: 0, totalCost: 0, profit: 0, margin: 0 };
    const price = Number(v0.price) || 0;
    const totalCost =
      (Number(v0.cost) || 0) +
      (Number(v0.shippingCost) || 0) +
      (Number(v0.additionalCost) || 0);
    const profit = price - totalCost;
    const margin = price > 0 ? (profit / price) * 100 : 0;
    return { price, totalCost, profit, margin };
  }, [variants]);

  const submitWithIntent = (intent: string) => {
    const mergedCollections = Array.from(
      new Set([
        ...selectedCollections,
        ...collectionsText
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean),
      ]),
    );

    const fd = new FormData();
    fd.set("intent", intent);
    fd.set(
      "payload",
      JSON.stringify({
        title,
        descriptionHtml,
        vendor,
        productType,
        category,
        handle,
        tags: tagsText
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
        status,
        seoTitle,
        seoDescription,
        trackInventory,
        collectionIds: mergedCollections,
        variants: variants.map((v) => ({
          variantImportId: v.variantImportId,
          title:
            [v.option1, v.option2, v.option3].filter(Boolean).join(" / ") ||
            v.title ||
            "Default Title",
          option1: v.option1 || null,
          option2: v.option2 || null,
          option3: v.option3 || null,
          sku: v.sku,
          barcode: v.barcode,
          price: Number(v.price) || 0,
          compareAtPrice: v.compareAtPrice ? Number(v.compareAtPrice) : null,
          cost: v.cost ? Number(v.cost) : null,
          shippingCost: v.shippingCost ? Number(v.shippingCost) : null,
          additionalCost: v.additionalCost ? Number(v.additionalCost) : null,
          weight: v.weight ? Number(v.weight) : null,
          weightUnit: v.weightUnit,
          inventoryQuantity: Number(v.inventoryQuantity) || 0,
          inventoryPolicy: v.inventoryPolicy,
          imageImportId: v.imageImportId || null,
        })),
        images: images.map((img, idx) => ({
          imageImportId: img.imageImportId,
          sourceUrl: img.sourceUrl,
          altText: img.altText,
          position: idx + 1,
        })),
        nextProductId,
      }),
    );
    submit(fd, { method: "post" });
  };

  const addVariant = () => {
    setShowAllVariants(true);
    setVariants((prev) => [
      ...prev,
      {
        variantImportId: generateImportId("VAR"),
        title: `Variant ${prev.length + 1}`,
        option1: `Option ${prev.length + 1}`,
        option2: "",
        option3: "",
        sku: "",
        barcode: "",
        price: prev[0]?.price || "0.00",
        compareAtPrice: prev[0]?.compareAtPrice || "",
        cost: prev[0]?.cost || "",
        shippingCost: prev[0]?.shippingCost || "",
        additionalCost: prev[0]?.additionalCost || "",
        weight: prev[0]?.weight || "",
        weightUnit: prev[0]?.weightUnit || "KILOGRAMS",
        inventoryQuantity: "10",
        inventoryPolicy: "DENY",
        imageImportId: images[0]?.imageImportId || "",
      },
    ]);
  };

  const addImage = () => {
    if (!newImageUrl.trim()) return;
    setImages((prev) => [
      ...prev,
      {
        imageImportId: generateImportId("IMG"),
        sourceUrl: newImageUrl.trim(),
        altText: title,
        position: prev.length + 1,
      },
    ]);
    setNewImageUrl("");
  };

  const moveImage = (from: number, to: number) => {
    if (to < 0 || to >= images.length) return;
    const copy = [...images];
    const [moved] = copy.splice(from, 1);
    copy.splice(to, 0, moved);
    setImages(copy.map((item, idx) => ({ ...item, position: idx + 1 })));
  };

  const imageOptions = [
    { label: "No image", value: "" },
    ...images.map((img, idx) => ({
      label: `#${idx + 1} (${img.imageImportId.slice(-6)})`,
      value: img.imageImportId,
    })),
  ];

  const displayedVariants = showAllVariants ? variants : variants.slice(0, 5);

  return (
    <Page
      title={title || "Edit product"}
      subtitle={`Permanent ID: ${product.importId}`}
      titleMetadata={
        <InlineStack gap="150">
          <StatusBadge status={product.workflowStatus} />
          <StatusBadge status={product.importStatus} />
        </InlineStack>
      }
      primaryAction={{
        content: "Save changes",
        loading: isSaving,
        onAction: () => submitWithIntent("save"),
      }}
      secondaryActions={[
        ...(nextProductId
          ? [{ content: "Save & next", onAction: () => submitWithIntent("save_next") }]
          : []),
        {
          content: product.shopifyProductId ? "Sync to Shopify" : "Import to Shopify",
          onAction: () => submitWithIntent("import_shopify"),
        },
        { content: "Duplicate", onAction: () => submitWithIntent("duplicate") },
      ]}
    >
      <BlockStack gap="400">
        <div>
          <Link to="/app/products" style={{ fontSize: 12.5, fontWeight: 600 }}>
            ← All products / Product editor
          </Link>
        </div>

        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Save / import error">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}
        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Updated">
            <p>{actionData.message}</p>
          </Banner>
        ) : null}
        {product.lastError ? (
          <Banner tone="critical" title="Shopify sync notice">
            <p>{product.lastError}</p>
          </Banner>
        ) : null}

        {warnings.length > 0 ? (
          <div className="mm-notice-amber">
            <div style={{ fontWeight: 600, marginBottom: 2 }}>Some details need your review</div>
            <div>{warnings.map((w) => w.message).join(" · ")}</div>
          </div>
        ) : null}

        <Layout>
          <Layout.Section>
            <BlockStack gap="400">
              {/* General Information */}
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    General information
                  </Text>
                  <FormLayout>
                    <TextField
                      label="Product title"
                      value={title}
                      onChange={setTitle}
                      autoComplete="off"
                    />

                    <div>
                      <Text as="p" variant="bodySm" fontWeight="medium">
                        Description
                      </Text>
                      <div style={{ marginTop: 6 }}>
                        <div className="mm-desc-toolbar">
                          <div className="mm-desc-toolbar-icons">
                            <span>B</span>
                            <span style={{ fontStyle: "italic" }}>I</span>
                            <span>≡</span>
                          </div>
                          <span>HTML preserved</span>
                        </div>
                        <TextField
                          label="Description"
                          labelHidden
                          value={descriptionHtml}
                          onChange={setDescriptionHtml}
                          multiline={5}
                          autoComplete="off"
                        />
                      </div>
                    </div>

                    <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
                      <TextField
                        label="Vendor"
                        value={vendor}
                        onChange={setVendor}
                        autoComplete="off"
                      />
                      <TextField
                        label="Product type"
                        value={productType}
                        onChange={setProductType}
                        autoComplete="off"
                      />
                      <TextField
                        label="Category"
                        value={category}
                        onChange={setCategory}
                        autoComplete="off"
                      />
                      <TextField
                        label="URL handle"
                        value={handle}
                        onChange={setHandle}
                        autoComplete="off"
                      />
                    </InlineGrid>

                    <TextField
                      label="Tags (comma-separated)"
                      value={tagsText}
                      onChange={setTagsText}
                      autoComplete="off"
                    />
                  </FormLayout>
                </BlockStack>
              </Card>

              {/* Pricing & Profit Margin */}
              {variants[0] ? (
                <Card>
                  <BlockStack gap="300">
                    <Text as="h2" variant="headingMd">
                      Pricing &amp; profit margin
                    </Text>
                    <InlineGrid columns={{ xs: 1, md: 4 }} gap="300">
                      <TextField
                        label="Selling price ($)"
                        type="number"
                        value={variants[0].price}
                        onChange={(val) =>
                          setVariants((prev) =>
                            prev.map((v, i) => (i === 0 ? { ...v, price: val } : v)),
                          )
                        }
                        autoComplete="off"
                      />
                      <TextField
                        label="Compare-at price ($)"
                        type="number"
                        value={variants[0].compareAtPrice}
                        onChange={(val) =>
                          setVariants((prev) =>
                            prev.map((v, i) => (i === 0 ? { ...v, compareAtPrice: val } : v)),
                          )
                        }
                        autoComplete="off"
                      />
                      <TextField
                        label="Cost per item ($)"
                        type="number"
                        value={variants[0].cost}
                        onChange={(val) =>
                          setVariants((prev) =>
                            prev.map((v, i) => (i === 0 ? { ...v, cost: val } : v)),
                          )
                        }
                        autoComplete="off"
                      />
                      <TextField
                        label="Shipping + extra ($)"
                        type="number"
                        value={variants[0].shippingCost}
                        onChange={(val) =>
                          setVariants((prev) =>
                            prev.map((v, i) => (i === 0 ? { ...v, shippingCost: val } : v)),
                          )
                        }
                        autoComplete="off"
                      />
                    </InlineGrid>

                    <div className="mm-pricing-summary-grid">
                      <div>
                        <div className="mm-pricing-metric-label">Total cost</div>
                        <div className="mm-pricing-metric-val">
                          ${primaryPricing.totalCost.toFixed(2)}
                        </div>
                      </div>
                      <div>
                        <div className="mm-pricing-metric-label">Estimated net profit</div>
                        <div className="mm-pricing-metric-val">
                          ${primaryPricing.profit.toFixed(2)}
                        </div>
                      </div>
                      <div>
                        <div className="mm-pricing-metric-label">Estimated margin</div>
                        <div className="mm-pricing-metric-val">
                          {primaryPricing.margin.toFixed(1)}%
                        </div>
                      </div>
                    </div>

                    {primaryPricing.totalCost === 0 ? (
                      <Text as="p" variant="bodyXs" tone="subdued">
                        Costs are missing. These estimates exclude your supplier and shipping costs.
                      </Text>
                    ) : null}
                  </BlockStack>
                </Card>
              ) : null}

              {/* Variants */}
              <Card padding="0">
                <Box padding="400" paddingBlockEnd="300">
                  <InlineStack align="space-between" blockAlign="center">
                    <Text as="h2" variant="headingMd">
                      {`Variants (${variants.length})`}
                    </Text>
                    <Button size="slim" onClick={addVariant}>
                      + Add variant
                    </Button>
                  </InlineStack>
                </Box>

                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th>Option / title</th>
                        <th>SKU</th>
                        <th>Price</th>
                        <th>Qty</th>
                        <th>Image</th>
                        <th style={{ textAlign: "right" }}>Remove</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedVariants.map((v, idx) => (
                        <tr key={v.variantImportId}>
                          <td style={{ minWidth: 140 }}>
                            <TextField
                              label=""
                              labelHidden
                              value={v.option1 || v.title}
                              onChange={(val) =>
                                setVariants((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, option1: val, title: val } : item,
                                  ),
                                )
                              }
                              autoComplete="off"
                            />
                          </td>
                          <td style={{ minWidth: 110 }}>
                            <TextField
                              label=""
                              labelHidden
                              value={v.sku}
                              onChange={(val) =>
                                setVariants((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, sku: val } : item)),
                                )
                              }
                              autoComplete="off"
                            />
                          </td>
                          <td style={{ minWidth: 92 }}>
                            <TextField
                              label=""
                              labelHidden
                              type="number"
                              value={v.price}
                              onChange={(val) =>
                                setVariants((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, price: val } : item,
                                  ),
                                )
                              }
                              autoComplete="off"
                            />
                          </td>
                          <td style={{ minWidth: 76 }}>
                            <TextField
                              label=""
                              labelHidden
                              type="number"
                              value={v.inventoryQuantity}
                              onChange={(val) =>
                                setVariants((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, inventoryQuantity: val } : item,
                                  ),
                                )
                              }
                              autoComplete="off"
                            />
                          </td>
                          <td style={{ minWidth: 120 }}>
                            <Select
                              label=""
                              labelHidden
                              options={imageOptions}
                              value={v.imageImportId}
                              onChange={(val) =>
                                setVariants((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, imageImportId: val } : item,
                                  ),
                                )
                              }
                            />
                          </td>
                          <td style={{ textAlign: "right" }}>
                            <Button
                              size="slim"
                              tone="critical"
                              disabled={variants.length <= 1}
                              onClick={() => setVariants((prev) => prev.filter((_, i) => i !== idx))}
                            >
                              Remove
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {variants.length > 5 ? (
                  <Box
                    padding="300"
                    paddingInlineStart="400"
                    paddingInlineEnd="400"
                    borderBlockStartWidth="025"
                    borderColor="border"
                  >
                    <InlineStack align="space-between" blockAlign="center">
                      <Text as="span" variant="bodyXs" tone="subdued">
                        {`Showing ${displayedVariants.length} of ${variants.length} variants`}
                      </Text>
                      <Button
                        variant="plain"
                        size="slim"
                        onClick={() => setShowAllVariants((s) => !s)}
                      >
                        {showAllVariants ? "Show fewer" : "View all variants →"}
                      </Button>
                    </InlineStack>
                  </Box>
                ) : null}
              </Card>

              {/* Media */}
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    {`Media (${images.length} images — drag cards to reorder)`}
                  </Text>
                  <InlineStack gap="200" blockAlign="end">
                    <div style={{ flex: 1 }}>
                      <TextField
                        label="Add image URL"
                        value={newImageUrl}
                        onChange={setNewImageUrl}
                        placeholder="https://cdn.example.com/product-photo.jpg"
                        autoComplete="off"
                      />
                    </div>
                    <Button onClick={addImage}>Add image</Button>
                  </InlineStack>

                  <div className="mm-media-grid">
                    {images.map((img, idx) => (
                      <div
                        key={img.imageImportId}
                        className="mm-media-card"
                        draggable
                        onDragStart={() => setDragIndex(idx)}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={() => {
                          if (dragIndex !== null && dragIndex !== idx) {
                            moveImage(dragIndex, idx);
                          }
                          setDragIndex(null);
                        }}
                      >
                        <img
                          src={img.sourceUrl}
                          alt={img.altText || title}
                          className="mm-media-thumb"
                        />
                        <Text as="span" variant="bodyXs" tone="subdued">
                          #{idx + 1} · {img.imageImportId}
                        </Text>
                        <TextField
                          label="Image URL"
                          value={img.sourceUrl}
                          onChange={(val) =>
                            setImages((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, sourceUrl: val } : item,
                              ),
                            )
                          }
                          autoComplete="off"
                        />
                        <TextField
                          label="Alt text"
                          value={img.altText}
                          onChange={(val) =>
                            setImages((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, altText: val } : item)),
                            )
                          }
                          autoComplete="off"
                        />
                        <InlineStack align="space-between">
                          <InlineStack gap="100">
                            <Button
                              size="slim"
                              disabled={idx === 0}
                              onClick={() => moveImage(idx, idx - 1)}
                            >
                              ←
                            </Button>
                            <Button
                              size="slim"
                              disabled={idx === images.length - 1}
                              onClick={() => moveImage(idx, idx + 1)}
                            >
                              →
                            </Button>
                          </InlineStack>
                          <Button
                            size="slim"
                            tone="critical"
                            onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                          >
                            Delete
                          </Button>
                        </InlineStack>
                      </div>
                    ))}
                  </div>
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>

          {/* Right Sidebar Column */}
          <Layout.Section variant="oneThird">
            <BlockStack gap="400">
              {/* Product Preview Card */}
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    Product preview
                  </Text>
                  <div className="mm-preview-img-frame">
                    {images[0]?.sourceUrl ? (
                      <img src={images[0].sourceUrl} alt={title} />
                    ) : (
                      <Text as="span" variant="bodySm" tone="subdued">
                        No image
                      </Text>
                    )}
                  </div>
                  <div>
                    <Text as="p" variant="bodyMd" fontWeight="semibold">
                      {title}
                    </Text>
                    <Text as="p" variant="bodySm" tone="subdued">
                      {`$${primaryPricing.price.toFixed(2)} · ${variants.length} variant${variants.length === 1 ? "" : "s"}`}
                    </Text>
                  </div>
                </BlockStack>
              </Card>

              {/* Shopify Settings */}
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    Shopify settings
                  </Text>
                  <Select
                    label="Product status"
                    options={[
                      { label: "Draft", value: "DRAFT" },
                      { label: "Active", value: "ACTIVE" },
                      { label: "Archived", value: "ARCHIVED" },
                    ]}
                    value={status}
                    helpText={
                      status === "DRAFT"
                        ? "Drafts are not visible to customers."
                        : "Active products publish to your store channels."
                    }
                    onChange={(v) => setStatus(v as "DRAFT" | "ACTIVE" | "ARCHIVED")}
                  />

                  {collections.length > 0 ? (
                    <BlockStack gap="150">
                      <Text as="span" variant="bodySm" fontWeight="medium">
                        Collections
                      </Text>
                      <InlineStack gap="150" wrap>
                        {collections.map((c) => {
                          const active = selectedCollections.includes(c.id);
                          return (
                            <button
                              key={c.id}
                              type="button"
                              className={`mm-chip ${active ? "mm-chip--mint" : ""}`}
                              style={{ cursor: "pointer" }}
                              onClick={() =>
                                setSelectedCollections((prev) =>
                                  prev.includes(c.id)
                                    ? prev.filter((id) => id !== c.id)
                                    : [...prev, c.id],
                                )
                              }
                            >
                              {active ? `✓ ${c.title}` : `+ ${c.title}`}
                            </button>
                          );
                        })}
                      </InlineStack>
                    </BlockStack>
                  ) : (
                    <TextField
                      label="Collection GIDs (comma-separated)"
                      value={collectionsText}
                      onChange={setCollectionsText}
                      placeholder="gid://shopify/Collection/..."
                      autoComplete="off"
                    />
                  )}

                  <Checkbox
                    label="Track inventory quantities in Shopify"
                    checked={trackInventory}
                    onChange={setTrackInventory}
                  />
                  {product.shopifyProductId ? (
                    <Text as="p" variant="bodyXs" tone="subdued">
                      Synced ID: <code>{product.shopifyProductId}</code>
                    </Text>
                  ) : null}
                </BlockStack>
              </Card>

              {/* Search Engine Listing (SEO) */}
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    Search engine listing (SEO)
                  </Text>
                  <TextField
                    label={`SEO title · ${seoTitle.length}/70`}
                    value={seoTitle}
                    onChange={setSeoTitle}
                    maxLength={70}
                    autoComplete="off"
                  />
                  <TextField
                    label="Meta description"
                    value={seoDescription}
                    onChange={setSeoDescription}
                    multiline={3}
                    maxLength={320}
                    showCharacterCount
                    autoComplete="off"
                  />
                  <div className="mm-serp-preview">
                    <div className="mm-serp-title">{seoTitle || title}</div>
                    <div className="mm-serp-url">
                      https://{shopDomain}/products/{handle}
                    </div>
                    <div className="mm-serp-desc">
                      {seoDescription ||
                        "Add a meta description to preview how this product appears on search engines."}
                    </div>
                  </div>
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>
        </Layout>
      </BlockStack>
    </Page>
  );
}
