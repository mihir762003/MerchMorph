import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.info(`[MerchMorph] Compliance webhook ${topic} for ${shop}`);

  if (topic === "SHOP_REDACT") {
    const existing = await prisma.shop.findUnique({ where: { shopDomain: shop } });
    if (existing) {
      await prisma.shop.delete({ where: { id: existing.id } });
    }
  }

  return new Response(null, { status: 200 });
};
