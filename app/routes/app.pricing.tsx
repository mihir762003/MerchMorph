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
  InlineGrid,
  InlineStack,
  Page,
  ProgressBar,
  Text,
} from "@shopify/polaris";
import { isShopifyCredentialsConfigured, requireShopContext } from "~/lib/tenant.server";
import {
  getShopEntitlements,
  updateShopPlan,
} from "~/services/billing/entitlements.server";
import { getPlanCatalog, type PlanCode } from "~/services/billing/plans";
import { authenticate, PLAN_NAMES } from "~/shopify.server";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const entitlements = await getShopEntitlements(shop.id);
  const catalog = getPlanCatalog();

  return {
    entitlements,
    plans: [catalog.FREE, catalog.PRO, catalog.BUSINESS],
    isLiveShopifyConnected: isShopifyCredentialsConfigured(),
  };
};

function extractBillingErrorDetails(err: unknown): string {
  if (!err || typeof err !== "object") return String(err);
  const maybe = err as {
    message?: string;
    errorData?: Array<{ field?: string[]; message?: string }>;
  };
  if (Array.isArray(maybe.errorData) && maybe.errorData.length > 0) {
    return maybe.errorData
      .map((d) => `${d.field?.join(".") || "billing"}: ${d.message || "Unknown error"}`)
      .join(" | ");
  }
  return maybe.message || "Billing request failed.";
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const formData = await request.formData();
  const targetPlan = String(formData.get("planCode") || "FREE") as PlanCode;

  if (isShopifyCredentialsConfigured() && targetPlan !== "FREE") {
    try {
      const { billing } = await authenticate.admin(request);
      const planName = targetPlan === "BUSINESS" ? PLAN_NAMES.BUSINESS : PLAN_NAMES.PRO;
      return await billing.request({
        plan: planName as never,
        isTest: process.env.NODE_ENV !== "production",
      });
    } catch (err) {
      // Shopify App Bridge billing redirects throw a Response — always propagate it
      if (err instanceof Response) {
        throw err;
      }

      const detail = extractBillingErrorDetails(err);
      if (process.env.NODE_ENV !== "production") {
        // Dev/Custom apps in Shopify Partner Dashboard cannot call appSubscriptionCreate until
        // Public distribution is enabled; allow local plan switching in non-production dev mode.
        await updateShopPlan(shop.id, targetPlan);
        return {
          ok: true,
          warning: `Switched to ${targetPlan} in dev mode. Shopify Billing API returned: "${detail}". (Enable Public App distribution in Shopify Partner Dashboard to test live Shopify charge approval.)`,
        };
      }

      return {
        ok: false,
        error: `Shopify Billing failed: ${detail}`,
      };
    }
  }

  await updateShopPlan(shop.id, targetPlan);
  return { ok: true, message: `Switched active plan to ${targetPlan}.` };
};

