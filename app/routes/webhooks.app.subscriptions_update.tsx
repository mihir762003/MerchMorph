import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { authenticate, PLAN_NAMES } from "~/shopify.server";
import { updateShopPlan } from "~/services/billing/entitlements.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload } = await authenticate.webhook(request);
  const shopRow = await prisma.shop.findUnique({ where: { shopDomain: shop } });
  if (!shopRow) return new Response(null, { status: 200 });

  const sub = (payload as { app_subscription?: { name?: string; status?: string; admin_graphql_api_id?: string } })
    ?.app_subscription;

  if (sub) {
    if (sub.status === "ACTIVE") {
      const planCode =
        sub.name === PLAN_NAMES.BUSINESS
          ? "BUSINESS"
          : sub.name === PLAN_NAMES.PRO
            ? "PRO"
            : "FREE";
      await updateShopPlan(shopRow.id, planCode, sub.admin_graphql_api_id);
    } else if (sub.status === "CANCELLED" || sub.status === "EXPIRED" || sub.status === "DECLINED") {
      await updateShopPlan(shopRow.id, "FREE");
    }
  }

  return new Response(null, { status: 200 });
};
