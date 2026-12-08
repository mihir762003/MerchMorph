import { prisma } from "~/db.server";
import { slugifyHandle } from "~/lib/ids";
import { parseJsonSafe } from "~/lib/json";
import type { AdminGraphqlClient } from "~/lib/tenant.server";
import { assertAndConsumeUsage } from "~/services/billing/entitlements.server";

const PRODUCT_SET_MUTATION = `#graphql
  mutation MerchMorphProductSet($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(input: $input, synchronous: $synchronous) {
      product {
        id
        handle
        status
        variants(first: 100) {
          nodes {
            id
            sku
            title
            inventoryItem {
              id
            }
          }
        }
        media(first: 50) {
          nodes {
            id
            status
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const INVENTORY_SET_QUANTITIES_MUTATION = `#graphql
  mutation MerchMorphInventorySet($input: InventorySetQuantitiesInput!) {
    inventorySetQuantities(input: $input) {
      inventoryAdjustmentGroup {
        reason
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const PUBLICATIONS_QUERY = `#graphql
  query MerchMorphPublications {
    publications(first: 25) {
      nodes {
        id
        name
      }
    }
  }
`;

const PUBLISHABLE_PUBLISH_MUTATION = `#graphql
  mutation MerchMorphPublishProduct($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      publishable {
        publicationCount
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const INVENTORY_ACTIVATE_MUTATION = `#graphql
  mutation MerchMorphInventoryActivate($inventoryItemId: ID!, $locationId: ID!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) {
      inventoryLevel {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PRIMARY_LOCATION_QUERY = `#graphql
  query MerchMorphPrimaryLocation {
    locations(first: 25, includeInactive: false) {
      nodes {
        id
        name
        isActive
        isPrimary
        fulfillsOnlineOrders
        shipsInventory
      }
    }
  }
`;

export interface ShopifyLocationNode {
  id: string;
  name: string;
  isActive?: boolean;
  isPrimary?: boolean;
  fulfillsOnlineOrders?: boolean;
  shipsInventory?: boolean;
}

export function selectPrimaryFulfillmentLocation(nodes: ShopifyLocationNode[]): ShopifyLocationNode | null {
  if (!nodes || nodes.length === 0) return null;
  const active = nodes.filter((n) => n.isActive !== false);
  const pool = active.length > 0 ? active : nodes;
  return (
    pool.find((l) => l.isPrimary && l.shipsInventory) ||
    pool.find((l) => l.shipsInventory && l.fulfillsOnlineOrders) ||
    pool.find((l) => l.isPrimary) ||
    pool.find((l) => l.shipsInventory) ||
    pool.find((l) => l.fulfillsOnlineOrders) ||
    pool[0]
  );
}

const COLLECTIONS_QUERY = `#graphql
  query MerchMorphCollections($first: Int!) {
    collections(first: $first) {
      nodes {
        id
        title
        handle
      }
    }
  }
`;

const FIND_COLLECTIONS_QUERY = `#graphql
  query MerchMorphFindCollections($first: Int!, $query: String!) {
    collections(first: $first, query: $query) {
      nodes {
        id
        title
        handle
        ruleSet {
          appliedDisjunctively
        }
      }
    }
  }
`;

const COLLECTION_CREATE_MUTATION = `#graphql
  mutation MerchMorphCollectionCreate($input: CollectionInput!) {
    collectionCreate(input: $input) {
      collection {
        id
        title
        handle
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const COLLECTION_UPDATE_MUTATION = `#graphql
  mutation MerchMorphCollectionUpdate($input: CollectionInput!) {
    collectionUpdate(input: $input) {
      collection {
        id
        title
        handle
      }
      userErrors {
        field
        message
      }
    }
  }
`;

interface GraphqlResponsePayload<T> {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
  extensions?: {
    cost?: {
      requestedQueryCost?: number;
      actualQueryCost?: number;
      throttleStatus?: {
        maximumAvailable: number;
        currentlyAvailable: number;
        restoreRate: number;
      };
    };
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function executeShopifyGraphqlWithRetry<T>(
  admin: AdminGraphqlClient,
  query: string,
  variables?: Record<string, unknown>,
  maxAttempts = 4,
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    const response = await admin.graphql(query, variables ? { variables } : undefined);

    if (response.status === 429 && attempt < maxAttempts) {
      const retryAfter = Number(response.headers.get("Retry-After") || "2");
      await sleep(Math.max(1000, retryAfter * 1000) * attempt);
      continue;
    }

    const json = (await response.json()) as GraphqlResponsePayload<T>;
    const isThrottled = json.errors?.some(
      (e) => e.extensions?.code === "THROTTLED" || e.message.toLowerCase().includes("throttled"),
    );

    if (isThrottled && attempt < maxAttempts) {
      const throttle = json.extensions?.cost?.throttleStatus;
      const waitMs = throttle
        ? Math.ceil((100 / Math.max(1, throttle.restoreRate)) * 1000)
        : 1000 * Math.pow(2, attempt);
      await sleep(Math.min(10000, waitMs));
      continue;
    }

    if (json.errors && json.errors.length > 0) {
      throw new Error(`Shopify GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
    }

    // Proactive leaky-bucket backoff if remaining points are low
    const remaining = json.extensions?.cost?.throttleStatus?.currentlyAvailable;
    if (typeof remaining === "number" && remaining < 150) {
      await sleep(800);
    }

    if (!json.data) {
      throw new Error("Shopify GraphQL returned empty data.");
    }
    return json.data;
  }
}

export async function publishResourceToAllChannels(
  admin: AdminGraphqlClient,
  resourceId: string,
): Promise<string | null> {
  try {
    const pubData = await executeShopifyGraphqlWithRetry<{
      publications: { nodes: Array<{ id: string; name: string }> };
    }>(admin, PUBLICATIONS_QUERY);
    const pubNodes = pubData.publications?.nodes ?? [];
    if (pubNodes.length === 0) return null;

    const pubResult = await executeShopifyGraphqlWithRetry<{
      publishablePublish: {
        userErrors: Array<{ field: string[] | null; message: string }>;
      };
    }>(admin, PUBLISHABLE_PUBLISH_MUTATION, {
      id: resourceId,
      input: pubNodes.map((p) => ({ publicationId: p.id })),
    });
    const pubErrors = pubResult.publishablePublish?.userErrors ?? [];
    if (pubErrors.length > 0) {
      return `Sales channel publish note: ${pubErrors.map((e) => e.message).join("; ")}`;
    }
    return null;
  } catch (pubErr) {
    return `Sales channel publishing requires read_publications & write_publications scope approval: ${(pubErr as Error).message}`;
  }
}

export async function ensureShopifyCollection(
  admin: AdminGraphqlClient,
  params: {
    title: string;
    descriptionHtml?: string;
    handle?: string;
    imageUrl?: string | null;
    seoTitle?: string;
    seoDescription?: string;
    updateExisting?: boolean;
  },
): Promise<{ id: string; title: string; handle: string; created: boolean }> {
  const cleanTitle = params.title.trim() || "Imported Collection";
  const targetHandle = slugifyHandle(params.handle?.trim() || cleanTitle);
  const safeImageUrl =
    params.imageUrl && /^https?:\/\//i.test(params.imageUrl.trim())
      ? params.imageUrl.trim()
      : null;
  const cleanSeoTitle = params.seoTitle?.trim().slice(0, 70) || "";
  const cleanSeoDesc = params.seoDescription?.trim().slice(0, 320) || "";
  const seoInput =
    cleanSeoTitle || cleanSeoDesc
      ? {
          ...(cleanSeoTitle ? { title: cleanSeoTitle } : {}),
          ...(cleanSeoDesc ? { description: cleanSeoDesc } : {}),
        }
      : undefined;

  const hasCustomUpdates = Boolean(
    params.descriptionHtml?.trim() ||
      safeImageUrl ||
      seoInput ||
      params.handle?.trim(),
  );

  // Look up existing manual collection matching handle or title so we don't duplicate
  let existingMatch: { id: string; title: string; handle: string } | null = null;
  try {
    const existingData = await executeShopifyGraphqlWithRetry<{
      collections: {
        nodes: Array<{
          id: string;
          title: string;
          handle: string;
          ruleSet?: { appliedDisjunctively?: boolean } | null;
        }>;
      };
    }>(admin, FIND_COLLECTIONS_QUERY, {
      first: 25,
      query: `title:'${cleanTitle.replace(/'/g, "\\'")}' OR handle:${targetHandle}`,
    });

    const match = (existingData.collections?.nodes ?? []).find(
      (c) =>
        !c.ruleSet &&
        (c.handle.toLowerCase() === targetHandle.toLowerCase() ||
          c.title.trim().toLowerCase() === cleanTitle.toLowerCase()),
    );
    if (match) {
      existingMatch = { id: match.id, title: match.title, handle: match.handle };
    }
  } catch {
    // Proceed to collectionCreate if lookup query is restricted or empty
  }

  if (existingMatch) {
    if (params.updateExisting !== false && hasCustomUpdates) {
      const updateInput: Record<string, unknown> = {
        id: existingMatch.id,
        title: cleanTitle,
        ...(params.handle?.trim() ? { handle: targetHandle } : {}),
        ...(params.descriptionHtml?.trim() ? { descriptionHtml: params.descriptionHtml } : {}),
        ...(safeImageUrl ? { image: { src: safeImageUrl, altText: cleanTitle } } : {}),
        ...(seoInput ? { seo: seoInput } : {}),
      };
      const updatedRes = await executeShopifyGraphqlWithRetry<{
        collectionUpdate: {
          collection: { id: string; title: string; handle: string } | null;
          userErrors: Array<{ field: string[] | null; message: string }>;
        };
      }>(admin, COLLECTION_UPDATE_MUTATION, { input: updateInput });
      const errs = updatedRes.collectionUpdate?.userErrors ?? [];
      if (errs.length > 0) {
        throw new Error(
          `Shopify collection update failed: ${errs.map((e) => e.message).join("; ")}`,
        );
      }
      if (updatedRes.collectionUpdate?.collection) {
        await publishResourceToAllChannels(admin, updatedRes.collectionUpdate.collection.id);
        return { ...updatedRes.collectionUpdate.collection, created: false };
      }
    }
    return { ...existingMatch, created: false };
  }

  const input: Record<string, unknown> = {
    title: cleanTitle,
    handle: targetHandle,
    ...(params.descriptionHtml?.trim() ? { descriptionHtml: params.descriptionHtml } : {}),
    ...(safeImageUrl ? { image: { src: safeImageUrl, altText: cleanTitle } } : {}),
    ...(seoInput ? { seo: seoInput } : {}),
  };

  const createdRes = await executeShopifyGraphqlWithRetry<{
    collectionCreate: {
      collection: { id: string; title: string; handle: string } | null;
      userErrors: Array<{ field: string[] | null; message: string }>;
    };
  }>(admin, COLLECTION_CREATE_MUTATION, { input });

  const errs = createdRes.collectionCreate?.userErrors ?? [];
  if (errs.length > 0 || !createdRes.collectionCreate?.collection) {
    throw new Error(
      `Shopify collection creation failed: ${errs.map((e) => e.message).join("; ") || "Unknown error"}`,
    );
  }

  const created = createdRes.collectionCreate.collection;
  await publishResourceToAllChannels(admin, created.id);
  return { ...created, created: true };
}

export async function fetchShopCollections(admin: AdminGraphqlClient | null) {
  if (!admin) return [];
  try {
    const data = await executeShopifyGraphqlWithRetry<{
      collections: { nodes: Array<{ id: string; title: string; handle: string }> };
    }>(admin, COLLECTIONS_QUERY, { first: 50 });
    return data.collections.nodes;
  } catch {
    return [];
  }
}

function mapWeightUnit(unit: string): "KILOGRAMS" | "GRAMS" | "POUNDS" | "OUNCES" {
  const upper = unit.toUpperCase();
  if (upper === "GRAMS" || upper === "G") return "GRAMS";
  if (upper === "POUNDS" || upper === "LB") return "POUNDS";
  if (upper === "OUNCES" || upper === "OZ") return "OUNCES";
  return "KILOGRAMS";
}

export interface ShopifyImportResult {
  productDraftId: string;
  shopifyProductId: string;
  shopifyHandle: string;
  variantsCreated: number;
  imagesUploaded: number;
  durationMs: number;
}

export async function importProductDraftToShopify(params: {
  shopId: string;
  productDraftId: string;
  admin: AdminGraphqlClient | null;
  batchId?: string;
}): Promise<ShopifyImportResult> {
  const startMs = Date.now();
  const { shopId, productDraftId, admin, batchId } = params;

  const draft = await prisma.productDraft.findFirst({
    where: { id: productDraftId, shopId },
    include: {
      options: { orderBy: { position: "asc" } },
      variants: { orderBy: { position: "asc" } },
      images: { orderBy: { position: "asc" } },
    },
  });

  if (!draft) {
    throw new Error("Product draft not found for this shop.");
  }

  if (!admin) {
    throw new Error(
      "Live Shopify store connection is not configured yet. Set SHOPIFY_API_KEY, SHOPIFY_API_SECRET, and install the app on a Shopify store to push products live.",
    );
  }

  // Only consume quota when creating a new Shopify product (retries/updates don't double-charge)
  if (!draft.shopifyProductId) {
    await assertAndConsumeUsage(shopId, "productsImported", 1);
  }

  await prisma.productDraft.update({
    where: { id: draft.id },
    data: { importStatus: "IMPORTING", workflowStatus: "IMPORTING", lastError: null },
  });

  try {
    let primaryLocationId: string | null = null;
    if (draft.trackInventory) {
      const locData = await executeShopifyGraphqlWithRetry<{
        locations: { nodes: ShopifyLocationNode[] };
      }>(admin, PRIMARY_LOCATION_QUERY);
      primaryLocationId = selectPrimaryFulfillmentLocation(locData.locations.nodes ?? [])?.id ?? null;
    }

    const tags = parseJsonSafe<string[]>(draft.tagsJson, []);
    const collectionIds = parseJsonSafe<string[]>(draft.collectionIdsJson, []).filter((id) =>
      id.startsWith("gid://shopify/Collection/"),
    );

    const imageByImportId = new Map(draft.images.map((img) => [img.imageImportId, img]));
    const files = draft.images.map((img) => ({
      originalSource: img.sourceUrl,
      alt: img.altText || draft.title,
      contentType: "IMAGE",
    }));

    // Build Shopify ProductOptionSetInput (max 3 options)
    let productOptions: Array<{ name: string; values: Array<{ name: string }> }> = [];
    if (draft.options.length > 0) {
      productOptions = draft.options.slice(0, 3).map((opt) => {
        const values = parseJsonSafe<string[]>(opt.valuesJson, []);
        return {
          name: opt.name,
          values: (values.length > 0 ? values : ["Default"]).map((v) => ({ name: v })),
        };
      });
    } else if (draft.variants.length > 1) {
      const uniqueTitles = Array.from(new Set(draft.variants.map((v) => v.option1 || v.title)));
      productOptions = [
        {
          name: "Option",
          values: uniqueTitles.map((name) => ({ name })),
        },
      ];
    } else {
      productOptions = [
        {
          name: "Title",
          values: [{ name: draft.variants[0]?.option1 || "Default Title" }],
        },
      ];
    }

    const variantsToUse =
      draft.variants.length > 0
        ? draft.variants
        : [
            {
              id: "default",
              variantImportId: "DEFAULT",
              title: "Default Title",
              option1: "Default Title",
              option2: null,
              option3: null,
              sku: "",
              barcode: "",
              price: 0,
              compareAtPrice: null,
              cost: null,
              weight: null,
              weightUnit: "KILOGRAMS",
              inventoryQuantity: 0,
              inventoryPolicy: "DENY",
              taxable: true,
              imageImportId: null,
              shopifyVariantId: null,
            },
          ];

    const variantsInput = variantsToUse.map((v) => {
      const optionValues: Array<{ optionName: string; name: string }> = [];
      const optVals = [v.option1, v.option2, v.option3];
      productOptions.forEach((opt, idx) => {
        const val = optVals[idx] || opt.values[0]?.name || "Default Title";
        optionValues.push({ optionName: opt.name, name: val });
      });

      const linkedImg = v.imageImportId ? imageByImportId.get(v.imageImportId) : undefined;

      const variantObj: Record<string, unknown> = {
        ...(v.shopifyVariantId ? { id: v.shopifyVariantId } : {}),
        optionValues,
        price: Number(v.price).toFixed(2),
        ...(v.compareAtPrice && v.compareAtPrice > 0
          ? { compareAtPrice: Number(v.compareAtPrice).toFixed(2) }
          : {}),
        ...(v.sku ? { sku: v.sku } : {}),
        ...(v.barcode ? { barcode: v.barcode } : {}),
        inventoryPolicy: v.inventoryPolicy === "CONTINUE" ? "CONTINUE" : "DENY",
        taxable: v.taxable,
        inventoryItem: {
          tracked: draft.trackInventory,
          ...(v.cost !== null && v.cost !== undefined ? { cost: Number(v.cost).toFixed(2) } : {}),
          ...(v.weight && v.weight > 0
            ? {
                measurement: {
                  weight: {
                    value: Number(v.weight),
                    unit: mapWeightUnit(v.weightUnit),
                  },
                },
              }
            : {}),
        },
        ...(linkedImg
          ? {
              file: {
                originalSource: linkedImg.sourceUrl,
                alt: linkedImg.altText || draft.title,
                contentType: "IMAGE",
              },
            }
          : {}),
      };

      if (draft.trackInventory && primaryLocationId && !v.shopifyVariantId) {
        variantObj.inventoryQuantities = [
          {
            locationId: primaryLocationId,
            name: "available",
            quantity: Math.max(0, v.inventoryQuantity),
          },
        ];
      }

      return variantObj;
    });

    const productSetInput: Record<string, unknown> = {
      ...(draft.shopifyProductId ? { id: draft.shopifyProductId } : {}),
      title: draft.title,
      descriptionHtml: draft.descriptionHtml,
      vendor: draft.vendor || undefined,
      productType: draft.productType || undefined,
      handle: draft.handle || undefined,
      tags,
      status: draft.status === "ACTIVE" ? "ACTIVE" : draft.status === "ARCHIVED" ? "ARCHIVED" : "DRAFT",
      seo: {
        title: draft.seoTitle || draft.title,
        description: draft.seoDescription || undefined,
      },
      ...(collectionIds.length > 0 ? { collections: collectionIds } : {}),
      ...(files.length > 0 ? { files } : {}),
      productOptions,
      variants: variantsInput,
    };

    const result = await executeShopifyGraphqlWithRetry<{
      productSet: {
        product: {
          id: string;
          handle: string;
          status: string;
          variants: {
            nodes: Array<{
              id: string;
              sku: string;
              title: string;
              inventoryItem?: { id: string } | null;
            }>;
          };
          media: { nodes: Array<{ id: string; status: string }> };
        } | null;
        userErrors: Array<{ field: string[] | null; message: string; code: string | null }>;
      };
    }>(admin, PRODUCT_SET_MUTATION, {
      input: productSetInput,
      synchronous: variantsInput.length <= 100,
    });

    const userErrors = result.productSet.userErrors ?? [];
    if (userErrors.length > 0 || !result.productSet.product) {
      const msg = userErrors.map((e) => `${e.field?.join(".") || "product"}: ${e.message}`).join(" | ");
      throw new Error(msg || "Shopify productSet returned no product.");
    }

    const createdProduct = result.productSet.product;

    // Sync inventory quantities for existing variants on re-import/retry
    if (draft.trackInventory && primaryLocationId && draft.shopifyProductId) {
      const returnedVariants = createdProduct.variants?.nodes ?? [];
      const quantities = returnedVariants
        .map((rv, idx) => {
          const itemId = rv.inventoryItem?.id;
          const draftVar = variantsToUse[idx];
          if (!itemId || !draftVar) return null;
          return {
            inventoryItemId: itemId,
            locationId: primaryLocationId!,
            quantity: Math.max(0, draftVar.inventoryQuantity),
          };
        })
        .filter((q): q is { inventoryItemId: string; locationId: string; quantity: number } => Boolean(q));

      if (quantities.length > 0) {
        const setInvRes = await executeShopifyGraphqlWithRetry<{
          inventorySetQuantities?: {
            userErrors?: Array<{ field: string[] | null; message: string; code?: string | null }>;
          };
        }>(admin, INVENTORY_SET_QUANTITIES_MUTATION, {
          input: {
            name: "available",
            reason: "correction",
            ignoreCompareQuantity: true,
            quantities,
          },
        });

        let invErrors = setInvRes.inventorySetQuantities?.userErrors ?? [];
        if (invErrors.length > 0) {
          // Activate inventory items at the primary shipping location if not yet stocked there
          for (const q of quantities) {
            await executeShopifyGraphqlWithRetry(admin, INVENTORY_ACTIVATE_MUTATION, {
              inventoryItemId: q.inventoryItemId,
              locationId: q.locationId,
            });
          }
          const retryInvRes = await executeShopifyGraphqlWithRetry<{
            inventorySetQuantities?: {
              userErrors?: Array<{ field: string[] | null; message: string; code?: string | null }>;
            };
          }>(admin, INVENTORY_SET_QUANTITIES_MUTATION, {
            input: {
              name: "available",
              reason: "correction",
              ignoreCompareQuantity: true,
              quantities,
            },
          });
          invErrors = retryInvRes.inventorySetQuantities?.userErrors ?? [];
          if (invErrors.length > 0) {
            throw new Error(
              `Shopify inventory update failed: ${invErrors.map((e) => e.message).join("; ")}`,
            );
          }
        }
      }
    }

    // Publish to all Sales Channels (Online Store, POS, Shop, etc.) when status is ACTIVE
    let publishWarning: string | null = null;
    if (createdProduct.status === "ACTIVE") {
      publishWarning = await publishResourceToAllChannels(admin, createdProduct.id);
    }
    const durationMs = Date.now() - startMs;

    await prisma.$transaction(async (tx) => {
      await tx.productDraft.update({
        where: { id: draft.id },
        data: {
          shopifyProductId: createdProduct.id,
          shopifyHandle: createdProduct.handle,
          importStatus: "IMPORTED",
          workflowStatus: "IMPORTED",
          lastError: publishWarning,
          importedAt: new Date(),
        },
      });

      const returnedVariants = createdProduct.variants?.nodes ?? [];
      for (let i = 0; i < draft.variants.length && i < returnedVariants.length; i++) {
        await tx.productVariantDraft.update({
          where: { id: draft.variants[i].id },
          data: { shopifyVariantId: returnedVariants[i].id },
        });
      }

      const returnedMedia = createdProduct.media?.nodes ?? [];
      for (let i = 0; i < draft.images.length && i < returnedMedia.length; i++) {
        await tx.productImage.update({
          where: { id: draft.images[i].id },
          data: {
            shopifyMediaId: returnedMedia[i].id,
            status: "UPLOADED",
          },
        });
      }

      await tx.importHistory.create({
        data: {
          shopId,
          batchId: batchId ?? null,
          productDraftId: draft.id,
          importId: draft.importId,
          productTitle: draft.title,
          sourcePlatform: draft.sourcePlatform ?? "MANUAL",
          shopifyProductId: createdProduct.id,
          status: "SUCCEEDED",
          imagesUploaded: returnedMedia.length,
          variantsCreated: returnedVariants.length,
          durationMs,
        },
      });
    });

    return {
      productDraftId: draft.id,
      shopifyProductId: createdProduct.id,
      shopifyHandle: createdProduct.handle,
      variantsCreated: createdProduct.variants?.nodes.length ?? 0,
      imagesUploaded: createdProduct.media?.nodes.length ?? 0,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const message = (err as Error).message;

    await prisma.$transaction([
      prisma.productDraft.update({
        where: { id: draft.id },
        data: {
          importStatus: "FAILED",
          workflowStatus: "FAILED",
          lastError: message,
        },
      }),
      prisma.importHistory.create({
        data: {
          shopId,
          batchId: batchId ?? null,
          productDraftId: draft.id,
          importId: draft.importId,
          productTitle: draft.title,
          sourcePlatform: draft.sourcePlatform ?? "MANUAL",
          shopifyProductId: draft.shopifyProductId,
          status: "FAILED",
          imagesUploaded: 0,
          variantsCreated: 0,
          durationMs,
          errorDetailsJson: JSON.stringify({ message }),
        },
      }),
    ]);

    throw err;
  }
}
