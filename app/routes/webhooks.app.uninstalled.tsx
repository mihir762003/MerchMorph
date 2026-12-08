import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, session, topic } = await authenticate.webhook(request);
  console.info(`[MerchMorph] Received ${topic} webhook for ${shop}`);

  if (session) {
    await prisma.session.deleteMany({ where: { shop } });
  }
  await prisma.shop.updateMany({
    where: { shopDomain: shop },
    data: { uninstalledAt: new Date() },
  });

  return new Response(null, { status: 200 });
};
