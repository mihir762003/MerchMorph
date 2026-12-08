import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

export const PLAN_NAMES = {
  PRO: "MerchMorph Pro",
  BUSINESS: "MerchMorph Business",
} as const;

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY || "replace_with_shopify_client_id",
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "replace_with_shopify_client_secret",
  apiVersion: ApiVersion.October25,
  scopes: process.env.SCOPES?.split(",").map((s) => s.trim()).filter(Boolean) ?? [
    "read_products",
    "write_products",
    "read_files",
    "write_files",
    "read_inventory",
    "write_inventory",
    "read_locations",
    "read_publications",
    "write_publications",
  ],
  appUrl: process.env.SHOPIFY_APP_URL || "https://localhost:3000",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  billing: {
    [PLAN_NAMES.PRO]: {
      trialDays: 7,
      lineItems: [
        {
          amount: Number(process.env.PLAN_PRO_PRICE_USD || 29),
          currencyCode: "USD",
          interval: BillingInterval.Every30Days,
        },
      ],
    },
    [PLAN_NAMES.BUSINESS]: {
      trialDays: 14,
      lineItems: [
        {
          amount: Number(process.env.PLAN_BUSINESS_PRICE_USD || 79),
          currencyCode: "USD",
          interval: BillingInterval.Every30Days,
        },
      ],
    },
  },
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.October25;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
