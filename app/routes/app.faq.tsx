import { useMemo, useState } from "react";
import { Link, useLoaderData, type LoaderFunctionArgs } from "react-router";
import {
  BlockStack,
  Box,
  Button,
  Card,
  InlineGrid,
  InlineStack,
  Page,
  Text,
  TextField,
} from "@shopify/polaris";
import { SearchIcon } from "@shopify/polaris-icons";
import { requireShopContext } from "~/lib/tenant.server";

type FaqCategory =
  | "ALL"
  | "GETTING_STARTED"
  | "IMPORTING"
  | "EDITING"
  | "SPREADSHEETS"
  | "SHOPIFY_SYNC"
  | "PLANS";

interface FaqItem {
  id: string;
  category: Exclude<FaqCategory, "ALL">;
  categoryLabel: string;
  question: string;
  summary: string;
  steps: string[];
  ctaLabel?: string;
  ctaTo?: string;
}

const CATEGORY_TABS: Array<{ id: FaqCategory; label: string }> = [
  { id: "ALL", label: "All Topics" },
  { id: "GETTING_STARTED", label: "Getting Started" },
  { id: "IMPORTING", label: "URL & Collection Import" },
  { id: "EDITING", label: "Editor, Bulk & AI" },
  { id: "SPREADSHEETS", label: "Spreadsheets" },
  { id: "SHOPIFY_SYNC", label: "Shopify Sync & Fixes" },
  { id: "PLANS", label: "Plans & Limits" },
];

