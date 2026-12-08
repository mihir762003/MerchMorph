export const WORKSHEET_NAMES = {
  PRODUCTS: "Products",
  VARIANTS: "Variants",
  IMAGES: "Images",
  SEO: "SEO",
  INSTRUCTIONS: "Instructions",
} as const;

export const PRODUCTS_COLUMNS = [
  "import_id",
  "handle",
  "title",
  "description_html",
  "vendor",
  "product_type",
  "category",
  "tags",
  "status",
  "workflow_status",
  "collections",
  "source_url",
  "source_platform",
] as const;

export const VARIANTS_COLUMNS = [
  "import_id",
  "variant_import_id",
  "product_title",
  "option1_name",
  "option1_value",
  "option2_name",
  "option2_value",
  "option3_name",
  "option3_value",
  "sku",
  "barcode",
  "price",
  "compare_at_price",
  "cost",
  "shipping_cost",
  "additional_cost",
  "weight",
  "weight_unit",
  "inventory_quantity",
  "inventory_policy",
  "requires_shipping",
  "taxable",
  "variant_image_import_id",
] as const;

export const IMAGES_COLUMNS = [
  "import_id",
  "image_import_id",
  "position",
  "image_url",
  "alt_text",
] as const;

export const SEO_COLUMNS = [
  "import_id",
  "handle",
  "seo_title",
  "seo_description",
] as const;

export type ExportScope = "ALL" | "SELECTED" | "EDITED" | "READY";
export type ExportFormat = "XLSX" | "CSV" | "ZIP";
