import type { Config } from "@react-router/dev/config";

const shopifyAppHost = (() => {
  if (!process.env.SHOPIFY_APP_URL) return undefined;
  try {
    return new URL(process.env.SHOPIFY_APP_URL).host;
  } catch {
    return undefined;
  }
})();

export default {
  ssr: true,
  allowedActionOrigins:
    process.env.NODE_ENV === "production"
      ? [
          "**.trycloudflare.com",
          "**.ngrok-free.app",
          "**.ngrok.io",
          "**.myshopify.com",
          "admin.shopify.com",
          ...(shopifyAppHost ? [shopifyAppHost] : []),
        ]
      : ["**"],
} satisfies Config;