const FAQ_ITEMS: FaqItem[] = [
  {
    id: "single-url",
    category: "IMPORTING",
    categoryLabel: "URL & Collection Import",
    question: "How do I import a single product from another store URL?",
    summary:
      "Paste any public Shopify, WooCommerce, or Schema.org product link and MerchMorph extracts title, HTML description, variants, pricing, images, and SEO.",
    steps: [
      "Open Import Products and stay on the first tab (Product / Store URL).",
      "Paste the full product link (for example https://example-store.com/products/item).",
      "Optionally set Product status (Draft or Active), Inventory per variant (e.g. 10), and comma-separated Tags.",
      "Tick the legal permission confirmation checkbox and click Extract product.",
      "Once finished, the form clears automatically and your product appears in All Products (and Recent extraction batches below).",
    ],
    ctaLabel: "Open Product Importer →",
    ctaTo: "/app/import",
  },
  {
    id: "collection-import",
    category: "IMPORTING",
    categoryLabel: "URL & Collection Import",
    question: "How do I import an entire Collection (or custom number of products) directly into Shopify?",
    summary:
      "Paste a collection URL to extract its name and products, optionally customize image/SEO/description, and automatically create & assign the collection in Shopify.",
    steps: [
      "Go to Import Products → click the Collection Import tab.",
      "Paste the collection link (for example https://store.com/collections/summer-heels).",
      "Leave Collection name blank to auto-detect from the website, or type your own custom Collection name.",
      "Choose Collection size / mode: All products in collection, Custom product count (type any exact number like 10, 25, or 100), or Scan & hand-pick products.",
      "Optional: Click 'Customize collection image, description & SEO (optional)' to set a Featured Image URL, URL handle/slug, Description, SEO Meta Title, and SEO Meta Description without ever opening Shopify Admin.",
      "Keep 'Create collection in Shopify & import all products directly to my store' checked, set Active/Draft, Stock & Tags, confirm permission, and click Import collection directly to Shopify.",
    ],
    ctaLabel: "Try Collection Import →",
    ctaTo: "/app/import?mode=collection",
  },
  {
    id: "store-scan-pick",
    category: "IMPORTING",
    categoryLabel: "URL & Collection Import",
    question: "How do I scan a whole website and pick only specific products?",
    summary:
      "On Pro Merchant and Business Scale plans, you can scan a store homepage or collection first, filter products, and check only the items you want.",
    steps: [
      "Paste a store homepage (https://store.com) or collection URL on the Product / Store URL tab.",
      "Confirm legal permission and click Scan & select products.",
      "In the preview table, filter by title/vendor, click Select all, Select first N, or tick individual checkboxes.",
      "Optionally keep 'Create & assign Shopify collection' and 'Push selected products directly to Shopify store' checked, then click Import directly to Shopify (or Queue selected).",
    ],
    ctaLabel: "Open Store Scanner →",
    ctaTo: "/app/import",
  },
  {
    id: "bulk-urls",
    category: "IMPORTING",
    categoryLabel: "URL & Collection Import",
    question: "How does Bulk URL Import work (including .txt upload & duplicate removal)?",
    summary:
      "Import dozens of specific product links in one batch with automatic deduplication and store-friendly pacing.",
    steps: [
      "Open Import Products → click the Bulk URLs tab (Pro: up to 100 URLs/batch; Business: up to 500 URLs/batch).",
      "Paste one URL per line or upload a .txt file containing URLs.",
      "Click Remove duplicates to clean repeated links before running.",
      "Set Status, Stock, Tags, confirm permission, and click Start bulk extraction.",
      "MerchMorph automatically spaces requests to the same domain and retries temporary HTTP 429 rate limits. If any URL still fails, click Retry failed URLs right on the batch card.",
    ],
    ctaLabel: "Open Bulk URL Import →",
    ctaTo: "/app/import?mode=bulk",
  },
  {
    id: "single-product-editor",
    category: "EDITING",
    categoryLabel: "Editor, Bulk & AI",
    question: "How do I edit a single product, pricing, profit margin, variants, images, and SEO?",
    summary:
      "Every imported draft gets a permanent ID (e.g. MM-PRD-...) and a full Shopify-grade editor with live profit margin math.",
    steps: [
      "Open All Products and click Edit on any product row.",
      "Edit Title, HTML Description, Vendor, Product Type, Tags, and Collections.",
      "In Pricing & profit margin, enter Price, Compare-at price, Supplier cost, Shipping cost, and Additional cost to see instant Net profit & Margin %.",
      "Reorder or delete images in Media, update SKUs/Barcodes/Stock in Variants, and inspect the live Google Search SERP preview under SEO.",
      "Click Save changes (if already imported to Shopify, Save changes automatically syncs updated inventory, price, and status live to Shopify!) or click Import to Shopify / Sync to Shopify.",
    ],
    ctaLabel: "Open All Products →",
    ctaTo: "/app/products",
  },
  {
    id: "bulk-editor",
    category: "EDITING",
    categoryLabel: "Editor, Bulk & AI",
    question: "How do I update dozens of products at once with Bulk Editor & Profit Calculator?",
    summary:
      "Preview exact before-and-after diffs before saving bulk title, tag, vendor, status, SEO, or pricing changes, with 1-click Undo.",
    steps: [
      "Open Bulk Editor (or select products in All Products and click Bulk Edit Selected).",
      "Step 1: Select your target products using the checkboxes.",
      "Step 2: Choose an operation (Find & Replace, Change Vendor/Status, Add/Remove Tags, Price % Increase, Compare-at Multiplier, SEO/Alt Text templates) — or switch to 'Profit calculator & pricing rules' to calculate prices from Supplier + Shipping + Target Margin/Markup with .99 rounding.",
      "Step 3: Click Preview changes first to review the green/red before-and-after table.",
      "Click Apply to selected products. Need to roll back? Click Undo last change on the confirmation banner.",
    ],
    ctaLabel: "Open Bulk Editor →",
    ctaTo: "/app/bulk-editor",
  },
  {
    id: "ai-studio",
    category: "EDITING",
    categoryLabel: "Editor, Bulk & AI",
    question: "How do I rewrite product copy, SEO, bullet points, or translate languages with AI?",
    summary:
      "AI Product Studio generates titles, high-converting descriptions, SEO metadata, bullet points, and translations with preview before saving.",
    steps: [
      "Open AI Product Studio from the sidebar.",
      "Choose an Optimization Task (AI Title, Description, SEO, Grammar Fix, Translation, Bullet Points, or Feature Extraction).",
      "Select a Writing Tone (Professional, Marketing, Simple, SEO) and Target Language.",
      "Select one or more products and click Generate AI Preview.",
      "Review every generated card and click Approve & Save All Previews to apply them to your drafts.",
    ],
    ctaLabel: "Open AI Studio →",
    ctaTo: "/app/ai-studio",
  },
  {
    id: "spreadsheet-roundtrip",
    category: "SPREADSHEETS",
    categoryLabel: "Spreadsheets",
    question: "How does Excel / CSV Export & Re-Import work without losing or duplicating products?",
    summary:
      "Workbooks use permanent import_id, variant_import_id, and image_import_id keys so renaming products offline still matches cleanly on re-upload.",
    steps: [
      "Open Spreadsheet Manager → choose Export Scope (All, Only Edited, or Only Ready-to-Import) and Format (Excel .xlsx 5-sheet workbook, CSV, or ZIP bundle).",
      "Click Download Export and open the file in Excel or Google Sheets.",
      "Modify titles, prices, inventory, vendors, tags, or SEO — never delete or edit the import_id / variant_import_id columns.",
      "Save the file, upload it under '2. Upload Modified Spreadsheet', and click Upload & Detect Changes.",
      "Review the exact diff table (original vs new value), check the changes you want, and click Apply Selected, Apply All Changes, or Apply & Import to Shopify.",
    ],
    ctaLabel: "Open Spreadsheet Manager →",
    ctaTo: "/app/spreadsheets",
  },
  {
    id: "out-of-stock-fix",
    category: "SHOPIFY_SYNC",
    categoryLabel: "Shopify Sync & Fixes",
    question: "Why can a Shopify product show 'Out of stock' and how does MerchMorph prevent it?",
    summary:
      "Shopify only considers inventory shippable online when stocked on a primary fulfillment location with shipping enabled (typically 'Shop location').",
    steps: [
      "MerchMorph automatically prioritizes your store's primary shipping location (isPrimary + shipsInventory, e.g. 'Shop location') rather than custom non-shipping locations.",
      "Make sure 'Track inventory quantities in Shopify' is checked and stock per variant is greater than 0 (e.g. 10).",
      "If you imported older products before an inventory update, open All Products, select them, and click Import Selected to Shopify (or Sync to Shopify inside the editor) to activate and stock 'Shop location'.",
    ],
    ctaLabel: "Check All Products →",
    ctaTo: "/app/products",
  },
  {
    id: "active-vs-draft-channels",
    category: "SHOPIFY_SYNC",
    categoryLabel: "Shopify Sync & Fixes",
    question: "Why is an imported product not visible on my Online Storefront?",
    summary:
      "Products must be Active (not Draft) and published to the Online Store sales channel to appear on your storefront.",
    steps: [
      "Check Status: select 'Active (live in store)' when importing or pushing from All Products.",
      "When pushing an Active product, MerchMorph automatically publishes it to your Online Store, Point of Sale, and Shop sales channels.",
      "If you previously imported as Draft, open the product (or select multiple in Bulk Editor / All Products), set Status to Active, and click Sync / Import to Shopify.",
    ],
  },
  {
    id: "rate-limit-and-blocked",
    category: "SHOPIFY_SYNC",
    categoryLabel: "Shopify Sync & Fixes",
    question: "What do HTTP 429 rate limit or CAPTCHA / 403 messages mean?",
    summary:
      "Some websites limit rapid requests (HTTP 429) or protect pages behind CAPTCHAs/logins. MerchMorph respects all website protections.",
    steps: [
      "For HTTP 429 (Temporary rate limit): MerchMorph already spaces same-store URLs and retries automatically with backoff. If any URLs still fail in a large batch, click Retry failed URLs on the batch or in Import History.",
      "Tip for Shopify stores: Use Collection Import or Scan & Select with a store/collection link instead of 50 separate product links — it fetches catalogs in far fewer requests.",
      "For CAPTCHA / Login-gated sites: MerchMorph never bypasses anti-bot gates or private logins. Use Spreadsheet Manager (.xlsx / .csv) to upload those products cleanly.",
    ],
    ctaLabel: "Open Import History →",
    ctaTo: "/app/history",
  },
  {
    id: "plans-and-quotas",
    category: "PLANS",
    categoryLabel: "Plans & Limits",
    question: "What is the difference between Free Starter, Pro Merchant, and Business Scale?",
    summary:
      "Free Starter lets you test a one-time URL/store import (up to 5 products); Pro & Business unlock unlimited batches, selective scanning, full collections, Bulk Editor, and XLSX round-trip.",
    steps: [
      "Free Starter ($0/mo): One-time URL extraction (first 5 products from a store/collection link or 1 product URL), full individual product editor, 25 monthly Shopify pushes, 10 spreadsheet exports, 10 AI credits.",
      "Pro Merchant ($29/mo, 7-day trial): 500 monthly Shopify imports, up to 500 products per Collection Import, 50-product Store Scanner, 100 Bulk URLs/batch, Bulk Editor + Profit Rules, full XLSX/CSV re-import & ZIP bundles, 250 AI credits.",
      "Business Scale ($79/mo, 14-day trial): 5,000 monthly Shopify imports, up to 1,000 products per Collection Import, 250-product Store Scanner, 500 Bulk URLs/batch, priority processing, 2,000 AI credits.",
    ],
    ctaLabel: "View Plans & Usage →",
    ctaTo: "/app/pricing",
  },
  {
    id: "default-preferences",
    category: "GETTING_STARTED",
    categoryLabel: "Getting Started",
    question: "How do I set default Status (Active/Draft), Vendor, Tags, or Default Collection?",
    summary:
      "Configure store-wide defaults once in Settings so every newly imported product starts with your preferred setup.",
    steps: [
      "Open Settings from the Manage section in the sidebar.",
      "Set Default Product Status (Draft or Active), Default Vendor, Default Collection (picked directly from your Shopify collections), and Default Tags.",
      "Choose Duplicate Detection, HTML Description preservation, Spreadsheet export format, and AI writing tone.",
      "Click Save Settings.",
    ],
    ctaLabel: "Open Settings →",
    ctaTo: "/app/settings",
  },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  return {
    planCode: shop.planCode,
    shopDomain: shop.shopDomain,
  };
};

