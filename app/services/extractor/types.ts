export type SourcePlatform = "SHOPIFY" | "WOOCOMMERCE" | "ALIEXPRESS" | "GENERIC";

export interface ExtractionWarning {
  field: string;
  message: string;
  severity: "info" | "warning";
}

export interface ExtractedOption {
  name: string;
  position: number;
  values: string[];
}

export interface ExtractedImage {
  sourceUrl: string;
  altText: string;
  position: number;
  externalId?: string;
}

export interface ExtractedVariant {
  title: string;
  option1: string | null;
  option2: string | null;
  option3: string | null;
  sku: string;
  barcode: string;
  price: number;
  compareAtPrice: number | null;
  cost: number | null;
  weight: number | null;
  weightUnit: "KILOGRAMS" | "GRAMS" | "POUNDS" | "OUNCES";
  inventoryQuantity: number;
  inventoryPolicy: "DENY" | "CONTINUE";
  requiresShipping: boolean;
  taxable: boolean;
  imageSourceUrl: string | null;
  position: number;
}

export interface ExtractedCollection {
  title: string;
  handle: string;
  descriptionHtml: string;
  imageUrl: string | null;
  sourceUrl: string;
}

export interface ExtractedProduct {
  sourceUrl: string;
  normalizedUrl: string;
  sourceDomain: string;
  sourcePlatform: SourcePlatform;
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  category: string;
  handle: string;
  tags: string[];
  status: "DRAFT" | "ACTIVE";
  seoTitle: string;
  seoDescription: string;
  options: ExtractedOption[];
  variants: ExtractedVariant[];
  images: ExtractedImage[];
  warnings: ExtractionWarning[];
  rawPayload: unknown;
}

export interface ExtractionErrorInfo {
  code:
    | "INVALID_URL"
    | "SSRF_BLOCKED"
    | "UNSUPPORTED_CONTENT"
    | "CAPTCHA_OR_BOT_BLOCKED"
    | "AUTH_REQUIRED"
    | "RATE_LIMITED"
    | "NETWORK_ERROR"
    | "NOT_FOUND";
  message: string;
  httpStatus?: number;
}

export type FetcherFn = (
  url: string,
  options?: { accept?: string; timeoutMs?: number },
) => Promise<{
  status: number;
  contentType: string;
  body: string;
  finalUrl: string;
}>;

export interface SourceAdapter {
  readonly platform: SourcePlatform;
  canHandle(url: URL, htmlPreview?: string): boolean;
  extract(url: URL, fetcher: FetcherFn): Promise<ExtractedProduct>;
}
