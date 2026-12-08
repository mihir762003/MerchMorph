export type PlanCode = "FREE" | "PRO" | "BUSINESS";

export type FeatureKey =
  | "bulkUrlImport"
  | "selectiveStoreImport"
  | "bulkEditor"
  | "spreadsheetReimport"
  | "advancedImageZip"
  | "aiStudio"
  | "advancedPricingRules"
  | "priorityProcessing";

export type UsageMetricKey =
  | "productsImported"
  | "urlExtractions"
  | "spreadsheetExports"
  | "aiCreditsUsed";

export interface PlanLimits {
  monthlyProductImports: number;
  monthlyUrlExtractions: number;
  monthlySpreadsheetExports: number;
  monthlyAiCredits: number;
  maxUrlsPerBatch: number;
  maxProductsPerStoreUrl: number;
  maxExtractionBatchesLifetime: number | null;
  historyRetentionDays: number;
  features: Record<FeatureKey, boolean>;
}

export interface PlanDefinition {
  code: PlanCode;
  name: string;
  tagline: string;
  monthlyPriceUsd: number;
  trialDays: number;
  badge?: string;
  limits: PlanLimits;
  highlights: string[];
}

function envPrice(key: string, fallback: number): number {
  const raw = typeof process !== "undefined" ? process.env[key] : undefined;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function getPlanCatalog(): Record<PlanCode, PlanDefinition> {
  return {
    FREE: {
      code: "FREE",
      name: "Free Starter",
      tagline: "Test single-URL imports and catalog editing",
      monthlyPriceUsd: envPrice("PLAN_FREE_PRICE_USD", 0),
      trialDays: 0,
      limits: {
        monthlyProductImports: 25,
        monthlyUrlExtractions: 5,
        monthlySpreadsheetExports: 10,
        monthlyAiCredits: 10,
        maxUrlsPerBatch: 1,
        maxProductsPerStoreUrl: 5,
        maxExtractionBatchesLifetime: 1,
        historyRetentionDays: 30,
        features: {
          bulkUrlImport: false,
          selectiveStoreImport: false,
          bulkEditor: false,
          spreadsheetReimport: false,
          advancedImageZip: false,
          aiStudio: true,
          advancedPricingRules: false,
          priorityProcessing: false,
        },
      },
      highlights: [
        "One-time product import (first 5 products from a Store URL or 1 product URL)",
        "Full individual product editor",
        "Up to 10 basic spreadsheet exports / month",
        "10 AI Product Studio credits / month",
      ],
    },
    PRO: {
      code: "PRO",
      name: "Pro Merchant",
      tagline: "Bulk cloning, Excel round-trip & AI optimization",
      monthlyPriceUsd: envPrice("PLAN_PRO_PRICE_USD", 29),
      trialDays: 7,
      badge: "Most Popular",
      limits: {
        monthlyProductImports: 500,
        monthlyUrlExtractions: 1000,
        monthlySpreadsheetExports: 200,
        monthlyAiCredits: 250,
        maxUrlsPerBatch: 100,
        maxProductsPerStoreUrl: 50,
        maxExtractionBatchesLifetime: null,
        historyRetentionDays: 90,
        features: {
          bulkUrlImport: true,
          selectiveStoreImport: true,
          bulkEditor: true,
          spreadsheetReimport: true,
          advancedImageZip: true,
          aiStudio: true,
          advancedPricingRules: true,
          priorityProcessing: false,
        },
      },
      highlights: [
        "Up to 500 Shopify product imports / month",
        "Select & import specific products from any Store / Collection URL (up to 50)",
        "Bulk URL import (up to 100 URLs per batch)",
        "Spreadsheet-style Bulk Editor + Find & Replace",
        "Full XLSX/CSV export & change-detected re-import",
        "ZIP export with image assets & manifest",
        "250 AI optimization & translation credits / month",
      ],
    },
    BUSINESS: {
      code: "BUSINESS",
      name: "Business Scale",
      tagline: "High-volume automation, priority queue & maximum limits",
      monthlyPriceUsd: envPrice("PLAN_BUSINESS_PRICE_USD", 79),
      trialDays: 14,
      limits: {
        monthlyProductImports: 5000,
        monthlyUrlExtractions: 10000,
        monthlySpreadsheetExports: 2000,
        monthlyAiCredits: 2000,
        maxUrlsPerBatch: 500,
        maxProductsPerStoreUrl: 250,
        maxExtractionBatchesLifetime: null,
        historyRetentionDays: 365,
        features: {
          bulkUrlImport: true,
          selectiveStoreImport: true,
          bulkEditor: true,
          spreadsheetReimport: true,
          advancedImageZip: true,
          aiStudio: true,
          advancedPricingRules: true,
          priorityProcessing: true,
        },
      },
      highlights: [
        "Up to 5,000 Shopify product imports / month",
        "Select & import up to 250 products from any Store / Collection URL",
        "Large bulk URL batches (up to 500 URLs per batch)",
        "Priority background job processing",
        "Advanced multi-group pricing rules",
        "2,000 AI optimization & translation credits / month",
        "365-day import history & batch audit logs",
      ],
    },
  };
}

export function normalizePlanCode(value: string | null | undefined): PlanCode {
  if (value === "PRO" || value === "BUSINESS") return value;
  return "FREE";
}
