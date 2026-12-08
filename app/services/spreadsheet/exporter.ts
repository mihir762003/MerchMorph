import fs from "node:fs/promises";
import path from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { prisma } from "~/db.server";
import { parseJsonSafe, stringifyJsonSafe } from "~/lib/json";
import { neutralizeSpreadsheetCell } from "~/lib/sanitize";
import { assertAndConsumeUsage, assertFeatureAllowed } from "~/services/billing/entitlements.server";
import { assertSafeRemoteUrl } from "~/services/extractor/urlSecurity";
import {
  IMAGES_COLUMNS,
  PRODUCTS_COLUMNS,
  SEO_COLUMNS,
  VARIANTS_COLUMNS,
  WORKSHEET_NAMES,
  type ExportFormat,
  type ExportScope,
} from "./schema";

export interface ExportResult {
  exportId: string;
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  rowCount: number;
}

function escapeCsvField(value: unknown): string {
  const safe = neutralizeSpreadsheetCell(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export async function generateCatalogExport(
  shopId: string,
  options: {
    format: ExportFormat;
    scope: ExportScope;
    selectedIds?: string[];
  },
): Promise<ExportResult> {
  if (options.format === "ZIP") {
    await assertFeatureAllowed(shopId, "advancedImageZip");
  }
  await assertAndConsumeUsage(shopId, "spreadsheetExports", 1);

  const where: Record<string, unknown> = { shopId };
  if (options.scope === "SELECTED" && options.selectedIds?.length) {
    where.id = { in: options.selectedIds };
  } else if (options.scope === "EDITED") {
    where.editingStatus = "EDITED";
  } else if (options.scope === "READY") {
    where.workflowStatus = "READY_TO_IMPORT";
  }

  const products = await prisma.productDraft.findMany({
    where,
    include: {
      options: { orderBy: { position: "asc" } },
      variants: { orderBy: { position: "asc" } },
      images: { orderBy: { position: "asc" } },
    },
    orderBy: { createdAt: "desc" },
  });

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

  if (options.format === "CSV") {
    const csvHeaders = [
      "import_id",
      "variant_import_id",
      "handle",
      "title",
      "description_html",
      "vendor",
      "product_type",
      "category",
      "tags",
      "status",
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
      "weight",
      "weight_unit",
      "inventory_quantity",
      "image_import_id",
      "image_url",
      "image_alt_text",
      "seo_title",
      "seo_description",
      "source_url",
    ];
    const lines: string[] = [csvHeaders.join(",")];

    for (const p of products) {
      const tags = parseJsonSafe<string[]>(p.tagsJson, []).join(", ");
      const opt1Name = p.options[0]?.name ?? "";
      const opt2Name = p.options[1]?.name ?? "";
      const opt3Name = p.options[2]?.name ?? "";
      const variants = p.variants.length > 0 ? p.variants : [null];
      for (const v of variants) {
        const linkedImg = v?.imageImportId
          ? p.images.find((img) => img.imageImportId === v.imageImportId)
          : p.images[0];
        const row = [
          p.importId,
          v?.variantImportId ?? "",
          p.handle,
          p.title,
          p.descriptionHtml,
          p.vendor,
          p.productType,
          p.category,
          tags,
          p.status,
          opt1Name,
          v?.option1 ?? "",
          opt2Name,
          v?.option2 ?? "",
          opt3Name,
          v?.option3 ?? "",
          v?.sku ?? "",
          v?.barcode ?? "",
          v?.price ?? 0,
          v?.compareAtPrice ?? "",
          v?.cost ?? "",
          v?.weight ?? "",
          v?.weightUnit ?? "KILOGRAMS",
          v?.inventoryQuantity ?? 0,
          linkedImg?.imageImportId ?? "",
          linkedImg?.sourceUrl ?? "",
          linkedImg?.altText ?? "",
          p.seoTitle,
          p.seoDescription,
          p.sourceUrl ?? "",
        ];
        lines.push(row.map(escapeCsvField).join(","));
      }
    }

    const csvContent = lines.join("\r\n");
    const buffer = Buffer.from(csvContent, "utf-8");
    const fileName = `merchmorph-catalog-${timestamp}.csv`;
    const filePath = await persistExportFile(shopId, fileName, buffer);

    const record = await prisma.spreadsheetExport.create({
      data: {
        shopId,
        format: "CSV",
        filterScope: options.scope,
        rowCount: products.length,
        fileName,
        filePath,
        manifestJson: stringifyJsonSafe({ productCount: products.length }),
      },
    });

    return {
      exportId: record.id,
      fileName,
      mimeType: "text/csv; charset=utf-8",
      buffer,
      rowCount: products.length,
    };
  }

  // Build multi-sheet XLSX workbook
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "MerchMorph";
  workbook.created = new Date();

  const productsSheet = workbook.addWorksheet(WORKSHEET_NAMES.PRODUCTS, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  productsSheet.addRow([...PRODUCTS_COLUMNS]);
  styleHeaderRow(productsSheet.getRow(1));

  const variantsSheet = workbook.addWorksheet(WORKSHEET_NAMES.VARIANTS, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  variantsSheet.addRow([...VARIANTS_COLUMNS]);
  styleHeaderRow(variantsSheet.getRow(1));

  const imagesSheet = workbook.addWorksheet(WORKSHEET_NAMES.IMAGES, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  imagesSheet.addRow([...IMAGES_COLUMNS]);
  styleHeaderRow(imagesSheet.getRow(1));

  const seoSheet = workbook.addWorksheet(WORKSHEET_NAMES.SEO, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  seoSheet.addRow([...SEO_COLUMNS]);
  styleHeaderRow(seoSheet.getRow(1));

  const instructionsSheet = workbook.addWorksheet(WORKSHEET_NAMES.INSTRUCTIONS);
  instructionsSheet.addRow(["MerchMorph Spreadsheet Guide — Import. Transform. Launch."]);
  instructionsSheet.addRow(["Rule", "Details"]);
  const guideRows: Array<[string, string]> = [
    [
      "Permanent IDs (DO NOT MODIFY)",
      "import_id (MM-PRD-*), variant_import_id (MM-VAR-*), and image_import_id (MM-IMG-*) link rows back to MerchMorph even if you rename titles or handles.",
    ],
    [
      "Adding New Products",
      "Leave import_id blank (or enter NEW-1, NEW-2) on Products, Variants, Images, and SEO rows to create new products on re-import.",
    ],
    [
      "Editing Existing Products",
      "Edit title, description_html, vendor, product_type, category, tags (comma-separated), status (DRAFT/ACTIVE/ARCHIVED), pricing, SKU, barcode, weight, alt_text, and SEO fields.",
    ],
    [
      "Variant Images",
      "Set variant_image_import_id on the Variants sheet to a matching image_import_id from the Images sheet.",
    ],
    [
      "Re-importing",
      "Save as .xlsx and upload in MerchMorph > Spreadsheet Manager. MerchMorph previews every change before applying.",
    ],
  ];
  for (const r of guideRows) {
    instructionsSheet.addRow(r);
  }
  instructionsSheet.getColumn(1).width = 34;
  instructionsSheet.getColumn(2).width = 96;

  for (const p of products) {
    const tags = parseJsonSafe<string[]>(p.tagsJson, []).join(", ");
    const collections = parseJsonSafe<string[]>(p.collectionIdsJson, []).join(", ");

    productsSheet.addRow([
      p.importId,
      p.handle,
      neutralizeSpreadsheetCell(p.title),
      p.descriptionHtml,
      neutralizeSpreadsheetCell(p.vendor),
      neutralizeSpreadsheetCell(p.productType),
      neutralizeSpreadsheetCell(p.category),
      neutralizeSpreadsheetCell(tags),
      p.status,
      p.workflowStatus,
      collections,
      p.sourceUrl ?? "",
      p.sourcePlatform ?? "",
    ]);

    const opt1Name = p.options[0]?.name ?? "";
    const opt2Name = p.options[1]?.name ?? "";
    const opt3Name = p.options[2]?.name ?? "";

    for (const v of p.variants) {
      variantsSheet.addRow([
        p.importId,
        v.variantImportId,
        neutralizeSpreadsheetCell(p.title),
        opt1Name,
        v.option1 ?? "",
        opt2Name,
        v.option2 ?? "",
        opt3Name,
        v.option3 ?? "",
        neutralizeSpreadsheetCell(v.sku),
        neutralizeSpreadsheetCell(v.barcode),
        v.price,
        v.compareAtPrice ?? "",
        v.cost ?? "",
        v.shippingCost ?? "",
        v.additionalCost ?? "",
        v.weight ?? "",
        v.weightUnit,
        v.inventoryQuantity,
        v.inventoryPolicy,
        v.requiresShipping ? "TRUE" : "FALSE",
        v.taxable ? "TRUE" : "FALSE",
        v.imageImportId ?? "",
      ]);
    }

    for (const img of p.images) {
      imagesSheet.addRow([
        p.importId,
        img.imageImportId,
        img.position,
        img.sourceUrl,
        neutralizeSpreadsheetCell(img.altText),
      ]);
    }

    seoSheet.addRow([
      p.importId,
      p.handle,
      neutralizeSpreadsheetCell(p.seoTitle),
      neutralizeSpreadsheetCell(p.seoDescription),
    ]);
  }

  autoFitColumns(productsSheet, [20, 26, 36, 44, 20, 20, 20, 28, 12, 18, 24, 38, 16]);
  autoFitColumns(variantsSheet, [20, 20, 30, 14, 16, 14, 16, 14, 16, 18, 18, 12, 16, 12, 14, 14, 10, 14, 14, 14, 14, 10, 20]);
  autoFitColumns(imagesSheet, [20, 20, 10, 48, 32]);
  autoFitColumns(seoSheet, [20, 28, 42, 56]);

  const xlsxArrayBuffer = await workbook.xlsx.writeBuffer();
  const xlsxBuffer = Buffer.from(xlsxArrayBuffer);

  if (options.format === "XLSX") {
    const fileName = `merchmorph-catalog-${timestamp}.xlsx`;
    const filePath = await persistExportFile(shopId, fileName, xlsxBuffer);
    const record = await prisma.spreadsheetExport.create({
      data: {
        shopId,
        format: "XLSX",
        filterScope: options.scope,
        rowCount: products.length,
        fileName,
        filePath,
        manifestJson: stringifyJsonSafe({ productCount: products.length }),
      },
    });
    return {
      exportId: record.id,
      fileName,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: xlsxBuffer,
      rowCount: products.length,
    };
  }

  // ZIP bundle: XLSX + image assets + image-manifest.json
  const zip = new JSZip();
  zip.file("merchmorph-catalog.xlsx", xlsxBuffer);
  const assetsFolder = zip.folder("images");
  const manifest: Array<{
    import_id: string;
    image_import_id: string;
    position: number;
    source_url: string;
    alt_text: string;
    asset_path: string | null;
    downloaded: boolean;
  }> = [];

  for (const p of products) {
    for (const img of p.images) {
      let assetPath: string | null = null;
      let downloaded = false;
      try {
        await assertSafeRemoteUrl(img.sourceUrl);
        const res = await fetch(img.sourceUrl, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const bytes = Buffer.from(await res.arrayBuffer());
          if (bytes.byteLength > 0 && bytes.byteLength <= 10 * 1024 * 1024) {
            const ext = inferImageExt(res.headers.get("content-type"), img.sourceUrl);
            const filename = `${img.imageImportId}.${ext}`;
            assetsFolder?.file(filename, bytes);
            assetPath = `images/${filename}`;
            downloaded = true;
          }
        }
      } catch {
        // Record in manifest without failing ZIP generation
      }

      manifest.push({
        import_id: p.importId,
        image_import_id: img.imageImportId,
        position: img.position,
        source_url: img.sourceUrl,
        alt_text: img.altText,
        asset_path: assetPath,
        downloaded,
      });
    }
  }

  zip.file("image-manifest.json", JSON.stringify(manifest, null, 2));
  const zipBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const fileName = `merchmorph-bundle-${timestamp}.zip`;
  const filePath = await persistExportFile(shopId, fileName, zipBuffer);

  const record = await prisma.spreadsheetExport.create({
    data: {
      shopId,
      format: "ZIP",
      filterScope: options.scope,
      rowCount: products.length,
      fileName,
      filePath,
      manifestJson: stringifyJsonSafe({ productCount: products.length, images: manifest.length }),
    },
  });

  return {
    exportId: record.id,
    fileName,
    mimeType: "application/zip",
    buffer: zipBuffer,
    rowCount: products.length,
  };
}

function styleHeaderRow(row: ExcelJS.Row) {
  row.font = { bold: true, color: { argb: "FFFFFFFF" } };
  row.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF1F2937" },
  };
  row.alignment = { vertical: "middle" };
}

function autoFitColumns(sheet: ExcelJS.Worksheet, widths: number[]) {
  widths.forEach((w, idx) => {
    sheet.getColumn(idx + 1).width = w;
  });
}

function inferImageExt(contentType: string | null, url: string): string {
  if (contentType?.includes("png")) return "png";
  if (contentType?.includes("webp")) return "webp";
  if (contentType?.includes("gif")) return "gif";
  const match = url.match(/\.(png|jpe?g|webp|gif)(?:[?#]|$)/i);
  return match ? match[1].toLowerCase() : "jpg";
}

async function persistExportFile(shopId: string, fileName: string, buffer: Buffer): Promise<string> {
  const baseDir = process.env.STORAGE_DIR || "./storage";
  const dir = path.resolve(baseDir, "exports", shopId);
  await fs.mkdir(dir, { recursive: true });
  const fullPath = path.join(dir, path.basename(fileName));
  await fs.writeFile(fullPath, buffer);
  return fullPath;
}
