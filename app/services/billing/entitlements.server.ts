import { prisma } from "~/db.server";
import { parseJsonSafe } from "~/lib/json";
import {
  getPlanCatalog,
  normalizePlanCode,
  type FeatureKey,
  type PlanCode,
  type PlanDefinition,
  type PlanLimits,
  type UsageMetricKey,
} from "./plans";

export function currentPeriodKey(date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export interface ShopEntitlementState {
  shopId: string;
  plan: PlanDefinition;
  limits: PlanLimits;
  usedExtractionBatches: number;
  freeOneTimeUsed: boolean;
  usage: {
    periodKey: string;
    productsImported: number;
    urlExtractions: number;
    spreadsheetExports: number;
    aiCreditsUsed: number;
  };
}

export async function getShopEntitlements(shopId: string): Promise<ShopEntitlementState> {
  const shop = await prisma.shop.findUniqueOrThrow({
    where: { id: shopId },
    include: {
      subscriptions: {
        where: { status: "ACTIVE" },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });

  const activeSub = shop.subscriptions[0];
  const planCode: PlanCode = normalizePlanCode(activeSub?.planCode ?? shop.planCode);
  const catalog = getPlanCatalog();
  const plan = catalog[planCode];

  const customLimits = parseJsonSafe<Partial<PlanLimits>>(activeSub?.customLimitsJson, {});
  const limits: PlanLimits = {
    ...plan.limits,
    ...customLimits,
    features: {
      ...plan.limits.features,
      ...(customLimits.features ?? {}),
    },
  };

  const periodKey = currentPeriodKey();
  const [usage, usedExtractionBatches] = await Promise.all([
    prisma.usageRecord.upsert({
      where: { shopId_periodKey: { shopId, periodKey } },
      update: {},
      create: { shopId, periodKey },
    }),
    prisma.importBatch.count({
      where: {
        shopId,
        type: "URL_EXTRACTION",
        successCount: { gt: 0 },
      },
    }),
  ]);

  const freeOneTimeUsed =
    limits.maxExtractionBatchesLifetime !== null &&
    usedExtractionBatches >= limits.maxExtractionBatchesLifetime;

  return {
    shopId,
    plan,
    limits,
    usedExtractionBatches,
    freeOneTimeUsed,
    usage: {
      periodKey,
      productsImported: usage.productsImported,
      urlExtractions: usage.urlExtractions,
      spreadsheetExports: usage.spreadsheetExports,
      aiCreditsUsed: usage.aiCreditsUsed,
    },
  };
}

export async function assertFeatureAllowed(
  shopId: string,
  feature: FeatureKey,
): Promise<ShopEntitlementState> {
  const state = await getShopEntitlements(shopId);
  if (!state.limits.features[feature]) {
    throw new EntitlementError(
      `Your current ${state.plan.name} plan does not include "${feature}". Upgrade to Pro or Business to unlock this feature.`,
      "FEATURE_LOCKED",
      state.plan.code,
    );
  }
  return state;
}

const METRIC_LIMIT_MAP: Record<UsageMetricKey, keyof PlanLimits> = {
  productsImported: "monthlyProductImports",
  urlExtractions: "monthlyUrlExtractions",
  spreadsheetExports: "monthlySpreadsheetExports",
  aiCreditsUsed: "monthlyAiCredits",
};

export async function assertAndConsumeUsage(
  shopId: string,
  metric: UsageMetricKey,
  amount = 1,
): Promise<ShopEntitlementState> {
  if (amount <= 0) {
    return getShopEntitlements(shopId);
  }
  const state = await getShopEntitlements(shopId);
  const limitKey = METRIC_LIMIT_MAP[metric];
  const limit = state.limits[limitKey] as number;
  const current = state.usage[metric];

  if (current + amount > limit) {
    throw new EntitlementError(
      `Monthly limit reached for ${metric} (${current}/${limit} on ${state.plan.name}). Upgrade your plan for higher limits.`,
      "USAGE_LIMIT_REACHED",
      state.plan.code,
    );
  }

  await prisma.usageRecord.update({
    where: {
      shopId_periodKey: {
        shopId,
        periodKey: state.usage.periodKey,
      },
    },
    data: {
      [metric]: { increment: amount },
    },
  });

  return {
    ...state,
    usage: {
      ...state.usage,
      [metric]: current + amount,
    },
  };
}

export async function updateShopPlan(
  shopId: string,
  planCode: PlanCode,
  shopifyChargeId?: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.subscription.updateMany({
      where: { shopId, status: "ACTIVE" },
      data: { status: "CANCELLED" },
    });

    await tx.subscription.create({
      data: {
        shopId,
        planCode,
        status: "ACTIVE",
        shopifyChargeId: shopifyChargeId ?? null,
      },
    });

    await tx.shop.update({
      where: { id: shopId },
      data: { planCode },
    });
  });
}

export class EntitlementError extends Error {
  constructor(
    message: string,
    public readonly code: "FEATURE_LOCKED" | "USAGE_LIMIT_REACHED",
    public readonly currentPlan: PlanCode,
  ) {
    super(message);
    this.name = "EntitlementError";
  }
}
