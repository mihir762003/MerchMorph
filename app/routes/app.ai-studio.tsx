import { useState } from "react";
import {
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
  Button,
  Card,
  Checkbox,
  InlineGrid,
  InlineStack,
  Page,
  Select,
  Text,
} from "@shopify/polaris";
import prisma from "~/db.server";
import { requireShopContext } from "~/lib/tenant.server";
import {
  generateAiOptimizationPreview,
  type AiPreviewResult,
  type AiTaskType,
  type AiTone,
} from "~/services/ai/studio.server";
import { getShopEntitlements } from "~/services/billing/entitlements.server";
import { updateProductDraft } from "~/services/products/catalog.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop, settings } = await requireShopContext(request);
  const [products, entitlements] = await Promise.all([
    prisma.productDraft.findMany({
      where: { shopId: shop.id },
      orderBy: { updatedAt: "desc" },
      take: 60,
      select: {
        id: true,
        importId: true,
        title: true,
        descriptionHtml: true,
        seoTitle: true,
        seoDescription: true,
      },
    }),
    getShopEntitlements(shop.id),
  ]);

  return {
    products,
    defaultTone: settings.ai.defaultTone,
    defaultLanguage: settings.ai.defaultLanguage,
    aiCreditsUsed: entitlements.usage.aiCreditsUsed,
    aiCreditsLimit: entitlements.limits.monthlyAiCredits,
    hasExternalAiKey: Boolean(process.env.AI_API_KEY),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "preview");

  try {
    if (intent === "preview") {
      const productIds = JSON.parse(String(formData.get("productIds") || "[]")) as string[];
      const task = String(formData.get("task") || "TITLE") as AiTaskType;
      const tone = String(formData.get("tone") || "PROFESSIONAL") as AiTone;
      const targetLanguage = String(formData.get("targetLanguage") || "English");

      if (productIds.length === 0) {
        return { ok: false, error: "Select at least one product." };
      }

      const previews: AiPreviewResult[] = [];
      for (const productDraftId of productIds) {
        const res = await generateAiOptimizationPreview({
          shopId: shop.id,
          productDraftId,
          task,
          tone,
          targetLanguage,
        });
        previews.push(res);
      }

      return { ok: true, mode: "preview" as const, previews };
    }

    if (intent === "apply_all") {
      const items = JSON.parse(String(formData.get("items") || "[]")) as AiPreviewResult[];
      let saved = 0;
      for (const item of items) {
        await updateProductDraft(shop.id, item.productDraftId, {
          ...(item.suggestedTitle ? { title: item.suggestedTitle } : {}),
          ...(item.suggestedDescriptionHtml
            ? { descriptionHtml: item.suggestedDescriptionHtml }
            : {}),
          ...(item.suggestedSeoTitle ? { seoTitle: item.suggestedSeoTitle } : {}),
          ...(item.suggestedSeoDescription
            ? { seoDescription: item.suggestedSeoDescription }
            : {}),
        });
        saved += 1;
      }
      return { ok: true, mode: "applied" as const, message: `Saved AI updates to ${saved} product(s).` };
    }

    return { ok: false, error: "Unknown AI Studio action." };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

export default function AiProductStudioPage() {
  const {
    products,
    defaultTone,
    defaultLanguage,
    aiCreditsUsed,
    aiCreditsLimit,
    hasExternalAiKey,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  const isBusy = navigation.state === "submitting";

  const [selectedIds, setSelectedIds] = useState<string[]>(
    products[0] ? [products[0].id] : [],
  );
  const [task, setTask] = useState<AiTaskType>("DESCRIPTION");
  const [tone, setTone] = useState<AiTone>(defaultTone);
  const [language, setLanguage] = useState(defaultLanguage);

  const previews =
    actionData && "previews" in actionData && Array.isArray(actionData.previews)
      ? actionData.previews
      : [];

  const handleGenerate = () => {
    const fd = new FormData();
    fd.set("intent", "preview");
    fd.set("productIds", JSON.stringify(selectedIds));
    fd.set("task", task);
    fd.set("tone", tone);
    fd.set("targetLanguage", language);
    submit(fd, { method: "post" });
  };

  const handleApply = () => {
    const fd = new FormData();
    fd.set("intent", "apply_all");
    fd.set("items", JSON.stringify(previews));
    submit(fd, { method: "post" });
  };

  const toggleSelectAll = () => {
    const visible = products.slice(0, 18).map((p) => p.id);
    if (visible.every((id) => selectedIds.includes(id))) {
      setSelectedIds([]);
    } else {
      setSelectedIds(visible);
    }
  };

  return (
    <Page
      title="AI Product Studio"
      subtitle="Optimize titles, descriptions, SEO, and translations before pushing live."
    >
      <BlockStack gap="400">
        <div className="mm-mint-banner">
          <div>
            <div className="mm-mint-eyebrow">Monthly AI Allowance</div>
            <div className="mm-mint-title">{`${aiCreditsUsed} / ${aiCreditsLimit} credits used`}</div>
            <div className="mm-mint-sub">
              {hasExternalAiKey
                ? "External LLM engine connected. Generate previews before saving any edits."
                : "Built-in deterministic copy optimizer active. Set AI_API_KEY in env for external LLM."}
            </div>
          </div>
          <span className="mm-chip mm-chip--mint">
            {hasExternalAiKey ? "External LLM" : "Built-in optimizer"}
          </span>
        </div>

        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="AI Studio Error">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}

        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Saved">
            <p>{actionData.message}</p>
          </Banner>
        ) : null}

        <Card>
          <BlockStack gap="300">
            <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
              <Select
                label="Optimization Task"
                options={[
                  { label: "AI Title Generator", value: "TITLE" },
                  { label: "AI Description Generator", value: "DESCRIPTION" },
                  { label: "SEO Title & Meta Optimization", value: "SEO" },
                  { label: "Grammar & Clarity Correction", value: "GRAMMAR" },
                  { label: "Product Translation", value: "TRANSLATION" },
                  { label: "Bullet Points Generator", value: "BULLET_POINTS" },
                  { label: "Feature Extraction", value: "FEATURE_EXTRACTION" },
                ]}
                value={task}
                onChange={(v) => setTask(v as AiTaskType)}
              />
              <Select
                label="Writing Tone"
                options={[
                  { label: "Professional", value: "PROFESSIONAL" },
                  { label: "Marketing / High-Converting", value: "MARKETING" },
                  { label: "Simple & Clear", value: "SIMPLE" },
                  { label: "SEO-Focused", value: "SEO" },
                ]}
                value={tone}
                onChange={(v) => setTone(v as AiTone)}
              />
              <Select
                label="Target Language"
                options={[
                  { label: "English", value: "English" },
                  { label: "Spanish", value: "Spanish" },
                  { label: "French", value: "French" },
                  { label: "German", value: "German" },
                  { label: "Italian", value: "Italian" },
                  { label: "Portuguese", value: "Portuguese" },
                  { label: "Japanese", value: "Japanese" },
                  { label: "Arabic", value: "Arabic" },
                ]}
                value={language}
                onChange={setLanguage}
              />
            </InlineGrid>

            <BlockStack gap="200">
              <InlineStack align="space-between" blockAlign="center" wrap>
                <Text as="h3" variant="headingSm">
                  {`Select products (${selectedIds.length} selected)`}
                </Text>
                {products.length > 0 ? (
                  <Button size="slim" onClick={toggleSelectAll}>
                    {products.slice(0, 18).every((p) => selectedIds.includes(p.id))
                      ? "Clear selection"
                      : `Select all (${Math.min(18, products.length)})`}
                  </Button>
                ) : null}
              </InlineStack>
              {products.length === 0 ? (
                <Text as="p" variant="bodySm" tone="subdued">
                  No products in your catalog yet. Import products first to optimize copy.
                </Text>
              ) : (
                <InlineGrid columns={{ xs: 1, md: 3 }} gap="200">
                  {products.slice(0, 18).map((p) => (
                    <Checkbox
                      key={p.id}
                      label={`${p.title} (${p.importId})`}
                      checked={selectedIds.includes(p.id)}
                      onChange={(checked) =>
                        setSelectedIds((prev) =>
                          checked
                            ? Array.from(new Set([...prev, p.id]))
                            : prev.filter((id) => id !== p.id),
                        )
                      }
                    />
                  ))}
                </InlineGrid>
              )}
            </BlockStack>

            <InlineStack gap="200">
              <Button
                variant="primary"
                loading={isBusy}
                disabled={selectedIds.length === 0}
                onClick={handleGenerate}
              >
                {`Generate AI Preview (${selectedIds.length} credit${selectedIds.length === 1 ? "" : "s"})`}
              </Button>
              {previews.length > 0 ? (
                <Button onClick={handleApply} loading={isBusy}>
                  Approve & Save All Previews
                </Button>
              ) : null}
            </InlineStack>
          </BlockStack>
        </Card>

        {previews.map((item) => (
          <Card key={item.productDraftId}>
            <BlockStack gap="200">
              <InlineStack align="space-between">
                <Text as="h3" variant="headingMd">
                  {item.productTitle}
                </Text>
                <Text as="span" variant="bodyXs" tone="subdued">
                  Engine: {item.providerUsed}
                </Text>
              </InlineStack>
              {item.suggestedTitle ? (
                <Text as="p" variant="bodySm">
                  <strong>Suggested Title:</strong> {item.suggestedTitle}
                </Text>
              ) : null}
              {item.suggestedSeoTitle ? (
                <Text as="p" variant="bodySm">
                  <strong>SEO Title:</strong> {item.suggestedSeoTitle}
                </Text>
              ) : null}
              {item.suggestedSeoDescription ? (
                <Text as="p" variant="bodySm">
                  <strong>SEO Description:</strong> {item.suggestedSeoDescription}
                </Text>
              ) : null}
              {item.suggestedDescriptionHtml ? (
                <div
                  style={{
                    border: "1px solid #e5e7eb",
                    borderRadius: 6,
                    padding: 12,
                    background: "#fafafa",
                  }}
                  dangerouslySetInnerHTML={{ __html: item.suggestedDescriptionHtml }}
                />
              ) : null}
              {item.bulletPoints?.length ? (
                <ul>
                  {item.bulletPoints.map((b, i) => (
                    <li key={i}>{b}</li>
                  ))}
                </ul>
              ) : null}
              {item.extractedFeatures?.length ? (
                <ul>
                  {item.extractedFeatures.map((f, i) => (
                    <li key={i}>
                      <strong>{f.label}:</strong> {f.value}
                    </li>
                  ))}
                </ul>
              ) : null}
            </BlockStack>
          </Card>
        ))}
      </BlockStack>
    </Page>
  );
}
