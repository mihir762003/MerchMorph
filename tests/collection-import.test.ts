import { afterEach, describe, expect, it } from "vitest";
import type { AdminGraphqlClient } from "~/lib/tenant.server";
import { updateShopPlan } from "~/services/billing/entitlements.server";
import { extractCollectionFromUrl } from "~/services/extractor";
import type { FetcherFn } from "~/services/extractor/types";
import { runCollectionImport } from "~/services/jobs/runner.server";
import { listProductDrafts } from "~/services/products/catalog.server";
import { cleanupTestShop, createIsolatedTestShop } from "./helpers/testDb";

describe("Full & Customizable Collection Import + Shopify Assignment", () => {
  const createdShopIds: string[] = [];

  afterEach(async () => {
    for (const id of createdShopIds.splice(0)) {
      await cleanupTestShop(id);
    }
  });

  it("extracts collection metadata and paginated products up to requested custom limit", async () => {
    const page1Products = Array.from({ length: 5 }, (_, idx) => ({
      id: 100 + idx,
      title: `Crossbody Bag #${idx + 1}`,
      body_html: `<p>Handmade bag ${idx + 1}</p>`,
      vendor: "MiraMoss",
      product_type: "Bags",
      handle: `crossbody-bag-${idx + 1}`,
      images: [{ id: 10 + idx, src: `https://cdn.example.com/bag-${idx + 1}.jpg`, position: 1 }],
      variants: [{ id: 20 + idx, title: "Default", option1: "Default", price: "65.00", available: true }],
    }));

    const mockFetcher: FetcherFn = async (url) => {
      if (url.endsWith("/collections/crossbody-bags.json")) {
        return {
          status: 200,
          contentType: "application/json",
          finalUrl: url,
          body: JSON.stringify({
            collection: {
              id: 555,
              handle: "crossbody-bags",
              title: "Crossbody Bags",
              body_html: "<p>Signature crossbody collection</p>",
            },
          }),
        };
      }
      return {
        status: 200,
        contentType: "application/json",
        finalUrl: url,
        body: JSON.stringify({ products: page1Products }),
      };
    };

    const res = await extractCollectionFromUrl("https://miramoss.com/collections/crossbody-bags", {
      maxProducts: 3,
      fetcher: mockFetcher,
    });

    expect(res.collection.title).toBe("Crossbody Bags");
    expect(res.collection.handle).toBe("crossbody-bags");
    expect(res.products).toHaveLength(3);
    expect(res.products.map((p) => p.title)).toEqual([
      "Crossbody Bag #1",
      "Crossbody Bag #2",
      "Crossbody Bag #3",
    ]);
  });

  it("creates Shopify collection, imports full or custom-sized products directly to store, and assigns all products to the collection", async () => {
    const shop = await createIsolatedTestShop("collection-import");
    createdShopIds.push(shop.id);
    await updateShopPlan(shop.id, "PRO");

    const catalogProducts = Array.from({ length: 4 }, (_, idx) => ({
      id: 300 + idx,
      title: `Globe Heel #${idx + 1}`,
      body_html: `<p>Heel description ${idx + 1}</p>`,
      vendor: "The CAI Store",
      product_type: "Heels",
      handle: `globe-heel-${idx + 1}`,
      images: [{ id: 50 + idx, src: `https://cdn.example.com/heel-${idx + 1}.jpg`, position: 1 }],
      variants: [{ id: 60 + idx, title: "38", option1: "38", price: "49.00", available: true }],
    }));

    const mockFetcher: FetcherFn = async (url) => {
      if (url.endsWith("/collections/globe-heels.json")) {
        return {
          status: 200,
          contentType: "application/json",
          finalUrl: url,
          body: JSON.stringify({
            collection: {
              id: 777,
              handle: "globe-heels",
              title: "Globe Heels",
              body_html: "<p>Best-selling globe heels</p>",
            },
          }),
        };
      }
      return {
        status: 200,
        contentType: "application/json",
        finalUrl: url,
        body: JSON.stringify({ products: catalogProducts }),
      };
    };

    const createdCollections: Array<{
      title: string;
      handle: string;
      descriptionHtml?: string;
      image?: { src: string; altText: string };
      seo?: { title?: string; description?: string };
    }> = [];
    const pushedCollectionsPerProduct: string[][] = [];
    let prodSeq = 1;

    const mockAdmin: AdminGraphqlClient = {
      graphql: async (query, options) => {
        if (query.includes("MerchMorphFindCollections")) {
          return new Response(JSON.stringify({ data: { collections: { nodes: [] } } }));
        }
        if (query.includes("MerchMorphCollectionCreate")) {
          const input = options?.variables?.input as {
            title: string;
            handle: string;
            descriptionHtml?: string;
            image?: { src: string; altText: string };
            seo?: { title?: string; description?: string };
          };
          createdCollections.push({
            title: input.title,
            handle: input.handle,
            descriptionHtml: input.descriptionHtml,
            image: input.image,
            seo: input.seo,
          });
          return new Response(
            JSON.stringify({
              data: {
                collectionCreate: {
                  collection: {
                    id: "gid://shopify/Collection/99901",
                    title: input.title,
                    handle: input.handle,
                  },
                  userErrors: [],
                },
              },
            }),
          );
        }
        if (query.includes("MerchMorphPrimaryLocation")) {
          return new Response(
            JSON.stringify({
              data: {
                locations: {
                  nodes: [
                    {
                      id: "gid://shopify/Location/2",
                      name: "Shop location",
                      isActive: true,
                      isPrimary: true,
                      fulfillsOnlineOrders: true,
                      shipsInventory: true,
                    },
                  ],
                },
              },
            }),
          );
        }
        if (query.includes("MerchMorphPublications")) {
          return new Response(
            JSON.stringify({
              data: {
                publications: { nodes: [{ id: "gid://shopify/Publication/1", name: "Online Store" }] },
              },
            }),
          );
        }
        if (query.includes("MerchMorphPublishProduct")) {
          return new Response(
            JSON.stringify({
              data: { publishablePublish: { publishable: { publicationCount: 1 }, userErrors: [] } },
            }),
          );
        }

        const input = options?.variables?.input as {
          handle?: string;
          status?: string;
          collections?: string[];
        };
        pushedCollectionsPerProduct.push(input.collections ?? []);
        const currentSeq = prodSeq++;
        return new Response(
          JSON.stringify({
            data: {
              productSet: {
                product: {
                  id: `gid://shopify/Product/${8000 + currentSeq}`,
                  handle: input.handle || `heel-${currentSeq}`,
                  status: input.status || "ACTIVE",
                  variants: {
                    nodes: [
                      {
                        id: `gid://shopify/ProductVariant/${9000 + currentSeq}`,
                        sku: `SKU-${currentSeq}`,
                        title: "38",
                        inventoryItem: { id: `gid://shopify/InventoryItem/${7000 + currentSeq}` },
                      },
                    ],
                  },
                  media: { nodes: [{ id: `gid://shopify/MediaImage/${6000 + currentSeq}`, status: "READY" }] },
                },
                userErrors: [],
              },
            },
          }),
        );
      },
    };

    const result = await runCollectionImport({
      shopId: shop.id,
      url: "https://thecaistore.com/collections/globe-heels",
      legalConfirmed: true,
      admin: mockAdmin,
      collectionNameOverride: "Summer Globe Heels",
      collectionOverrides: {
        title: "Summer Globe Heels",
        handle: "custom-globe-heels-slug",
        imageUrl: "https://cdn.example.com/custom-collection-banner.jpg",
        descriptionHtml: "<p>Custom curated globe heels for summer.</p>",
        seoTitle: "Summer Globe Heels | Official Store",
        seoDescription: "Shop limited-edition globe heels online.",
      },
      importScope: "CUSTOM",
      customLimit: 2,
      pushDirectlyToShopify: true,
      importDefaults: {
        status: "ACTIVE",
        inventoryQuantity: 10,
        trackInventory: true,
        tags: ["summer-drop"],
      },
      fetcher: mockFetcher,
    });

    expect(createdCollections).toEqual([
      {
        title: "Summer Globe Heels",
        handle: "custom-globe-heels-slug",
        descriptionHtml: "<p>Custom curated globe heels for summer.</p>",
        image: {
          src: "https://cdn.example.com/custom-collection-banner.jpg",
          altText: "Summer Globe Heels",
        },
        seo: {
          title: "Summer Globe Heels | Official Store",
          description: "Shop limited-edition globe heels online.",
        },
      },
    ]);
    expect(result.extractedCount).toBe(2);
    expect(result.pushSummary?.successCount).toBe(2);
    expect(pushedCollectionsPerProduct).toEqual([
      ["gid://shopify/Collection/99901"],
      ["gid://shopify/Collection/99901"],
    ]);

    const saved = await listProductDrafts(shop.id);
    expect(saved.total).toBe(2);
    expect(saved.items.every((d) => d.importStatus === "IMPORTED")).toBe(true);
  });
});
