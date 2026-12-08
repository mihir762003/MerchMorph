import { parseJsonSafe } from "./json";

export interface ShopSettings {
  general: {
    defaultStatus: "DRAFT" | "ACTIVE";
    defaultVendor: string;
    defaultCollectionId: string;
    defaultTags: string[];
    defaultMarkupPercent: number;
  };
  import: {
    downloadImagesLocally: boolean;
    preserveHtmlDescription: boolean;
    duplicateDetection: "URL_OR_HANDLE" | "URL_ONLY" | "DISABLED";
    autoQueueReady: boolean;
    maxVariantsPerProduct: number;
  };
  spreadsheet: {
    defaultFormat: "XLSX" | "CSV";
    includeInstructionsSheet: boolean;
    includeSeoSheet: boolean;
    includeImagesInZip: boolean;
  };
  ai: {
    provider: "openai" | "gemini" | "anthropic" | "built-in";
    defaultLanguage: string;
    defaultTone: "PROFESSIONAL" | "MARKETING" | "SIMPLE" | "SEO";
  };
}

export const DEFAULT_SHOP_SETTINGS: ShopSettings = {
  general: {
    defaultStatus: "DRAFT",
    defaultVendor: "",
    defaultCollectionId: "",
    defaultTags: [],
    defaultMarkupPercent: 40,
  },
  import: {
    downloadImagesLocally: false,
    preserveHtmlDescription: true,
    duplicateDetection: "URL_OR_HANDLE",
    autoQueueReady: false,
    maxVariantsPerProduct: 100,
  },
  spreadsheet: {
    defaultFormat: "XLSX",
    includeInstructionsSheet: true,
    includeSeoSheet: true,
    includeImagesInZip: true,
  },
  ai: {
    provider: "openai",
    defaultLanguage: "English",
    defaultTone: "PROFESSIONAL",
  },
};

export function parseShopSettings(rawJson: string | null | undefined): ShopSettings {
  const parsed = parseJsonSafe<Partial<ShopSettings>>(rawJson, {});
  return {
    general: { ...DEFAULT_SHOP_SETTINGS.general, ...(parsed.general ?? {}) },
    import: { ...DEFAULT_SHOP_SETTINGS.import, ...(parsed.import ?? {}) },
    spreadsheet: { ...DEFAULT_SHOP_SETTINGS.spreadsheet, ...(parsed.spreadsheet ?? {}) },
    ai: { ...DEFAULT_SHOP_SETTINGS.ai, ...(parsed.ai ?? {}) },
  };
}