export default function FaqGuidePage() {
  const { planCode } = useLoaderData<typeof loader>();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<FaqCategory>("ALL");
  const [openIds, setOpenIds] = useState<string[]>([
    "single-url",
    "collection-import",
    "out-of-stock-fix",
  ]);

  const filteredFaqs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return FAQ_ITEMS.filter((item) => {
      if (category !== "ALL" && item.category !== category) return false;
      if (!q) return true;
      return (
        item.question.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        item.steps.some((s) => s.toLowerCase().includes(q)) ||
        item.categoryLabel.toLowerCase().includes(q)
      );
    });
  }, [search, category]);

  const toggleOpen = (id: string) => {
    setOpenIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  return (
    <Page
      title="FAQ & self-serve guide"
      subtitle="Step-by-step instructions to import, customize, and launch products to Shopify on your own."
      primaryAction={{ content: "+ Import products", url: "/app/import" }}
      secondaryActions={[{ content: "All products", url: "/app/products" }]}
    >
      <BlockStack gap="400">
        {/* Hero Banner */}
        <div className="mm-mint-banner">
          <div>
            <div className="mm-mint-eyebrow">{`MerchMorph Playbook · ${planCode} Plan`}</div>
            <div className="mm-mint-title">Learn the complete workflow in 4 simple steps</div>
            <div className="mm-mint-sub">
              Everything you need to import single products, full collections, edit stock &amp; prices,
              and fix common Shopify issues without waiting for support.
            </div>
          </div>
          <InlineStack gap="200">
            <Button
              size="slim"
              onClick={() => setOpenIds(filteredFaqs.map((f) => f.id))}
            >
              Expand all
            </Button>
            <Button size="slim" onClick={() => setOpenIds([])}>
              Collapse all
            </Button>
          </InlineStack>
        </div>

        {/* 4-Step End-to-End Quickstart */}
        <InlineGrid columns={{ xs: 1, md: 4 }} gap="300">
          <Card>
            <BlockStack gap="150">
              <Text as="h2" variant="headingSm">
                <span className="mm-step-num">01</span> Extract / Collection
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Paste a product, bulk list, or full collection URL. Customize collection name, image,
                SEO, and product count.
              </Text>
              <Link to="/app/import" style={{ fontSize: 12.5, fontWeight: 600 }}>
                Go to Import Products →
              </Link>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="150">
              <Text as="h2" variant="headingSm">
                <span className="mm-step-num">02</span> Edit &amp; Price
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Polish products individually, run Bulk Editor / Profit Calculator, or export/re-import
                via Excel.
              </Text>
              <Link to="/app/bulk-editor" style={{ fontSize: 12.5, fontWeight: 600 }}>
                Go to Bulk Editor →
              </Link>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="150">
              <Text as="h2" variant="headingSm">
                <span className="mm-step-num">03</span> Publish to Shopify
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Set Active status &amp; stock. MerchMorph publishes to Online Store, assigns
                collections, and stocks Shop location.
              </Text>
              <Link to="/app/products" style={{ fontSize: 12.5, fontWeight: 600 }}>
                Go to All Products →
              </Link>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="150">
              <Text as="h2" variant="headingSm">
                <span className="mm-step-num">04</span> Track &amp; Retry
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Check batch logs, inspect per-URL messages, export CSV error reports, or retry
                failed jobs in 1 click.
              </Text>
              <Link to="/app/history" style={{ fontSize: 12.5, fontWeight: 600 }}>
                Go to Import History →
              </Link>
            </BlockStack>
          </Card>
        </InlineGrid>

        {/* Search & Category Filter */}
        <Card>
          <BlockStack gap="300">
            <TextField
              label="Search help guides"
              labelHidden
              prefix={<SearchIcon width={16} />}
              value={search}
              onChange={setSearch}
              placeholder="Search any topic (e.g. collection, out of stock, HTTP 429, bulk edit, excel, pricing)..."
              autoComplete="off"
              clearButton
              onClearButtonClick={() => setSearch("")}
            />

            <div className="mm-pill-switch">
              {CATEGORY_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`mm-pill-switch-btn ${category === tab.id ? "mm-pill-switch-btn--active" : ""}`}
                  onClick={() => setCategory(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </BlockStack>
        </Card>

        {/* FAQ Accordion List */}
        {filteredFaqs.length === 0 ? (
          <Card>
            <BlockStack gap="200">
              <Text as="p" variant="bodyMd" fontWeight="semibold">
                No matching guides found
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Try clearing your search filter or choosing &ldquo;All Topics&rdquo; above.
              </Text>
              <div>
                <Button
                  size="slim"
                  onClick={() => {
                    setSearch("");
                    setCategory("ALL");
                  }}
                >
                  Reset filters
                </Button>
              </div>
            </BlockStack>
          </Card>
        ) : (
          <BlockStack gap="300">
            {filteredFaqs.map((item) => {
              const isOpen = openIds.includes(item.id);
              return (
                <Card key={item.id} padding="0">
                  <button
                    type="button"
                    onClick={() => toggleOpen(item.id)}
                    aria-expanded={isOpen}
                    style={{
                      width: "100%",
                      textAlign: "left",
                      background: "transparent",
                      border: "none",
                      padding: "16px 20px",
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 16,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: 11,
                          fontWeight: 700,
                          color: "var(--mm-emerald)",
                          textTransform: "uppercase",
                          letterSpacing: "0.04em",
                          marginBottom: 4,
                        }}
                      >
                        {item.categoryLabel}
                      </div>
                      <div
                        style={{
                          fontSize: 15,
                          fontWeight: 600,
                          color: "var(--mm-ink)",
                          lineHeight: 1.35,
                        }}
                      >
                        {item.question}
                      </div>
                      <div
                        style={{
                          fontSize: 13,
                          color: "var(--mm-muted)",
                          marginTop: 4,
                          lineHeight: 1.4,
                        }}
                      >
                        {item.summary}
                      </div>
                    </div>
                    <span
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        background: isOpen ? "var(--mm-mint-bg)" : "var(--mm-surface-muted)",
                        color: isOpen ? "var(--mm-emerald)" : "var(--mm-muted)",
                        border: "1px solid var(--mm-border)",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontWeight: 700,
                        fontSize: 16,
                        flexShrink: 0,
                      }}
                    >
                      {isOpen ? "−" : "+"}
                    </span>
                  </button>

                  {isOpen ? (
                    <Box
                      padding="400"
                      paddingBlockStart="0"
                      borderBlockStartWidth="025"
                      borderColor="border"
                    >
                      <Box paddingBlockStart="300">
                        <BlockStack gap="200">
                          <ol
                            style={{
                              margin: 0,
                              paddingLeft: 20,
                              display: "flex",
                              flexDirection: "column",
                              gap: 8,
                              fontSize: 13.5,
                              color: "var(--mm-ink-secondary)",
                              lineHeight: 1.55,
                            }}
                          >
                            {item.steps.map((step, idx) => (
                              <li key={idx}>{step}</li>
                            ))}
                          </ol>
                          {item.ctaTo && item.ctaLabel ? (
                            <Box paddingBlockStart="100">
                              <Link
                                to={item.ctaTo}
                                style={{ fontSize: 13, fontWeight: 600 }}
                              >
                                {item.ctaLabel}
                              </Link>
                            </Box>
                          ) : null}
                        </BlockStack>
                      </Box>
                    </Box>
                  ) : null}
                </Card>
              );
            })}
          </BlockStack>
        )}
      </BlockStack>
    </Page>
  );
}