export default function PricingAndUsagePage() {
  const { entitlements, plans, isLiveShopifyConnected } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  const isSubmitting = navigation.state === "submitting";

  const { usage, limits, plan: activePlan } = entitlements;

  const pct = (used: number, max: number) =>
    Math.min(100, Math.round((used / Math.max(1, max)) * 100));

  return (
    <Page
      title="Pricing & usage"
      subtitle={`Current plan: ${activePlan.name} (${usage.periodKey})`}
    >
      <BlockStack gap="400">
        <div className="mm-mint-banner">
          <div>
            <div className="mm-mint-eyebrow">Active subscription</div>
            <div className="mm-mint-title">{`${activePlan.name} · $${activePlan.monthlyPriceUsd}/mo`}</div>
            <div className="mm-mint-sub">
              {`Store URL scans: up to ${limits.maxProductsPerStoreUrl} products · Bulk batch limit: ${limits.maxUrlsPerBatch} URLs`}
            </div>
          </div>
          <span className="mm-chip mm-chip--mint">{usage.periodKey}</span>
        </div>
        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Billing Error">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}

        {actionData && "warning" in actionData && actionData.warning ? (
          <Banner tone="warning" title="Plan Updated (Dev Mode Fallback)">
            <p>{actionData.warning}</p>
          </Banner>
        ) : null}

        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Plan Updated">
            <p>{actionData.message}</p>
          </Banner>
        ) : null}

        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Monthly Usage Allowances
            </Text>
            <InlineGrid columns={{ xs: 1, md: 2 }} gap="400">
              <BlockStack gap="100">
                <InlineStack align="space-between">
                  <Text as="span" variant="bodySm">
                    Shopify Product Imports
                  </Text>
                  <Text as="span" variant="bodySm" fontWeight="semibold">
                    {usage.productsImported} / {limits.monthlyProductImports}
                  </Text>
                </InlineStack>
                <ProgressBar progress={pct(usage.productsImported, limits.monthlyProductImports)} />
              </BlockStack>

              <BlockStack gap="100">
                <InlineStack align="space-between">
                  <Text as="span" variant="bodySm">
                    URL Extractions
                  </Text>
                  <Text as="span" variant="bodySm" fontWeight="semibold">
                    {usage.urlExtractions} / {limits.monthlyUrlExtractions}
                  </Text>
                </InlineStack>
                <ProgressBar progress={pct(usage.urlExtractions, limits.monthlyUrlExtractions)} />
              </BlockStack>

              <BlockStack gap="100">
                <InlineStack align="space-between">
                  <Text as="span" variant="bodySm">
                    Spreadsheet Exports
                  </Text>
                  <Text as="span" variant="bodySm" fontWeight="semibold">
                    {usage.spreadsheetExports} / {limits.monthlySpreadsheetExports}
                  </Text>
                </InlineStack>
                <ProgressBar
                  progress={pct(usage.spreadsheetExports, limits.monthlySpreadsheetExports)}
                />
              </BlockStack>

              <BlockStack gap="100">
                <InlineStack align="space-between">
                  <Text as="span" variant="bodySm">
                    AI Product Studio Credits
                  </Text>
                  <Text as="span" variant="bodySm" fontWeight="semibold">
                    {usage.aiCreditsUsed} / {limits.monthlyAiCredits}
                  </Text>
                </InlineStack>
                <ProgressBar progress={pct(usage.aiCreditsUsed, limits.monthlyAiCredits)} />
              </BlockStack>
            </InlineGrid>
          </BlockStack>
        </Card>

        <InlineGrid columns={{ xs: 1, md: 3 }} gap="400">
          {plans.map((p) => {
            const isCurrent = p.code === activePlan.code;
            return (
              <Card key={p.code}>
                <BlockStack gap="300">
                  <InlineStack align="space-between" blockAlign="center">
                    <Text as="h3" variant="headingMd">
                      {p.name}
                    </Text>
                    {isCurrent ? (
                      <StatusBadge status="ACTIVE" />
                    ) : p.badge ? (
                      <StatusBadge status="READY" />
                    ) : null}
                  </InlineStack>
                  <Text as="p" variant="headingXl">
                    ${p.monthlyPriceUsd}
                    <Text as="span" variant="bodySm" tone="subdued">
                      {" "}
                      / month
                    </Text>
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued">
                    {p.tagline}
                  </Text>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.6 }}>
                    {p.highlights.map((h) => (
                      <li key={h}>{h}</li>
                    ))}
                  </ul>
                  <Button
                    variant={isCurrent ? "secondary" : "primary"}
                    disabled={isCurrent}
                    loading={isSubmitting}
                    onClick={() => {
                      const fd = new FormData();
                      fd.set("planCode", p.code);
                      submit(fd, { method: "post" });
                    }}
                  >
                    {isCurrent
                      ? "Current Plan"
                      : isLiveShopifyConnected && p.code !== "FREE"
                        ? `Subscribe (${p.trialDays}-day trial)`
                        : `Switch to ${p.name}`}
                  </Button>
                </BlockStack>
              </Card>
            );
          })}
        </InlineGrid>
      </BlockStack>
    </Page>
  );
}
