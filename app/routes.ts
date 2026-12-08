import { index, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/_index.tsx"),
  route("auth/login", "routes/auth.login/route.tsx"),
  route("auth/*", "routes/auth.$.tsx"),
  route("webhooks/app/uninstalled", "routes/webhooks.app.uninstalled.tsx"),
  route("webhooks/app/subscriptions_update", "routes/webhooks.app.subscriptions_update.tsx"),
  route("webhooks/compliance", "routes/webhooks.compliance.tsx"),
  route("api/spreadsheets/export", "routes/api.spreadsheets.export.tsx"),
  route("app", "routes/app.tsx", [
    index("routes/app._index.tsx"),
    route("import", "routes/app.import.tsx"),
    route("products", "routes/app.products._index.tsx"),
    route("products/:id", "routes/app.products.$id.tsx"),
    route("bulk-editor", "routes/app.bulk-editor.tsx"),
    route("spreadsheets", "routes/app.spreadsheets.tsx"),
    route("ai-studio", "routes/app.ai-studio.tsx"),
    route("history", "routes/app.history.tsx"),
    route("integrations", "routes/app.integrations.tsx"),
    route("pricing", "routes/app.pricing.tsx"),
    route("settings", "routes/app.settings.tsx"),
    route("faq", "routes/app.faq.tsx"),
  ]),
] satisfies RouteConfig;
