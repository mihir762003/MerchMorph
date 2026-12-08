import { prisma } from "~/db.server";
import { generateImportId, slugifyHandle } from "~/lib/ids";
import { parseJsonSafe, stringifyJsonSafe } from "~/lib/json";
import { sanitizeProductHtml } from "~/lib/sanitize";
import { applyPsychologicalRounding, roundMoney } from "~/services/pricing/calculator";

export interface ProductListFilters {
  search?: string;
  workflowStatus?: string;
  importStatus?: string;
  sourcePlatform?: string;
  vendor?: string;
  sortBy?: "createdAt" | "title" | "updatedAt";
  sortDir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

export async function listProductDrafts(shopId: string, filters: ProductListFilters = {}) {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 25));

  const where: Record<string, unknown> = { shopId };
  if (filters.workflowStatus && filters.workflowStatus !== "ALL") {
    where.workflowStatus = filters.workflowStatus;
  }
  if (filters.importStatus && filters.importStatus !== "ALL") {
    where.importStatus = filters.importStatus;
  }
  if (filters.sourcePlatform && filters.sourcePlatform !== "ALL") {
    where.sourcePlatform = filters.sourcePlatform;
  }
  if (filters.vendor && filters.vendor !== "ALL") {
    where.vendor = filters.vendor;
  }
  if (filters.search?.trim()) {
    const q = filters.search.trim();
    where.OR = [
      { title: { contains: q } },
      { importId: { contains: q } },
      { vendor: { contains: q } },
      { sourceDomain: { contains: q } },
      { handle: { contains: q } },
    ];
  }

  const orderByField = filters.sortBy ?? "createdAt";
  const orderByDir = filters.sortDir ?? "desc";

  const [total, items, matchingRows] = await Promise.all([
    prisma.productDraft.count({ where }),
    prisma.productDraft.findMany({
      where,
      include: {
        variants: { orderBy: { position: "asc" } },
        images: { orderBy: { position: "asc" } },
        options: { orderBy: { position: "asc" } },
      },
      orderBy: { [orderByField]: orderByDir },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.productDraft.findMany({
      where,
      select: { id: true },
      orderBy: { [orderByField]: orderByDir },
      take: 500,
    }),
  ]);

  return {
    items,
    matchingIds: matchingRows.map((r) => r.id),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

export async function getProductDraftById(shopId: string, id: string) {
  const product = await prisma.productDraft.findFirst({
    where: { id, shopId },
    include: {
      options: { orderBy: { position: "asc" } },
      variants: { orderBy: { position: "asc" } },
      images: { orderBy: { position: "asc" } },
      importHistory: { orderBy: { createdAt: "desc" }, take: 10 },
    },
  });
  if (!product) {
    throw new Error("Product draft not found for this shop.");
  }
  return product;
}

export interface ProductUpdateInput {
  title?: string;
  descriptionHtml?: string;
  vendor?: string;
  productType?: string;
  category?: string;
  handle?: string;
  tags?: string[];
  status?: "DRAFT" | "ACTIVE" | "ARCHIVED";
  workflowStatus?: string;
  seoTitle?: string;
  seoDescription?: string;
  collectionIds?: string[];
  trackInventory?: boolean;
  options?: Array<{
    name: string;
    position: number;
    values: string[];
  }>;
  variants?: Array<{
    id?: string;
    variantImportId?: string;
    title: string;
    option1?: string | null;
    option2?: string | null;
    option3?: string | null;
    sku?: string;
    barcode?: string;
    price: number;
    compareAtPrice?: number | null;
    cost?: number | null;
    shippingCost?: number | null;
    additionalCost?: number | null;
    weight?: number | null;
    weightUnit?: string;
    inventoryQuantity?: number;
    inventoryPolicy?: string;
    requiresShipping?: boolean;
    taxable?: boolean;
    imageImportId?: string | null;
    position?: number;
  }>;
  images?: Array<{
    id?: string;
    imageImportId?: string;
    sourceUrl: string;
    altText?: string;
    position?: number;
  }>;
}

export async function updateProductDraft(
  shopId: string,
  id: string,
  input: ProductUpdateInput,
) {
  const existing = await prisma.productDraft.findFirst({
    where: { id, shopId },
    include: { options: true, variants: true, images: true },
  });
  if (!existing) {
    throw new Error("Product draft not found for this shop.");
  }

  return prisma.$transaction(async (tx) => {
    await tx.productDraft.update({
      where: { id: existing.id },
      data: {
        title: input.title !== undefined ? input.title.trim() : existing.title,
        descriptionHtml:
          input.descriptionHtml !== undefined
            ? sanitizeProductHtml(input.descriptionHtml)
            : existing.descriptionHtml,
        vendor: input.vendor !== undefined ? input.vendor.trim() : existing.vendor,
        productType:
          input.productType !== undefined ? input.productType.trim() : existing.productType,
        category: input.category !== undefined ? input.category.trim() : existing.category,
        handle:
          input.handle !== undefined
            ? slugifyHandle(input.handle || input.title || existing.title)
            : existing.handle,
        tagsJson: input.tags !== undefined ? stringifyJsonSafe(input.tags) : existing.tagsJson,
        status: input.status ?? existing.status,
        workflowStatus: input.workflowStatus ?? "EDITING",
        editingStatus: "EDITED",
        editedAt: new Date(),
        seoTitle: input.seoTitle !== undefined ? input.seoTitle.slice(0, 70) : existing.seoTitle,
        seoDescription:
          input.seoDescription !== undefined
            ? input.seoDescription.slice(0, 320)
            : existing.seoDescription,
        collectionIdsJson:
          input.collectionIds !== undefined
            ? stringifyJsonSafe(input.collectionIds)
            : existing.collectionIdsJson,
        trackInventory: input.trackInventory ?? existing.trackInventory,
      },
    });

    if (input.options) {
      await tx.productOption.deleteMany({ where: { productDraftId: existing.id, shopId } });
      for (const opt of input.options.slice(0, 3)) {
        await tx.productOption.create({
          data: {
            shopId,
            productDraftId: existing.id,
            name: opt.name.trim(),
            position: opt.position,
            valuesJson: stringifyJsonSafe(opt.values),
          },
        });
      }
    }

    if (input.images) {
      const keepIds = new Set(
        input.images.map((img) => img.imageImportId).filter(Boolean) as string[],
      );
      await tx.productImage.deleteMany({
        where: {
          shopId,
          productDraftId: existing.id,
          imageImportId: { notIn: Array.from(keepIds) },
        },
      });

      for (let i = 0; i < input.images.length; i++) {
        const img = input.images[i];
        const imageImportId = img.imageImportId || generateImportId("IMG");
        const existingImg = existing.images.find((e) => e.imageImportId === imageImportId);
        if (existingImg) {
          await tx.productImage.update({
            where: { id: existingImg.id },
            data: {
              sourceUrl: img.sourceUrl.trim(),
              altText: (img.altText ?? "").trim(),
              position: img.position ?? i + 1,
            },
          });
        } else {
          await tx.productImage.create({
            data: {
              shopId,
              productDraftId: existing.id,
              imageImportId,
              sourceUrl: img.sourceUrl.trim(),
              altText: (img.altText ?? "").trim(),
              position: img.position ?? i + 1,
              status: "READY",
            },
          });
        }
      }
    }

    if (input.variants) {
      const keepVarIds = new Set(
        input.variants.map((v) => v.variantImportId).filter(Boolean) as string[],
      );
      await tx.productVariantDraft.deleteMany({
        where: {
          shopId,
          productDraftId: existing.id,
          variantImportId: { notIn: Array.from(keepVarIds) },
        },
      });

      for (let i = 0; i < input.variants.length; i++) {
        const v = input.variants[i];
        const variantImportId = v.variantImportId || generateImportId("VAR");
        const existingVar = existing.variants.find(
          (e) => e.variantImportId === variantImportId,
        );
        const data = {
          title: v.title || [v.option1, v.option2, v.option3].filter(Boolean).join(" / ") || "Default Title",
          option1: v.option1 ?? null,
          option2: v.option2 ?? null,
          option3: v.option3 ?? null,
          sku: (v.sku ?? "").trim(),
          barcode: (v.barcode ?? "").trim(),
          price: Math.max(0, roundMoney(Number(v.price) || 0)),
          compareAtPrice:
            v.compareAtPrice !== null && v.compareAtPrice !== undefined && v.compareAtPrice > 0
              ? roundMoney(Number(v.compareAtPrice))
              : null,
          cost:
            v.cost !== null && v.cost !== undefined && v.cost >= 0
              ? roundMoney(Number(v.cost))
              : null,
          shippingCost:
            v.shippingCost !== null && v.shippingCost !== undefined
              ? roundMoney(Number(v.shippingCost))
              : null,
          additionalCost:
            v.additionalCost !== null && v.additionalCost !== undefined
              ? roundMoney(Number(v.additionalCost))
              : null,
          weight: v.weight !== null && v.weight !== undefined ? Number(v.weight) : null,
          weightUnit: v.weightUnit ?? "KILOGRAMS",
          inventoryQuantity: Math.max(0, Math.trunc(Number(v.inventoryQuantity) || 0)),
          inventoryPolicy: v.inventoryPolicy ?? "DENY",
          requiresShipping: v.requiresShipping ?? true,
          taxable: v.taxable ?? true,
          imageImportId: v.imageImportId ?? null,
          position: v.position ?? i + 1,
        };

        if (existingVar) {
          await tx.productVariantDraft.update({
            where: { id: existingVar.id },
            data,
          });
        } else {
          await tx.productVariantDraft.create({
            data: {
              shopId,
              productDraftId: existing.id,
              variantImportId,
              ...data,
            },
          });
        }
      }
    }

    return tx.productDraft.findUniqueOrThrow({
      where: { id: existing.id },
      include: {
        options: { orderBy: { position: "asc" } },
        variants: { orderBy: { position: "asc" } },
        images: { orderBy: { position: "asc" } },
      },
    });
  });
}

export async function duplicateProductDraft(shopId: string, id: string) {
  const existing = await getProductDraftById(shopId, id);

  return prisma.$transaction(async (tx) => {
    const newDraft = await tx.productDraft.create({
      data: {
        shopId,
        importId: generateImportId("PRD"),
        sourceProductId: existing.sourceProductId,
        sourceUrl: existing.sourceUrl,
        sourcePlatform: existing.sourcePlatform,
        sourceDomain: existing.sourceDomain,
        title: `${existing.title} (Copy)`,
        descriptionHtml: existing.descriptionHtml,
        vendor: existing.vendor,
        productType: existing.productType,
        category: existing.category,
        handle: slugifyHandle(`${existing.handle}-copy`),
        tagsJson: existing.tagsJson,
        status: "DRAFT",
        workflowStatus: "EDITING",
        extractionStatus: existing.extractionStatus,
        editingStatus: "EDITED",
        importStatus: "NOT_IMPORTED",
        warningsJson: existing.warningsJson,
        seoTitle: existing.seoTitle,
        seoDescription: existing.seoDescription,
        collectionIdsJson: existing.collectionIdsJson,
        trackInventory: existing.trackInventory,
        editedAt: new Date(),
      },
    });

    for (const opt of existing.options) {
      await tx.productOption.create({
        data: {
          shopId,
          productDraftId: newDraft.id,
          name: opt.name,
          position: opt.position,
          valuesJson: opt.valuesJson,
        },
      });
    }

    const imgIdMap = new Map<string, string>();
    for (const img of existing.images) {
      const nextImgId = generateImportId("IMG");
      imgIdMap.set(img.imageImportId, nextImgId);
      await tx.productImage.create({
        data: {
          shopId,
          productDraftId: newDraft.id,
          imageImportId: nextImgId,
          sourceUrl: img.sourceUrl,
          storedPath: img.storedPath,
          altText: img.altText,
          position: img.position,
          status: "READY",
        },
      });
    }

    for (const v of existing.variants) {
      await tx.productVariantDraft.create({
        data: {
          shopId,
          productDraftId: newDraft.id,
          variantImportId: generateImportId("VAR"),
          title: v.title,
          option1: v.option1,
          option2: v.option2,
          option3: v.option3,
          sku: v.sku ? `${v.sku}-COPY` : "",
          barcode: v.barcode,
          price: v.price,
          compareAtPrice: v.compareAtPrice,
          cost: v.cost,
          shippingCost: v.shippingCost,
          additionalCost: v.additionalCost,
          weight: v.weight,
          weightUnit: v.weightUnit,
          inventoryQuantity: v.inventoryQuantity,
          inventoryPolicy: v.inventoryPolicy,
          requiresShipping: v.requiresShipping,
          taxable: v.taxable,
          imageImportId: v.imageImportId ? imgIdMap.get(v.imageImportId) ?? null : null,
          position: v.position,
        },
      });
    }

    return newDraft;
  });
}

export async function deleteProductDrafts(shopId: string, ids: string[]) {
  if (!ids.length) return { count: 0 };
  return prisma.productDraft.deleteMany({
    where: { shopId, id: { in: ids } },
  });
}

export type BulkOperation =
  | { type: "SET_TITLE_PREFIX_SUFFIX"; prefix?: string; suffix?: string }
  | { type: "CHANGE_VENDOR"; vendor: string }
  | { type: "CHANGE_PRODUCT_TYPE"; productType: string }
  | { type: "CHANGE_STATUS"; status: "DRAFT" | "ACTIVE" | "ARCHIVED" }
  | { type: "CHANGE_WORKFLOW_STATUS"; workflowStatus: string }
  | { type: "ADD_TAGS"; tags: string[] }
  | { type: "REMOVE_TAGS"; tags: string[] }
  | { type: "REPLACE_TAGS"; tags: string[] }
  | { type: "ASSIGN_COLLECTION"; collectionId: string }
  | { type: "PRICE_PERCENT_INCREASE"; percent: number; roundTo?: number | null }
  | { type: "PRICE_PERCENT_DECREASE"; percent: number; roundTo?: number | null }
  | { type: "PRICE_FIXED_INCREASE"; amount: number; roundTo?: number | null }
  | { type: "SET_PRICE"; price: number }
  | { type: "SET_COMPARE_AT_MULTIPLIER"; multiplier: number; roundTo?: number | null }
  | {
      type: "FIND_AND_REPLACE";
      find: string;
      replace: string;
      fields: Array<
        "title" | "descriptionHtml" | "vendor" | "productType" | "seoTitle" | "seoDescription" | "altText"
      >;
      caseSensitive?: boolean;
    }
  | { type: "UPDATE_SEO"; seoTitleTemplate?: string; seoDescriptionTemplate?: string }
  | { type: "UPDATE_IMAGE_ALT_TEXT"; altTextTemplate: string };

export interface BulkPreviewRow {
  productDraftId: string;
  importId: string;
  title: string;
  field: string;
  before: string;
  after: string;
}

export interface BulkUndoSnapshot {
  products: Array<{
    id: string;
    title: string;
    descriptionHtml: string;
    vendor: string;
    productType: string;
    tagsJson: string;
    status: string;
    workflowStatus: string;
    collectionIdsJson: string;
    seoTitle: string;
    seoDescription: string;
    variants: Array<{ id: string; price: number; compareAtPrice: number | null }>;
    images: Array<{ id: string; altText: string }>;
  }>;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceText(source: string, find: string, replace: string, caseSensitive: boolean): string {
  if (!find) return source;
  const regex = new RegExp(escapeRegExp(find), caseSensitive ? "g" : "gi");
  return source.replace(regex, replace);
}

export async function previewBulkOperation(
  shopId: string,
  productIds: string[],
  op: BulkOperation,
): Promise<BulkPreviewRow[]> {
  const drafts = await prisma.productDraft.findMany({
    where: { shopId, id: { in: productIds } },
    include: { variants: true, images: true },
  });

  const previews: BulkPreviewRow[] = [];

  for (const d of drafts) {
    switch (op.type) {
      case "SET_TITLE_PREFIX_SUFFIX": {
        const next = `${op.prefix ?? ""}${d.title}${op.suffix ?? ""}`.trim();
        if (next !== d.title) {
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "title",
            before: d.title,
            after: next,
          });
        }
        break;
      }
      case "CHANGE_VENDOR":
        if (d.vendor !== op.vendor) {
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "vendor",
            before: d.vendor,
            after: op.vendor,
          });
        }
        break;
      case "CHANGE_PRODUCT_TYPE":
        if (d.productType !== op.productType) {
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "productType",
            before: d.productType,
            after: op.productType,
          });
        }
        break;
      case "CHANGE_STATUS":
        if (d.status !== op.status) {
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "status",
            before: d.status,
            after: op.status,
          });
        }
        break;
      case "CHANGE_WORKFLOW_STATUS":
        if (d.workflowStatus !== op.workflowStatus) {
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "workflowStatus",
            before: d.workflowStatus,
            after: op.workflowStatus,
          });
        }
        break;
      case "ADD_TAGS":
      case "REMOVE_TAGS":
      case "REPLACE_TAGS": {
        const current = parseJsonSafe<string[]>(d.tagsJson, []);
        let next = [...current];
        if (op.type === "ADD_TAGS") {
          next = Array.from(new Set([...current, ...op.tags.map((t) => t.trim()).filter(Boolean)]));
        } else if (op.type === "REMOVE_TAGS") {
          const rm = new Set(op.tags.map((t) => t.trim().toLowerCase()));
          next = current.filter((t) => !rm.has(t.toLowerCase()));
        } else {
          next = op.tags.map((t) => t.trim()).filter(Boolean);
        }
        if (JSON.stringify(current) !== JSON.stringify(next)) {
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "tags",
            before: current.join(", "),
            after: next.join(", "),
          });
        }
        break;
      }
      case "ASSIGN_COLLECTION": {
        const cols = parseJsonSafe<string[]>(d.collectionIdsJson, []);
        if (!cols.includes(op.collectionId)) {
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "collections",
            before: cols.join(", "),
            after: [...cols, op.collectionId].join(", "),
          });
        }
        break;
      }
      case "PRICE_PERCENT_INCREASE":
      case "PRICE_PERCENT_DECREASE":
      case "PRICE_FIXED_INCREASE":
      case "SET_PRICE": {
        const v0 = d.variants[0];
        if (v0) {
          let nextPrice = v0.price;
          if (op.type === "PRICE_PERCENT_INCREASE") {
            nextPrice = applyPsychologicalRounding(v0.price * (1 + op.percent / 100), op.roundTo);
          } else if (op.type === "PRICE_PERCENT_DECREASE") {
            nextPrice = applyPsychologicalRounding(
              Math.max(0, v0.price * (1 - op.percent / 100)),
              op.roundTo,
            );
          } else if (op.type === "PRICE_FIXED_INCREASE") {
            nextPrice = applyPsychologicalRounding(Math.max(0, v0.price + op.amount), op.roundTo);
          } else {
            nextPrice = roundMoney(Math.max(0, op.price));
          }
          if (nextPrice !== v0.price) {
            previews.push({
              productDraftId: d.id,
              importId: d.importId,
              title: d.title,
              field: `price (${d.variants.length} variant${d.variants.length === 1 ? "" : "s"})`,
              before: v0.price.toFixed(2),
              after: nextPrice.toFixed(2),
            });
          }
        }
        break;
      }
      case "SET_COMPARE_AT_MULTIPLIER": {
        const v0 = d.variants[0];
        if (v0) {
          const nextCompare = applyPsychologicalRounding(v0.price * op.multiplier, op.roundTo);
          previews.push({
            productDraftId: d.id,
            importId: d.importId,
            title: d.title,
            field: "compareAtPrice",
            before: v0.compareAtPrice !== null ? v0.compareAtPrice.toFixed(2) : "",
            after: nextCompare.toFixed(2),
          });
        }
        break;
      }
      case "FIND_AND_REPLACE": {
        for (const field of op.fields) {
          if (field === "altText") {
            for (const img of d.images) {
              const after = replaceText(img.altText, op.find, op.replace, Boolean(op.caseSensitive));
              if (after !== img.altText) {
                previews.push({
                  productDraftId: d.id,
                  importId: d.importId,
                  title: d.title,
                  field: `image[${img.position}].altText`,
                  before: img.altText,
                  after,
                });
              }
            }
          } else {
            const before = d[field];
            const after = replaceText(before, op.find, op.replace, Boolean(op.caseSensitive));
            if (after !== before) {
              previews.push({
                productDraftId: d.id,
                importId: d.importId,
                title: d.title,
                field,
                before: before.slice(0, 120),
                after: after.slice(0, 120),
              });
            }
          }
        }
        break;
      }
      case "UPDATE_SEO": {
        if (op.seoTitleTemplate) {
          const after = op.seoTitleTemplate
            .replaceAll("{{title}}", d.title)
            .replaceAll("{{vendor}}", d.vendor)
            .slice(0, 70);
          if (after !== d.seoTitle) {
            previews.push({
              productDraftId: d.id,
              importId: d.importId,
              title: d.title,
              field: "seoTitle",
              before: d.seoTitle,
              after,
            });
          }
        }
        if (op.seoDescriptionTemplate) {
          const after = op.seoDescriptionTemplate
            .replaceAll("{{title}}", d.title)
            .replaceAll("{{vendor}}", d.vendor)
            .slice(0, 320);
          if (after !== d.seoDescription) {
            previews.push({
              productDraftId: d.id,
              importId: d.importId,
              title: d.title,
              field: "seoDescription",
              before: d.seoDescription,
              after,
            });
          }
        }
        break;
      }
      case "UPDATE_IMAGE_ALT_TEXT": {
        for (const img of d.images) {
          const after = op.altTextTemplate
            .replaceAll("{{title}}", d.title)
            .replaceAll("{{vendor}}", d.vendor)
            .replaceAll("{{index}}", String(img.position));
          if (after !== img.altText) {
            previews.push({
              productDraftId: d.id,
              importId: d.importId,
              title: d.title,
              field: `image[${img.position}].altText`,
              before: img.altText,
              after,
            });
          }
        }
        break;
      }
    }
  }

  return previews;
}

