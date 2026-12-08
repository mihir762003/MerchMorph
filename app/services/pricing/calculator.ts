export type PricingMethod =
  | "MARGIN_PERCENT"
  | "MARKUP_PERCENT"
  | "FIXED_AMOUNT"
  | "MULTIPLIER";

export interface PricingInput {
  supplierCost: number;
  shippingCost: number;
  additionalCost: number;
  method: PricingMethod;
  value: number;
  roundTo?: number | null; // e.g. 0.99 or 0.95
  compareAtMultiplier?: number | null; // e.g. 1.3
}

export interface PricingResult {
  totalCost: number;
  sellingPrice: number;
  compareAtPrice: number | null;
  profitAmount: number;
  profitMarginPercent: number;
  markupPercent: number;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function applyPsychologicalRounding(price: number, roundTo?: number | null): number {
  if (roundTo === null || roundTo === undefined || Number.isNaN(roundTo)) {
    return roundMoney(price);
  }
  if (roundTo <= 0 || roundTo >= 1) {
    return roundMoney(price);
  }
  const base = Math.floor(price);
  const candidate = base + roundTo;
  if (candidate < price - 0.5) {
    return roundMoney(base + 1 + roundTo);
  }
  return roundMoney(Math.max(roundTo, candidate));
}

export function calculateRecommendedPrice(input: PricingInput): PricingResult {
  const supplier = Math.max(0, Number(input.supplierCost) || 0);
  const shipping = Math.max(0, Number(input.shippingCost) || 0);
  const additional = Math.max(0, Number(input.additionalCost) || 0);
  const totalCost = roundMoney(supplier + shipping + additional);

  let rawPrice = totalCost;
  switch (input.method) {
    case "MARGIN_PERCENT": {
      const margin = Math.min(95, Math.max(0, Number(input.value) || 0));
      rawPrice = margin >= 100 ? totalCost : totalCost / (1 - margin / 100);
      break;
    }
    case "MARKUP_PERCENT": {
      const markup = Math.max(0, Number(input.value) || 0);
      rawPrice = totalCost * (1 + markup / 100);
      break;
    }
    case "FIXED_AMOUNT": {
      rawPrice = totalCost + Math.max(0, Number(input.value) || 0);
      break;
    }
    case "MULTIPLIER": {
      rawPrice = totalCost * Math.max(0.1, Number(input.value) || 1);
      break;
    }
  }

  const sellingPrice = applyPsychologicalRounding(rawPrice, input.roundTo);
  const compareAtPrice =
    input.compareAtMultiplier && input.compareAtMultiplier > 1
      ? applyPsychologicalRounding(sellingPrice * input.compareAtMultiplier, input.roundTo)
      : null;

  const profitAmount = roundMoney(sellingPrice - totalCost);
  const profitMarginPercent =
    sellingPrice > 0 ? roundMoney((profitAmount / sellingPrice) * 100) : 0;
  const markupPercent =
    totalCost > 0 ? roundMoney((profitAmount / totalCost) * 100) : 0;

  return {
    totalCost,
    sellingPrice,
    compareAtPrice,
    profitAmount,
    profitMarginPercent,
    markupPercent,
  };
}
