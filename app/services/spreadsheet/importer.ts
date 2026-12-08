import crypto from "node:crypto";
import ExcelJS from "exceljs";
import { prisma } from "~/db.server";
import { generateImportId, slugifyHandle } from "~/lib/ids";
import { parseJsonSafe, stringifyJsonSafe } from "~/lib/json";
import {
  containsDangerousFormula,
  sanitizeProductHtml,
  unescapeSpreadsheetText,
} from "~/lib/sanitize";
import { assertFeatureAllowed } from "~/services/billing/entitlements.server";
import { validateExternalUrlSyntax } from "~/services/extractor/urlSecurity";
import { roundMoney } from "~/services/pricing/calculator";
import { WORKSHEET_NAMES } from "./schema";

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

export interface ParsedChangeItem {
  id: string;
  productDraftId: string | null;
  variantDraftId: string | null;
  imageId: string | null;
  importId: string;
  variantImportId: string | null;
  imageImportId: string | null;
  entityType: "PRODUCT" | "VARIANT" | "IMAGE" | "SEO";
  changeType: "ADDED" | "MODIFIED" | "DELETED" | "UNCHANGED";
  field: string;
  originalValue: string | null;
  newValue: string | null;
  resolution: "PENDING" | "APPLY" | "IGNORE";
  productTitle?: string;
}

export interface UploadParseSummary {
  uploadId: string;
  filename: string;
  format: "XLSX" | "CSV";
  addedProducts: number;
  modifiedProducts: number;
  unchangedProducts: number;
  deletedEntities: number;
  totalChanges: number;
  errors: string[];
  warnings: string[];
  changes: ParsedChangeItem[];
}

function cellToString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object" && "text" in (val as Record<string, unknown>)) {
    return String((val as { text: unknown }).text ?? "");
  }
  if (typeof val === "object" && "result" in (val as Record<string, unknown>)) {
    return String((val as { result: unknown }).result ?? "");
  }
  return String(val);
}

function parseBool(val: string, fallback: boolean): boolean {
  const norm = val.trim().toLowerCase();
  if (!norm) return fallback;
  if (norm === "true" || norm === "1" || norm === "yes") return true;
  if (norm === "false" || norm === "0" || norm === "no") return false;
  return fallback;
}

function parseOptionalNum(val: string): number | null {
  const trimmed = val.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? roundMoney(num) : null;
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        if (text[i + 1] === "\n") i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

function sheetToObjects(sheet: ExcelJS.Worksheet): Array<Record<string, string>> {
  const headerRow = sheet.getRow(1);
  const headers: string[] = [];
  headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    headers[colNumber] = cellToString(cell.value).trim().toLowerCase();
  });

  const rows: Array<Record<string, string>> = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const obj: Record<string, string> = {};
    let hasValue = false;
    for (let c = 1; c < headers.length; c++) {
      const key = headers[c];
      if (!key) continue;
      const val = unescapeSpreadsheetText(cellToString(row.getCell(c).value).trim());
      if (val !== "") hasValue = true;
      obj[key] = val;
    }
    if (hasValue) rows.push(obj);
  });
  return rows;
}

