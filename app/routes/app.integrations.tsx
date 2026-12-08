import { useState } from "react";
import {
  useActionData,
  useLoaderData,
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
  Text,
  TextField,
} from "@shopify/polaris";
import prisma from "~/db.server";
import { requireShopContext } from "~/lib/tenant.server";
import { detectSourcePlatform } from "~/services/extractor";
import { validateExternalUrlSyntax } from "~/services/extractor/urlSecurity";
import { StatusBadge } from "~/components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const integrations = await prisma.integration.findMany({
    where: { shopId: shop.id },
    orderBy: { provider: "asc" },
  });
  return { integrations };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  if (intent === "toggle") {
    const id = String(formData.get("id") || "");
    const nextEnabled = formData.get("isEnabled") === "true";
    await prisma.integration.updateMany({
      where: { id, shopId: shop.id },
      data: { isEnabled: nextEnabled, lastHealthCheckAt: new Date() },
    });
    return { ok: true, message: "Updated source adapter status." };
  }

  if (intent === "diagnose") {
    const testUrl = String(formData.get("testUrl") || "");
    const syntax = validateExternalUrlSyntax(testUrl);
    if (!syntax.valid) {
      return { ok: false, error: syntax.error };
    }
    const platform = detectSourcePlatform(testUrl);
    return {
      ok: true,
      message: `URL is valid and safe (${syntax.domain}). Routed to adapter: ${platform}.`,
    };
  }

  return { ok: false, error: "Unsupported action." };
};

export default function IntegrationsPage() {
  const { integrations } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const submit = useSubmit();
  const [testUrl, setTestUrl] = useState("");

  return (
    <Page
      title="Integrations & help center"
      subtitle="Adapter-based extraction engine with SSRF protection, plus quick workflow guides."
    >
      <BlockStack gap="400">
        <div className="mm-mint-banner">
          <div>
            <div className="mm-mint-eyebrow">Quickstart &amp; compatibility</div>
            <div className="mm-mint-title">Supported platforms &amp; safe import rules</div>
            <div className="mm-mint-sub">
              Import from public Shopify, WooCommerce, and Schema.org/OpenGraph product pages or
              store URLs. Rate-limited URLs retry automatically.
            </div>
          </div>
          <Button url="/app/import" variant="primary">
            Open importer →
          </Button>
        </div>

        {actionData && "error" in actionData && actionData.error ? (
          <Banner tone="critical" title="Diagnostic Failed">
            <p>{actionData.error}</p>
          </Banner>
        ) : null}
        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Integration Check">
            <p>{actionData.message}</p>
          </Banner>
        ) : null}

        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Adapter Route Diagnostic
            </Text>
            <InlineStack gap="200" blockAlign="end">
              <div style={{ flex: 1 }}>
                <TextField
                  label="Test Product URL"
                  value={testUrl}
                  onChange={setTestUrl}
                  placeholder="https://store.example.com/products/sample-item"
                  autoComplete="off"
                />
              </div>
              <Button
                variant="primary"
                onClick={() => {
                  const fd = new FormData();
                  fd.set("intent", "diagnose");
                  fd.set("testUrl", testUrl);
                  submit(fd, { method: "post" });
                }}
              >
                Check URL & Adapter
              </Button>
            </InlineStack>
          </BlockStack>
        </Card>

        <InlineGrid columns={{ xs: 1, md: 2 }} gap="400">
          {integrations.map((intg) => (
            <Card key={intg.id}>
              <BlockStack gap="200">
                <InlineStack align="space-between" blockAlign="center">
                  <Text as="h3" variant="headingMd">
                    {intg.displayName}
                  </Text>
                  <StatusBadge status={intg.isEnabled ? intg.lastStatus : "CANCELLED"} />
                </InlineStack>
                <Text as="p" variant="bodySm" tone="subdued">
                  Provider key: <code>{intg.provider}</code>
                </Text>
                <div>
                  <Button
                    size="slim"
                    onClick={() => {
                      const fd = new FormData();
                      fd.set("intent", "toggle");
                      fd.set("id", intg.id);
                      fd.set("isEnabled", String(!intg.isEnabled));
                      submit(fd, { method: "post" });
                    }}
                  >
                    {intg.isEnabled ? "Disable Adapter" : "Enable Adapter"}
                  </Button>
                </div>
              </BlockStack>
            </Card>
          ))}
        </InlineGrid>
      </BlockStack>
    </Page>
  );
}