export async function applyBulkOperation(
  shopId: string,
  productIds: string[],
  op: BulkOperation,
): Promise<{ updatedCount: number; undoSnapshot: BulkUndoSnapshot }> {
  const drafts = await prisma.productDraft.findMany({
    where: { shopId, id: { in: productIds } },
    include: { variants: true, images: true },
  });

  const undoSnapshot: BulkUndoSnapshot = {
    products: drafts.map((d) => ({
      id: d.id,
      title: d.title,
      descriptionHtml: d.descriptionHtml,
      vendor: d.vendor,
      productType: d.productType,
      tagsJson: d.tagsJson,
      status: d.status,
      workflowStatus: d.workflowStatus,
      collectionIdsJson: d.collectionIdsJson,
      seoTitle: d.seoTitle,
      seoDescription: d.seoDescription,
      variants: d.variants.map((v) => ({
        id: v.id,
        price: v.price,
        compareAtPrice: v.compareAtPrice,
      })),
      images: d.images.map((img) => ({ id: img.id, altText: img.altText })),
    })),
  };

  let updatedCount = 0;

  await prisma.$transaction(async (tx) => {
    for (const d of drafts) {
      let touched = false;
      const now = new Date();

      switch (op.type) {
        case "SET_TITLE_PREFIX_SUFFIX": {
          const next = `${op.prefix ?? ""}${d.title}${op.suffix ?? ""}`.trim();
          if (next !== d.title) {
            await tx.productDraft.update({
              where: { id: d.id },
              data: { title: next, editingStatus: "EDITED", editedAt: now },
            });
            touched = true;
          }
          break;
        }
        case "CHANGE_VENDOR":
          await tx.productDraft.update({
            where: { id: d.id },
            data: { vendor: op.vendor.trim(), editingStatus: "EDITED", editedAt: now },
          });
          touched = true;
          break;
        case "CHANGE_PRODUCT_TYPE":
          await tx.productDraft.update({
            where: { id: d.id },
            data: { productType: op.productType.trim(), editingStatus: "EDITED", editedAt: now },
          });
          touched = true;
          break;
        case "CHANGE_STATUS":
          await tx.productDraft.update({
            where: { id: d.id },
            data: { status: op.status, editingStatus: "EDITED", editedAt: now },
          });
          touched = true;
          break;
        case "CHANGE_WORKFLOW_STATUS":
          await tx.productDraft.update({
            where: { id: d.id },
            data: { workflowStatus: op.workflowStatus, editingStatus: "EDITED", editedAt: now },
          });
          touched = true;
          break;
        case "ADD_TAGS":
        case "REMOVE_TAGS":
        case "REPLACE_TAGS": {
          const current = parseJsonSafe<string[]>(d.tagsJson, []);
          let next = [...current];
          if (op.type === "ADD_TAGS") {
            next = Array.from(
              new Set([...current, ...op.tags.map((t) => t.trim()).filter(Boolean)]),
            );
          } else if (op.type === "REMOVE_TAGS") {
            const rm = new Set(op.tags.map((t) => t.trim().toLowerCase()));
            next = current.filter((t) => !rm.has(t.toLowerCase()));
          } else {
            next = op.tags.map((t) => t.trim()).filter(Boolean);
          }
          await tx.productDraft.update({
            where: { id: d.id },
            data: {
              tagsJson: stringifyJsonSafe(next),
              editingStatus: "EDITED",
              editedAt: now,
            },
          });
          touched = true;
          break;
        }
        case "ASSIGN_COLLECTION": {
          const cols = parseJsonSafe<string[]>(d.collectionIdsJson, []);
          if (!cols.includes(op.collectionId)) {
            await tx.productDraft.update({
              where: { id: d.id },
              data: {
                collectionIdsJson: stringifyJsonSafe([...cols, op.collectionId]),
                editingStatus: "EDITED",
                editedAt: now,
              },
            });
            touched = true;
          }
          break;
        }
        case "PRICE_PERCENT_INCREASE":
        case "PRICE_PERCENT_DECREASE":
        case "PRICE_FIXED_INCREASE":
        case "SET_PRICE": {
          for (const v of d.variants) {
            let nextPrice = v.price;
            if (op.type === "PRICE_PERCENT_INCREASE") {
              nextPrice = applyPsychologicalRounding(v.price * (1 + op.percent / 100), op.roundTo);
            } else if (op.type === "PRICE_PERCENT_DECREASE") {
              nextPrice = applyPsychologicalRounding(
                Math.max(0, v.price * (1 - op.percent / 100)),
                op.roundTo,
              );
            } else if (op.type === "PRICE_FIXED_INCREASE") {
              nextPrice = applyPsychologicalRounding(Math.max(0, v.price + op.amount), op.roundTo);
            } else {
              nextPrice = roundMoney(Math.max(0, op.price));
            }
            await tx.productVariantDraft.update({
              where: { id: v.id },
              data: { price: nextPrice },
            });
          }
          await tx.productDraft.update({
            where: { id: d.id },
            data: { editingStatus: "EDITED", editedAt: now },
          });
          touched = true;
          break;
        }
        case "SET_COMPARE_AT_MULTIPLIER": {
          for (const v of d.variants) {
            const nextCompare = applyPsychologicalRounding(v.price * op.multiplier, op.roundTo);
            await tx.productVariantDraft.update({
              where: { id: v.id },
              data: { compareAtPrice: nextCompare },
            });
          }
          await tx.productDraft.update({
            where: { id: d.id },
            data: { editingStatus: "EDITED", editedAt: now },
          });
          touched = true;
          break;
        }
        case "FIND_AND_REPLACE": {
          const updates: Record<string, unknown> = {};
          for (const field of op.fields) {
            if (field === "altText") {
              for (const img of d.images) {
                const after = replaceText(
                  img.altText,
                  op.find,
                  op.replace,
                  Boolean(op.caseSensitive),
                );
                if (after !== img.altText) {
                  await tx.productImage.update({ where: { id: img.id }, data: { altText: after } });
                  touched = true;
                }
              }
            } else {
              const rawAfter = replaceText(
                d[field],
                op.find,
                op.replace,
                Boolean(op.caseSensitive),
              );
              const after = field === "descriptionHtml" ? sanitizeProductHtml(rawAfter) : rawAfter;
              if (after !== d[field]) {
                updates[field] = after;
              }
            }
          }
          if (Object.keys(updates).length > 0) {
            await tx.productDraft.update({
              where: { id: d.id },
              data: { ...updates, editingStatus: "EDITED", editedAt: now },
            });
            touched = true;
          }
          break;
        }
        case "UPDATE_SEO": {
          const updates: Record<string, unknown> = {};
          if (op.seoTitleTemplate) {
            updates.seoTitle = op.seoTitleTemplate
              .replaceAll("{{title}}", d.title)
              .replaceAll("{{vendor}}", d.vendor)
              .slice(0, 70);
          }
          if (op.seoDescriptionTemplate) {
            updates.seoDescription = op.seoDescriptionTemplate
              .replaceAll("{{title}}", d.title)
              .replaceAll("{{vendor}}", d.vendor)
              .slice(0, 320);
          }
          if (Object.keys(updates).length > 0) {
            await tx.productDraft.update({
              where: { id: d.id },
              data: { ...updates, editingStatus: "EDITED", editedAt: now },
            });
            touched = true;
          }
          break;
        }
        case "UPDATE_IMAGE_ALT_TEXT": {
          for (const img of d.images) {
            const after = op.altTextTemplate
              .replaceAll("{{title}}", d.title)
              .replaceAll("{{vendor}}", d.vendor)
              .replaceAll("{{index}}", String(img.position));
            await tx.productImage.update({ where: { id: img.id }, data: { altText: after } });
            touched = true;
          }
          break;
        }
      }

      if (touched) updatedCount += 1;
    }
  });

  return { updatedCount, undoSnapshot };
}

export async function restoreBulkUndoSnapshot(shopId: string, snapshot: BulkUndoSnapshot) {
  await prisma.$transaction(async (tx) => {
    for (const p of snapshot.products) {
      const owned = await tx.productDraft.findFirst({ where: { id: p.id, shopId } });
      if (!owned) continue;

      await tx.productDraft.update({
        where: { id: p.id },
        data: {
          title: p.title,
          descriptionHtml: p.descriptionHtml,
          vendor: p.vendor,
          productType: p.productType,
          tagsJson: p.tagsJson,
          status: p.status,
          workflowStatus: p.workflowStatus,
          collectionIdsJson: p.collectionIdsJson,
          seoTitle: p.seoTitle,
          seoDescription: p.seoDescription,
        },
      });
      for (const v of p.variants) {
        await tx.productVariantDraft.updateMany({
          where: { id: v.id, shopId },
          data: { price: v.price, compareAtPrice: v.compareAtPrice },
        });
      }
      for (const img of p.images) {
        await tx.productImage.updateMany({
          where: { id: img.id, shopId },
          data: { altText: img.altText },
        });
      }
    }
  });
}