export async function parseAndStageSpreadsheetUpload(
  shopId: string,
  file: { filename: string; buffer: Buffer },
): Promise<UploadParseSummary> {
  await assertFeatureAllowed(shopId, "spreadsheetReimport");

  if (!file.buffer || file.buffer.byteLength === 0) {
    throw new Error("Uploaded spreadsheet file is empty.");
  }
  if (file.buffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error("Uploaded spreadsheet exceeds maximum 25 MB limit.");
  }

  const lowerName = file.filename.toLowerCase();
  const format: "XLSX" | "CSV" = lowerName.endsWith(".csv")
    ? "CSV"
    : lowerName.endsWith(".xlsx")
      ? "XLSX"
      : (() => {
          throw new Error("Unsupported file type. Upload a valid .xlsx or .csv file.");
        })();

  const checksum = crypto.createHash("sha256").update(file.buffer).digest("hex");
  const errors: string[] = [];
  const warnings: string[] = [];

  type RowMap = Record<string, string>;
  let productRows: RowMap[] = [];
  let variantRows: RowMap[] = [];
  let imageRows: RowMap[] = [];
  let seoRows: RowMap[] = [];

  if (format === "XLSX") {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.buffer as unknown as ArrayBuffer);

    const pSheet = workbook.getWorksheet(WORKSHEET_NAMES.PRODUCTS);
    if (!pSheet) {
      throw new Error(`Missing required "${WORKSHEET_NAMES.PRODUCTS}" worksheet in XLSX file.`);
    }
    productRows = sheetToObjects(pSheet);
    if (!productRows.length) {
      throw new Error(`"${WORKSHEET_NAMES.PRODUCTS}" worksheet contains no data rows.`);
    }
    if (!("import_id" in productRows[0]) || !("title" in productRows[0])) {
      throw new Error(
        `"${WORKSHEET_NAMES.PRODUCTS}" worksheet must include "import_id" and "title" columns.`,
      );
    }

    const vSheet = workbook.getWorksheet(WORKSHEET_NAMES.VARIANTS);
    if (vSheet) variantRows = sheetToObjects(vSheet);

    const iSheet = workbook.getWorksheet(WORKSHEET_NAMES.IMAGES);
    if (iSheet) imageRows = sheetToObjects(iSheet);

    const sSheet = workbook.getWorksheet(WORKSHEET_NAMES.SEO);
    if (sSheet) seoRows = sheetToObjects(sSheet);
  } else {
    const rawCsv = file.buffer.toString("utf-8");
    const matrix = parseCsvRows(rawCsv);
    if (matrix.length < 2) {
      throw new Error("CSV file must include a header row and at least one product row.");
    }
    const headers = matrix[0].map((h) => h.trim().toLowerCase());
    if (!headers.includes("import_id") || !headers.includes("title")) {
      throw new Error('CSV file must include "import_id" and "title" columns.');
    }
    const records: RowMap[] = matrix.slice(1).map((cols) => {
      const obj: RowMap = {};
      headers.forEach((h, idx) => {
        obj[h] = unescapeSpreadsheetText((cols[idx] ?? "").trim());
      });
      return obj;
    });

    const seenProducts = new Set<string>();
    for (const r of records) {
      const key = r.import_id || r.handle || r.title;
      if (!seenProducts.has(key)) {
        seenProducts.add(key);
        productRows.push(r);
        seoRows.push(r);
      }
      if (r.variant_import_id || r.price !== undefined) {
        variantRows.push(r);
      }
      if (r.image_url) {
        imageRows.push(r);
      }
    }
  }

  // Formula injection protection check across all parsed cells
  const checkRowsForFormulas = (rows: RowMap[], sheetName: string) => {
    rows.forEach((row, idx) => {
      for (const [col, val] of Object.entries(row)) {
        if (containsDangerousFormula(val)) {
          errors.push(
            `Security error on ${sheetName} row ${idx + 2} (${col}): spreadsheet formulas starting with "=" or macro triggers are not permitted.`,
          );
        }
      }
    });
  };
  checkRowsForFormulas(productRows, "Products");
  checkRowsForFormulas(variantRows, "Variants");
  checkRowsForFormulas(imageRows, "Images");
  checkRowsForFormulas(seoRows, "SEO");

  // Load existing drafts for shop (strict tenant isolation)
  const existingDrafts = await prisma.productDraft.findMany({
    where: { shopId },
    include: {
      options: { orderBy: { position: "asc" } },
      variants: { orderBy: { position: "asc" } },
      images: { orderBy: { position: "asc" } },
    },
  });
  const byImportId = new Map(existingDrafts.map((d) => [d.importId, d]));

  interface StagedChangeInput {
    productDraftId: string | null;
    variantDraftId: string | null;
    imageId: string | null;
    importId: string;
    variantImportId: string | null;
    imageImportId: string | null;
    entityType: "PRODUCT" | "VARIANT" | "IMAGE" | "SEO";
    changeType: "ADDED" | "MODIFIED" | "DELETED" | "UNCHANGED";
    field: string;
    originalValue: string | null;
    newValue: string | null;
    productTitle?: string;
  }

  const changes: StagedChangeInput[] = [];
  let addedProducts = 0;
  let modifiedProducts = 0;
  let unchangedProducts = 0;
  let deletedEntities = 0;

  const seoByImportId = new Map<string, RowMap>();
  for (const s of seoRows) {
    if (s.import_id) seoByImportId.set(s.import_id, s);
  }

  const variantsByImportId = new Map<string, RowMap[]>();
  for (const v of variantRows) {
    const key = v.import_id || "";
    if (!variantsByImportId.has(key)) variantsByImportId.set(key, []);
    variantsByImportId.get(key)!.push(v);
  }

  const imagesByImportId = new Map<string, RowMap[]>();
  for (const img of imageRows) {
    const key = img.import_id || "";
    if (!imagesByImportId.has(key)) imagesByImportId.set(key, []);
    imagesByImportId.get(key)!.push(img);
  }

  for (let rowIdx = 0; rowIdx < productRows.length; rowIdx++) {
    const row = productRows[rowIdx];
    const rowImportId = row.import_id?.trim() || `NEW-${rowIdx + 1}`;
    const existing = byImportId.get(rowImportId);

    const title = row.title?.trim() || "";
    if (!title) {
      errors.push(`Products row ${rowIdx + 2} (${rowImportId}): title cannot be empty.`);
      continue;
    }

    const seoRow = seoByImportId.get(rowImportId);
    const pVariants = variantsByImportId.get(rowImportId) ?? [];
    const pImages = imagesByImportId.get(rowImportId) ?? [];

    // Validate image URLs
    for (const imgRow of pImages) {
      if (imgRow.image_url) {
        const urlCheck = validateExternalUrlSyntax(imgRow.image_url);
        if (!urlCheck.valid) {
          errors.push(
            `Images (${rowImportId}): invalid image URL "${imgRow.image_url}" — ${urlCheck.error}`,
          );
        }
      }
    }

    // Validate variant prices
    for (const vRow of pVariants) {
      if (vRow.price !== undefined && vRow.price !== "") {
        const parsed = Number(vRow.price);
        if (!Number.isFinite(parsed) || parsed < 0) {
          errors.push(
            `Variants (${rowImportId} / ${vRow.variant_import_id || "new"}): invalid price "${vRow.price}".`,
          );
        }
      }
    }

    if (!existing) {
      addedProducts += 1;
      changes.push({
        productDraftId: null,
        variantDraftId: null,
        imageId: null,
        importId: rowImportId,
        variantImportId: null,
        imageImportId: null,
        entityType: "PRODUCT",
        changeType: "ADDED",
        field: "product",
        originalValue: null,
        newValue: JSON.stringify({
          product: row,
          seo: seoRow ?? null,
          variants: pVariants,
          images: pImages,
        }),
        productTitle: title,
      });
      continue;
    }

    let productHasDiff = false;
    const pushDiff = (
      entityType: StagedChangeInput["entityType"],
      field: string,
      origVal: string,
      nextVal: string,
      ids?: { variantDraftId?: string; variantImportId?: string; imageId?: string; imageImportId?: string },
    ) => {
      if (origVal !== nextVal) {
        productHasDiff = true;
        changes.push({
          productDraftId: existing.id,
          variantDraftId: ids?.variantDraftId ?? null,
          imageId: ids?.imageId ?? null,
          importId: existing.importId,
          variantImportId: ids?.variantImportId ?? null,
          imageImportId: ids?.imageImportId ?? null,
          entityType,
          changeType: "MODIFIED",
          field,
          originalValue: origVal,
          newValue: nextVal,
          productTitle: title,
        });
      }
    };

    // Matched strictly by permanent import_id — even if title changed!
    pushDiff("PRODUCT", "title", existing.title, title);
    if (row.handle !== undefined) {
      pushDiff("PRODUCT", "handle", existing.handle, slugifyHandle(row.handle || title));
    }
    if (row.description_html !== undefined) {
      pushDiff(
        "PRODUCT",
        "descriptionHtml",
        existing.descriptionHtml,
        sanitizeProductHtml(row.description_html),
      );
    }
    if (row.vendor !== undefined) pushDiff("PRODUCT", "vendor", existing.vendor, row.vendor);
    if (row.product_type !== undefined) {
      pushDiff("PRODUCT", "productType", existing.productType, row.product_type);
    }
    if (row.category !== undefined) pushDiff("PRODUCT", "category", existing.category, row.category);
    if (row.tags !== undefined) {
      const origTags = parseJsonSafe<string[]>(existing.tagsJson, []).join(", ");
      const nextTags = row.tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
        .join(", ");
      pushDiff("PRODUCT", "tags", origTags, nextTags);
    }
    if (row.status !== undefined && ["DRAFT", "ACTIVE", "ARCHIVED"].includes(row.status.toUpperCase())) {
      pushDiff("PRODUCT", "status", existing.status, row.status.toUpperCase());
    }

    if (seoRow) {
      if (seoRow.seo_title !== undefined) {
        pushDiff("SEO", "seoTitle", existing.seoTitle, seoRow.seo_title.slice(0, 70));
      }
      if (seoRow.seo_description !== undefined) {
        pushDiff(
          "SEO",
          "seoDescription",
          existing.seoDescription,
          seoRow.seo_description.slice(0, 320),
        );
      }
    }

    // Match variants strictly by variant_import_id
    const seenVariantIds = new Set<string>();
    for (const vRow of pVariants) {
      const vId = vRow.variant_import_id?.trim() || "";
      const existingVar = vId
        ? existing.variants.find((ev) => ev.variantImportId === vId)
        : undefined;
      if (!existingVar) {
        productHasDiff = true;
        changes.push({
          productDraftId: existing.id,
          variantDraftId: null,
          imageId: null,
          importId: existing.importId,
          variantImportId: vId || generateImportId("VAR"),
          imageImportId: null,
          entityType: "VARIANT",
          changeType: "ADDED",
          field: "variant",
          originalValue: null,
          newValue: JSON.stringify(vRow),
          productTitle: title,
        });
        continue;
      }

      seenVariantIds.add(existingVar.id);
      if (vRow.price !== undefined && vRow.price !== "") {
        const nextPrice = roundMoney(Number(vRow.price));
        if (Number.isFinite(nextPrice)) {
          pushDiff("VARIANT", "price", existingVar.price.toFixed(2), nextPrice.toFixed(2), {
            variantDraftId: existingVar.id,
            variantImportId: existingVar.variantImportId,
          });
        }
      }
      if (vRow.compare_at_price !== undefined) {
        const nextComp = parseOptionalNum(vRow.compare_at_price);
        pushDiff(
          "VARIANT",
          "compareAtPrice",
          existingVar.compareAtPrice !== null ? existingVar.compareAtPrice.toFixed(2) : "",
          nextComp !== null ? nextComp.toFixed(2) : "",
          { variantDraftId: existingVar.id, variantImportId: existingVar.variantImportId },
        );
      }
      if (vRow.cost !== undefined) {
        const nextCost = parseOptionalNum(vRow.cost);
        pushDiff(
          "VARIANT",
          "cost",
          existingVar.cost !== null ? existingVar.cost.toFixed(2) : "",
          nextCost !== null ? nextCost.toFixed(2) : "",
          { variantDraftId: existingVar.id, variantImportId: existingVar.variantImportId },
        );
      }
      if (vRow.sku !== undefined) {
        pushDiff("VARIANT", "sku", existingVar.sku, vRow.sku, {
          variantDraftId: existingVar.id,
          variantImportId: existingVar.variantImportId,
        });
      }
      if (vRow.barcode !== undefined) {
        pushDiff("VARIANT", "barcode", existingVar.barcode, vRow.barcode, {
          variantDraftId: existingVar.id,
          variantImportId: existingVar.variantImportId,
        });
      }
      if (vRow.inventory_quantity !== undefined && vRow.inventory_quantity !== "") {
        const nextQty = Math.max(0, Math.trunc(Number(vRow.inventory_quantity) || 0));
        pushDiff(
          "VARIANT",
          "inventoryQuantity",
          String(existingVar.inventoryQuantity),
          String(nextQty),
          { variantDraftId: existingVar.id, variantImportId: existingVar.variantImportId },
        );
      }
      if (vRow.variant_image_import_id !== undefined) {
        pushDiff(
          "VARIANT",
          "imageImportId",
          existingVar.imageImportId ?? "",
          vRow.variant_image_import_id,
          { variantDraftId: existingVar.id, variantImportId: existingVar.variantImportId },
        );
      }
    }

    if (pVariants.length > 0) {
      for (const ev of existing.variants) {
        if (!seenVariantIds.has(ev.id)) {
          deletedEntities += 1;
          productHasDiff = true;
          changes.push({
            productDraftId: existing.id,
            variantDraftId: ev.id,
            imageId: null,
            importId: existing.importId,
            variantImportId: ev.variantImportId,
            imageImportId: null,
            entityType: "VARIANT",
            changeType: "DELETED",
            field: "variant",
            originalValue: `${ev.title} (${ev.sku || ev.variantImportId})`,
            newValue: null,
            productTitle: title,
          });
        }
      }
    }

    // Match images strictly by image_import_id
    const seenImageIds = new Set<string>();
    for (const imgRow of pImages) {
      const imgId = imgRow.image_import_id?.trim() || "";
      const existingImg = imgId
        ? existing.images.find((ei) => ei.imageImportId === imgId)
        : undefined;
      if (!existingImg) {
        productHasDiff = true;
        changes.push({
          productDraftId: existing.id,
          variantDraftId: null,
          imageId: null,
          importId: existing.importId,
          variantImportId: null,
          imageImportId: imgId || generateImportId("IMG"),
          entityType: "IMAGE",
          changeType: "ADDED",
          field: "image",
          originalValue: null,
          newValue: JSON.stringify(imgRow),
          productTitle: title,
        });
        continue;
      }

      seenImageIds.add(existingImg.id);
      if (imgRow.image_url !== undefined) {
        pushDiff("IMAGE", "sourceUrl", existingImg.sourceUrl, imgRow.image_url, {
          imageId: existingImg.id,
          imageImportId: existingImg.imageImportId,
        });
      }
      if (imgRow.alt_text !== undefined) {
        pushDiff("IMAGE", "altText", existingImg.altText, imgRow.alt_text, {
          imageId: existingImg.id,
          imageImportId: existingImg.imageImportId,
        });
      }
      if (imgRow.position !== undefined && imgRow.position !== "") {
        const nextPos = Math.max(1, Math.trunc(Number(imgRow.position) || existingImg.position));
        pushDiff("IMAGE", "position", String(existingImg.position), String(nextPos), {
          imageId: existingImg.id,
          imageImportId: existingImg.imageImportId,
        });
      }
    }

    if (pImages.length > 0 && format === "XLSX") {
      for (const ei of existing.images) {
        if (!seenImageIds.has(ei.id)) {
          deletedEntities += 1;
          productHasDiff = true;
          changes.push({
            productDraftId: existing.id,
            variantDraftId: null,
            imageId: ei.id,
            importId: existing.importId,
            variantImportId: null,
            imageImportId: ei.imageImportId,
            entityType: "IMAGE",
            changeType: "DELETED",
            field: "image",
            originalValue: ei.sourceUrl,
            newValue: null,
            productTitle: title,
          });
        }
      }
    }

    if (productHasDiff) {
      modifiedProducts += 1;
    } else {
      unchangedProducts += 1;
    }
  }

  const upload = await prisma.spreadsheetUpload.create({
    data: {
      shopId,
      filename: file.filename,
      format,
      fileSize: file.buffer.byteLength,
      checksum,
      status: errors.length > 0 ? "FAILED" : "PARSED",
      summaryJson: stringifyJsonSafe({
        addedProducts,
        modifiedProducts,
        unchangedProducts,
        deletedEntities,
      }),
      errorsJson: stringifyJsonSafe(errors),
      warningsJson: stringifyJsonSafe(warnings),
    },
  });

  const savedChanges: ParsedChangeItem[] = [];
  for (const ch of changes) {
    const created = await prisma.spreadsheetChange.create({
      data: {
        shopId,
        uploadId: upload.id,
        productDraftId: ch.productDraftId,
        variantDraftId: ch.variantDraftId,
        imageId: ch.imageId,
        importId: ch.importId,
        variantImportId: ch.variantImportId,
        imageImportId: ch.imageImportId,
        entityType: ch.entityType,
        changeType: ch.changeType,
        field: ch.field,
        originalValue: ch.originalValue,
        newValue: ch.newValue,
        resolution: "PENDING",
      },
    });
    savedChanges.push({
      id: created.id,
      productDraftId: created.productDraftId,
      variantDraftId: created.variantDraftId,
      imageId: created.imageId,
      importId: created.importId,
      variantImportId: created.variantImportId,
      imageImportId: created.imageImportId,
      entityType: created.entityType as ParsedChangeItem["entityType"],
      changeType: created.changeType as ParsedChangeItem["changeType"],
      field: created.field,
      originalValue: created.originalValue,
      newValue: created.newValue,
      resolution: created.resolution as ParsedChangeItem["resolution"],
      productTitle: ch.productTitle,
    });
  }

  return {
    uploadId: upload.id,
    filename: upload.filename,
    format,
    addedProducts,
    modifiedProducts,
    unchangedProducts,
    deletedEntities,
    totalChanges: savedChanges.length,
    errors,
    warnings,
    changes: savedChanges,
  };
}

