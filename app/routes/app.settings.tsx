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
  FormLayout,
  InlineGrid,
  Page,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import { prisma } from "~/db.server";
import { stringifyJsonSafe } from "~/lib/json";
import { parseShopSettings, type ShopSettings } from "~/lib/settings";
import { requireShopContext } from "~/lib/tenant.server";
import { fetchShopCollections } from "~/services/shopify/productImporter.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop, settings, admin } = await requireShopContext(request);
  const collections = await fetchShopCollections(admin);
  return {
    shopDomain: shop.shopDomain,
    planCode: shop.planCode,
    settings,
    collections,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const formData = await request.formData();
  const raw = String(formData.get("settings") || "{}");
  const parsed = parseShopSettings(raw);

  await prisma.shop.update({
    where: { id: shop.id },
    data: { settingsJson: stringifyJsonSafe(parsed) },
  });

  return { ok: true, message: "Settings saved for this store." };
};

export default function SettingsPage() {
  const { shopDomain, planCode, settings: initial, collections } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();

  const [settings, setSettings] = useState<ShopSettings>(initial);
  const [defaultTagsText, setDefaultTagsText] = useState(initial.general.defaultTags.join(", "));

  const handleSave = () => {
    const payload: ShopSettings = {
      ...settings,
      general: {
        ...settings.general,
        defaultTags: defaultTagsText
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      },
    };
    const fd = new FormData();
    fd.set("settings", JSON.stringify(payload));
    submit(fd, { method: "post" });
  };

  return (
    <Page
      title="Settings"
      subtitle={`Store preferences for ${shopDomain} (${planCode} plan)`}
      primaryAction={{
        content: "Save Settings",
        loading: navigation.state === "submitting",
        onAction: handleSave,
      }}
    >
      <BlockStack gap="400">
        {actionData && "message" in actionData && actionData.message ? (
          <Banner tone="success" title="Saved">
            <p>{actionData.message}</p>
          </Banner>
        ) : null}

        <InlineGrid columns={{ xs: 1, md: 2 }} gap="400">
          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                General Catalog Defaults
              </Text>
              <FormLayout>
                <Select
                  label="Default Product Status"
                  options={[
                    { label: "Draft", value: "DRAFT" },
                    { label: "Active", value: "ACTIVE" },
                  ]}
                  value={settings.general.defaultStatus}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      general: { ...s.general, defaultStatus: val as "DRAFT" | "ACTIVE" },
                    }))
                  }
                />
                <TextField
                  label="Default Vendor"
                  value={settings.general.defaultVendor}
                  onChange={(val) =>
                    setSettings((s) => ({ ...s, general: { ...s.general, defaultVendor: val } }))
                  }
                  autoComplete="off"
                />
                {collections.length > 0 ? (
                  <Select
                    label="Default Shopify Collection"
                    options={[
                      { label: "None", value: "" },
                      ...collections.map((c) => ({ label: c.title, value: c.id })),
                    ]}
                    value={settings.general.defaultCollectionId}
                    onChange={(val) =>
                      setSettings((s) => ({
                        ...s,
                        general: { ...s.general, defaultCollectionId: val },
                      }))
                    }
                  />
                ) : (
                  <TextField
                    label="Default Collection GID"
                    value={settings.general.defaultCollectionId}
                    onChange={(val) =>
                      setSettings((s) => ({
                        ...s,
                        general: { ...s.general, defaultCollectionId: val },
                      }))
                    }
                    autoComplete="off"
                  />
                )}
                <TextField
                  label="Default Tags (comma-separated)"
                  value={defaultTagsText}
                  onChange={setDefaultTagsText}
                  autoComplete="off"
                />
              </FormLayout>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                Import & Extraction Preferences
              </Text>
              <FormLayout>
                <Select
                  label="Duplicate Detection"
                  options={[
                    { label: "URL or Handle", value: "URL_OR_HANDLE" },
                    { label: "URL Only", value: "URL_ONLY" },
                    { label: "Disabled", value: "DISABLED" },
                  ]}
                  value={settings.import.duplicateDetection}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      import: {
                        ...s.import,
                        duplicateDetection: val as ShopSettings["import"]["duplicateDetection"],
                      },
                    }))
                  }
                />
                <Checkbox
                  label="Preserve HTML formatting in extracted descriptions"
                  checked={settings.import.preserveHtmlDescription}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      import: { ...s.import, preserveHtmlDescription: val },
                    }))
                  }
                />
                <Checkbox
                  label="Automatically mark clean extractions Ready to Import"
                  checked={settings.import.autoQueueReady}
                  onChange={(val) =>
                    setSettings((s) => ({ ...s, import: { ...s.import, autoQueueReady: val } }))
                  }
                />
              </FormLayout>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                Spreadsheet Preferences
              </Text>
              <FormLayout>
                <Select
                  label="Default Export Format"
                  options={[
                    { label: "Excel (.xlsx)", value: "XLSX" },
                    { label: "CSV (.csv)", value: "CSV" },
                  ]}
                  value={settings.spreadsheet.defaultFormat}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      spreadsheet: { ...s.spreadsheet, defaultFormat: val as "XLSX" | "CSV" },
                    }))
                  }
                />
                <Checkbox
                  label="Include Instructions worksheet in XLSX exports"
                  checked={settings.spreadsheet.includeInstructionsSheet}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      spreadsheet: { ...s.spreadsheet, includeInstructionsSheet: val },
                    }))
                  }
                />
                <Checkbox
                  label="Include SEO worksheet in XLSX exports"
                  checked={settings.spreadsheet.includeSeoSheet}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      spreadsheet: { ...s.spreadsheet, includeSeoSheet: val },
                    }))
                  }
                />
              </FormLayout>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                AI Product Studio Defaults
              </Text>
              <FormLayout>
                <Select
                  label="Preferred AI Provider (requires server AI_API_KEY)"
                  options={[
                    { label: "OpenAI", value: "openai" },
                    { label: "Google Gemini", value: "gemini" },
                    { label: "Anthropic Claude", value: "anthropic" },
                    { label: "Built-in Optimizer", value: "built-in" },
                  ]}
                  value={settings.ai.provider}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      ai: { ...s.ai, provider: val as ShopSettings["ai"]["provider"] },
                    }))
                  }
                />
                <Select
                  label="Default Writing Tone"
                  options={[
                    { label: "Professional", value: "PROFESSIONAL" },
                    { label: "Marketing", value: "MARKETING" },
                    { label: "Simple", value: "SIMPLE" },
                    { label: "SEO", value: "SEO" },
                  ]}
                  value={settings.ai.defaultTone}
                  onChange={(val) =>
                    setSettings((s) => ({
                      ...s,
                      ai: { ...s.ai, defaultTone: val as ShopSettings["ai"]["defaultTone"] },
                    }))
                  }
                />
                <TextField
                  label="Default Language"
                  value={settings.ai.defaultLanguage}
                  onChange={(val) =>
                    setSettings((s) => ({ ...s, ai: { ...s.ai, defaultLanguage: val } }))
                  }
                  autoComplete="off"
                />
              </FormLayout>
            </BlockStack>
          </Card>
        </InlineGrid>

        <div>
          <Button variant="primary" onClick={handleSave} loading={navigation.state === "submitting"}>
            Save All Preferences
          </Button>
        </div>
      </BlockStack>
    </Page>
  );
}
