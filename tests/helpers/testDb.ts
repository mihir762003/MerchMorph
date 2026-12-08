import { prisma } from "~/db.server";
import { ensureShopProvisioned } from "~/lib/tenant.server";

export async function createIsolatedTestShop(prefix: string) {
  const domain = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.myshopify.com`;
  return ensureShopProvisioned(domain);
}

export async function cleanupTestShop(shopId: string) {
  await prisma.shop.deleteMany({ where: { id: shopId } });
}