export async function applySpreadsheetUploadChanges(
  shopId: string,
  uploadId: string,
  decision: {
    mode: "APPLY_ALL" | "APPLY_SELECTED" | "CANCEL";
    approvedChangeIds?: string[];
  },
): Promise<{ appliedCount: number; ignoredCount: number; touchedProductIds: string[] }> {
  const upload = await prisma.spreadsheetUpload.findFirst({
    where: { id: uploadId, shopId },
    include: { changes: true },
  });
  if (!upload) {
    throw new Error("Spreadsheet upload record not found for this shop.");
  }
  if (upload.status === "FAILED") {
    throw new Error("Cannot apply changes from a failed spreadsheet upload.");
  }

  if (decision.mode === "CANCEL") {
    await prisma.$transaction([
      prisma.spreadsheetChange.updateMany({
        where: { uploadId: upload.id, shopId },
        data: { resolution: "IGNORE" },
      }),
      prisma.spreadsheetUpload.update({
        where: { id: upload.id },
        data: { status: "CANCELLED" },
      }),
    ]);
    return { appliedCount: 0, ignoredCount: upload.changes.length, touchedProductIds: [] };
  }

  const approvedSet = new Set(decision.approvedChangeIds ?? []);
  const toApply =
    decision.mode === "APPLY_ALL"
      ? upload.changes
      : upload.changes.filter((c) => approvedSet.has(c.id));
  const toIgnore =
    decision.mode === "APPLY_ALL"
      ? []
      : upload.changes.filter((c) => !approvedSet.has(c.id));

  const touchedProductIds = new Set<string>();

  await prisma.$transaction(async (tx) => {
    for (const ch of toApply) {
      if (ch.changeType === "ADDED" && ch.entityType === "PRODUCT" && ch.newValue) {
        const bundle = JSON.parse(ch.newValue) as {
          product: Record<string, string>;
          seo: Record<string, string> | null;
          variants: Array<Record<string, string>>;
          images: Array<Record<string, string>>;
        };
        const p = bundle.product;
        const newImportId = ch.importId.startsWith("MM-PRD-")
          ? ch.importId
          : generateImportId("PRD");

        const created = await tx.productDraft.create({
          data: {
            shopId,
            importId: newImportId,
            title: p.title,
            descriptionHtml: sanitizeProductHtml(p.description_html ?? ""),
            vendor: p.vendor ?? "",
            productType: p.product_type ?? "",
            category: p.category ?? "",
            handle: slugifyHandle(p.handle || p.title),
            tagsJson: stringifyJsonSafe(
              (p.tags ?? "")
                .split(",")
                .map((t) => t.trim())
                .filter(Boolean),
            ),
            status: ["DRAFT", "ACTIVE", "ARCHIVED"].includes((p.status ?? "").toUpperCase())
              ? p.status.toUpperCase()
              : "DRAFT",
            workflowStatus: "READY_TO_IMPORT",
            extractionStatus: "COMPLETED",
            editingStatus: "EDITED",
            importStatus: "NOT_IMPORTED",
            seoTitle: (bundle.seo?.seo_title ?? p.seo_title ?? p.title).slice(0, 70),
            seoDescription: (bundle.seo?.seo_description ?? p.seo_description ?? "").slice(0, 320),
            sourceUrl: p.source_url || null,
            sourcePlatform: p.source_platform || "SPREADSHEET",
            editedAt: new Date(),
          },
        });
        touchedProductIds.add(created.id);

        for (let idx = 0; idx < bundle.images.length; idx++) {
          const img = bundle.images[idx];
          if (!img.image_url) continue;
          await tx.productImage.create({
            data: {
              shopId,
              productDraftId: created.id,
              imageImportId: img.image_import_id || generateImportId("IMG"),
              sourceUrl: img.image_url,
              altText: img.alt_text ?? p.title,
              position: Number(img.position) || idx + 1,
              status: "READY",
            },
          });
        }

        const vars = bundle.variants.length > 0 ? bundle.variants : [{}];
        for (let idx = 0; idx < vars.length; idx++) {
          const v = vars[idx];
          await tx.productVariantDraft.create({
            data: {
              shopId,
              productDraftId: created.id,
              variantImportId: v.variant_import_id || generateImportId("VAR"),
              title:
                [v.option1_value, v.option2_value, v.option3_value].filter(Boolean).join(" / ") ||
                "Default Title",
              option1: v.option1_value || null,
              option2: v.option2_value || null,
              option3: v.option3_value || null,
              sku: v.sku ?? "",
              barcode: v.barcode ?? "",
              price: roundMoney(Number(v.price) || 0),
              compareAtPrice: parseOptionalNum(v.compare_at_price ?? ""),
              cost: parseOptionalNum(v.cost ?? ""),
              weight: parseOptionalNum(v.weight ?? ""),
              weightUnit: v.weight_unit || "KILOGRAMS",
              inventoryQuantity: Math.max(0, Math.trunc(Number(v.inventory_quantity) || 0)),
              inventoryPolicy: v.inventory_policy || "DENY",
              requiresShipping: parseBool(v.requires_shipping ?? "", true),
              taxable: parseBool(v.taxable ?? "", true),
              imageImportId: v.variant_image_import_id || null,
              position: idx + 1,
            },
          });
        }
      } else if (ch.productDraftId) {
        touchedProductIds.add(ch.productDraftId);

        if ((ch.entityType === "PRODUCT" || ch.entityType === "SEO") && ch.changeType === "MODIFIED") {
          const val = ch.newValue ?? "";
          const fieldData: Record<string, unknown> = {
            editingStatus: "EDITED",
            workflowStatus: "READY_TO_IMPORT",
            editedAt: new Date(),
          };
          if (ch.field === "tags") {
            fieldData.tagsJson = stringifyJsonSafe(
              val
                .split(",")
                .map((t) => t.trim())
                .filter(Boolean),
            );
          } else {
            fieldData[ch.field] = val;
          }
          await tx.productDraft.updateMany({
            where: { id: ch.productDraftId, shopId },
            data: fieldData,
          });
        } else if (ch.entityType === "VARIANT") {
          if (ch.changeType === "MODIFIED" && ch.variantDraftId) {
            const val = ch.newValue ?? "";
            const vData: Record<string, unknown> = {};
            if (ch.field === "price") vData.price = roundMoney(Number(val) || 0);
            else if (ch.field === "compareAtPrice") vData.compareAtPrice = parseOptionalNum(val);
            else if (ch.field === "cost") vData.cost = parseOptionalNum(val);
            else if (ch.field === "inventoryQuantity") vData.inventoryQuantity = Math.trunc(Number(val) || 0);
            else if (ch.field === "imageImportId") vData.imageImportId = val || null;
            else vData[ch.field] = val;

            await tx.productVariantDraft.updateMany({
              where: { id: ch.variantDraftId, shopId },
              data: vData,
            });
          } else if (ch.changeType === "ADDED" && ch.newValue) {
            const v = JSON.parse(ch.newValue) as Record<string, string>;
            await tx.productVariantDraft.create({
              data: {
                shopId,
                productDraftId: ch.productDraftId,
                variantImportId: ch.variantImportId || generateImportId("VAR"),
                title:
                  [v.option1_value, v.option2_value, v.option3_value].filter(Boolean).join(" / ") ||
                  "Default Title",
                option1: v.option1_value || null,
                option2: v.option2_value || null,
                option3: v.option3_value || null,
                sku: v.sku ?? "",
                barcode: v.barcode ?? "",
                price: roundMoney(Number(v.price) || 0),
                compareAtPrice: parseOptionalNum(v.compare_at_price ?? ""),
                cost: parseOptionalNum(v.cost ?? ""),
                inventoryQuantity: Math.max(0, Math.trunc(Number(v.inventory_quantity) || 0)),
                imageImportId: v.variant_image_import_id || null,
                position: 99,
              },
            });
          } else if (ch.changeType === "DELETED" && ch.variantDraftId) {
            await tx.productVariantDraft.deleteMany({
              where: { id: ch.variantDraftId, shopId },
            });
          }
        } else if (ch.entityType === "IMAGE") {
          if (ch.changeType === "MODIFIED" && ch.imageId) {
            const val = ch.newValue ?? "";
            const iData: Record<string, unknown> = {};
            if (ch.field === "position") iData.position = Math.max(1, Math.trunc(Number(val) || 1));
            else iData[ch.field] = val;
            await tx.productImage.updateMany({
              where: { id: ch.imageId, shopId },
              data: iData,
            });
          } else if (ch.changeType === "ADDED" && ch.newValue) {
            const img = JSON.parse(ch.newValue) as Record<string, string>;
            if (img.image_url) {
              await tx.productImage.create({
                data: {
                  shopId,
                  productDraftId: ch.productDraftId,
                  imageImportId: ch.imageImportId || generateImportId("IMG"),
                  sourceUrl: img.image_url,
                  altText: img.alt_text ?? "",
                  position: Number(img.position) || 99,
                  status: "READY",
                },
              });
            }
          } else if (ch.changeType === "DELETED" && ch.imageId) {
            await tx.productImage.deleteMany({
              where: { id: ch.imageId, shopId },
            });
          }
        }
      }

      await tx.spreadsheetChange.update({
        where: { id: ch.id },
        data: { resolution: "APPLY" },
      });
    }

    for (const ch of toIgnore) {
      await tx.spreadsheetChange.update({
        where: { id: ch.id },
        data: { resolution: "IGNORE" },
      });
    }

    await tx.spreadsheetUpload.update({
      where: { id: upload.id },
      data: { status: "APPLIED", appliedAt: new Date() },
    });
  });

  return {
    appliedCount: toApply.length,
    ignoredCount: toIgnore.length,
    touchedProductIds: Array.from(touchedProductIds),
  };
}
