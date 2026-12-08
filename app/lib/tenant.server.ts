import type { Shop } from "@prisma/client";
import prisma from "~/db.server";
import { parseShopSettings, type ShopSettings } from "./settings";
import { authenticate } from "~/shopify.server";

export interface AdminGraphqlClient {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
}

export interface TenantContext {
  shop: Shop;
  settings: ShopSettings;
  admin: AdminGraphqlClient | null;
  isLiveShopifyConnected: boolean;
}

export function isShopifyCredentialsConfigured(): boolean {
  const key = process.env.SHOPIFY_API_KEY;
  const secret = process.env.SHOPIFY_API_SECRET;
  return Boolean(
    key &&
      secret &&
      key !== "replace_with_shopify_client_id" &&
      secret !== "replace_with_shopify_client_secret",
  );
}

const provisioningLocks = new Map<string, Promise<Shop>>();

export async function ensureShopProvisioned(shopDomain: string): Promise<Shop> {
  const normalized = shopDomain.trim().toLowerCase();
  const inflight = provisioningLocks.get(normalized);
  if (inflight) return inflight;

  const work = (async () => {
    const shop = await prisma.shop.upsert({
      where: { shopDomain: normalized },
      update: { uninstalledAt: null },
      create: {
        shopDomain: normalized,
        name: normalized.replace(".myshopify.com", ""),
        planCode: "FREE",
        settingsJson: "{}",
      },
    });

    const existingSub = await prisma.subscription.findFirst({
      where: { shopId: shop.id, status: "ACTIVE" },
    });
    if (!existingSub) {
      await prisma.subscription.create({
        data: { shopId: shop.id, planCode: shop.planCode || "FREE", status: "ACTIVE" },
      });
    }

    const defaultIntegrations = [
      {
        provider: "SHOPIFY",
        displayName: "Shopify Storefront Adapter",
        lastStatus: "READY",
      },
      {
        provider: "WOOCOMMERCE",
        displayName: "WooCommerce Public Catalog",
        lastStatus: "READY",
      },
      {
        provider: "ALIEXPRESS",
        displayName: "AliExpress Public Metadata",
        lastStatus: "LIMITED",
      },
      {
        provider: "GENERIC",
        displayName: "Schema.org / OpenGraph Generic",
        lastStatus: "READY",
      },
    ];

    for (const item of defaultIntegrations) {
      await prisma.integration.upsert({
        where: { shopId_provider: { shopId: shop.id, provider: item.provider } },
        update: {},
        create: {
          shopId: shop.id,
          provider: item.provider,
          displayName: item.displayName,
          isEnabled: true,
          lastStatus: item.lastStatus,
        },
      });
    }

    return shop;
  })();

  provisioningLocks.set(normalized, work);
  try {
    return await work;
  } finally {
    provisioningLocks.delete(normalized);
  }
}

/**
 * Resolves the authenticated Shopify tenant for the current request.
 * Never allows cross-tenant access; in unconfigured local dev mode outside production,
 * binds strictly to MERCHMORPH_DEV_SHOP for standalone UI/workflow development.
 */
export async function requireShopContext(request: Request): Promise<TenantContext> {
  if (isShopifyCredentialsConfigured()) {
    const { admin, session } = await authenticate.admin(request);
    const shop = await ensureShopProvisioned(session.shop);
    return {
      shop,
      settings: parseShopSettings(shop.settingsJson),
      admin: admin as unknown as AdminGraphqlClient,
      isLiveShopifyConnected: true,
    };
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SHOPIFY_API_KEY and SHOPIFY_API_SECRET must be configured in production.",
    );
  }

  const devShopDomain =
    process.env.MERCHMORPH_DEV_SHOP || "merchmorph-dev.myshopify.com";
  const shop = await ensureShopProvisioned(devShopDomain);

  return {
    shop,
    settings: parseShopSettings(shop.settingsJson),
    admin: null,
    isLiveShopifyConnected: false,
  };
}
