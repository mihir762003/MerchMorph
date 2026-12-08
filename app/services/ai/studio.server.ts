import { prisma } from "~/db.server";
import { sanitizeProductHtml } from "~/lib/sanitize";
import { parseShopSettings } from "~/lib/settings";
import { assertAndConsumeUsage, assertFeatureAllowed } from "~/services/billing/entitlements.server";

export type AiTaskType =
  | "TITLE"
  | "DESCRIPTION"
  | "SEO"
  | "GRAMMAR"
  | "TRANSLATION"
  | "BULLET_POINTS"
  | "FEATURE_EXTRACTION";

export type AiTone = "PROFESSIONAL" | "MARKETING" | "SIMPLE" | "SEO";

export interface AiGenerateRequest {
  shopId: string;
  productDraftId: string;
  task: AiTaskType;
  tone?: AiTone;
  targetLanguage?: string;
}

export interface AiPreviewResult {
  productDraftId: string;
  productTitle: string;
  task: AiTaskType;
  providerUsed: string;
  suggestedTitle?: string;
  suggestedDescriptionHtml?: string;
  suggestedSeoTitle?: string;
  suggestedSeoDescription?: string;
  bulletPoints?: string[];
  extractedFeatures?: Array<{ label: string; value: string }>;
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function buildPrompt(params: {
  task: AiTaskType;
  tone: AiTone;
  targetLanguage: string;
  title: string;
  descriptionText: string;
  vendor: string;
  productType: string;
}): string {
  const { task, tone, targetLanguage, title, descriptionText, vendor, productType } = params;
  return [
    `You are an expert Shopify e-commerce copywriter.`,
    `Tone: ${tone}. Target language: ${targetLanguage}.`,
    `Task: ${task}.`,
    `Product Title: ${title}`,
    `Vendor: ${vendor || "N/A"}`,
    `Category/Type: ${productType || "N/A"}`,
    `Current Description: ${descriptionText.slice(0, 2000)}`,
    `Return ONLY valid JSON with applicable keys from:`,
    `{"title": string, "descriptionHtml": string, "seoTitle": string, "seoDescription": string, "bulletPoints": string[], "extractedFeatures": [{"label": string, "value": string}]}`,
  ].join("\n");
}

async function callConfiguredLlm(prompt: string, provider: string, apiKey: string, model: string) {
  if (provider === "openai") {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: model || "gpt-4o-mini",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
        temperature: 0.5,
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      throw new Error(`OpenAI API returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return JSON.parse(json.choices?.[0]?.message?.content || "{}") as Record<string, unknown>;
  }

  if (provider === "gemini") {
    const targetModel = model || "gemini-2.0-flash";
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.5 },
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      throw new Error(`Gemini API returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    return JSON.parse(text) as Record<string, unknown>;
  }

  if (provider === "anthropic") {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: model || "claude-3-5-haiku-latest",
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      throw new Error(`Anthropic API returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      content?: Array<{ text?: string }>;
    };
    const raw = json.content?.[0]?.text || "{}";
    const match = raw.match(/\{[\s\S]*\}/);
    return JSON.parse(match ? match[0] : raw) as Record<string, unknown>;
  }

  throw new Error(`Unsupported AI provider "${provider}".`);
}

function deterministicFallback(params: {
  task: AiTaskType;
  tone: AiTone;
  targetLanguage: string;
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
}): Omit<AiPreviewResult, "productDraftId" | "productTitle" | "task"> {
  const cleanText = stripHtml(params.descriptionHtml);
  const cleanTitle = params.title.replace(/\s+/g, " ").trim();
  const sentences = cleanText
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const toneLead: Record<AiTone, string> = {
    PROFESSIONAL: "Designed for dependable daily performance,",
    MARKETING: "Upgrade your everyday routine with",
    SIMPLE: "Meet",
    SEO: "Shop",
  };

  if (params.task === "TITLE") {
    const suffix = params.productType ? ` — ${params.productType}` : "";
    const suggestedTitle =
      params.tone === "SEO"
        ? `${cleanTitle}${suffix}`.slice(0, 70)
        : params.tone === "MARKETING"
          ? `${cleanTitle} | Premium Quality`.slice(0, 70)
          : cleanTitle.slice(0, 70);
    return { providerUsed: "built-in-optimizer", suggestedTitle };
  }

  if (params.task === "SEO") {
    return {
      providerUsed: "built-in-optimizer",
      suggestedSeoTitle: `${cleanTitle}${params.vendor ? ` by ${params.vendor}` : ""}`.slice(0, 70),
      suggestedSeoDescription:
        (cleanText || `${cleanTitle} — fast shipping and verified quality.`).slice(0, 155),
    };
  }

  if (params.task === "GRAMMAR") {
    const normalized = sentences
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(" ");
    return {
      providerUsed: "built-in-optimizer",
      suggestedTitle: cleanTitle.charAt(0).toUpperCase() + cleanTitle.slice(1),
      suggestedDescriptionHtml: sanitizeProductHtml(`<p>${normalized || cleanTitle}</p>`),
    };
  }

  if (params.task === "BULLET_POINTS") {
    const bullets =
      sentences.length > 0
        ? sentences.slice(0, 5)
        : [
            `Crafted for reliable quality (${cleanTitle})`,
            params.productType ? `Category: ${params.productType}` : "Versatile everyday design",
            params.vendor ? `Curated by ${params.vendor}` : "Ready to ship",
          ];
    return {
      providerUsed: "built-in-optimizer",
      bulletPoints: bullets,
      suggestedDescriptionHtml: sanitizeProductHtml(
        `${params.descriptionHtml}<ul>${bullets.map((b) => `<li>${b}</li>`).join("")}</ul>`,
      ),
    };
  }

  if (params.task === "FEATURE_EXTRACTION") {
    const features = [
      { label: "Product", value: cleanTitle },
      ...(params.vendor ? [{ label: "Brand / Vendor", value: params.vendor }] : []),
      ...(params.productType ? [{ label: "Category", value: params.productType }] : []),
      ...sentences.slice(0, 3).map((s, i) => ({ label: `Highlight ${i + 1}`, value: s })),
    ];
    return {
      providerUsed: "built-in-optimizer",
      extractedFeatures: features,
    };
  }

  if (params.task === "TRANSLATION") {
    return {
      providerUsed: "built-in-translator-preview (set AI_API_KEY for full neural translation)",
      suggestedTitle: `[${params.targetLanguage}] ${cleanTitle}`,
      suggestedDescriptionHtml: sanitizeProductHtml(
        `<p>[${params.targetLanguage}] ${cleanText || cleanTitle}</p>`,
      ),
    };
  }

  // DESCRIPTION
  const lead = `${toneLead[params.tone]} ${cleanTitle} delivers practical value and clean presentation.`;
  const bullets = sentences.slice(0, 4);
  const html = [
    `<p>${lead}</p>`,
    cleanText ? `<p>${cleanText}</p>` : "",
    bullets.length > 0
      ? `<ul>${bullets.map((b) => `<li>${b}</li>`).join("")}</ul>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  return {
    providerUsed: "built-in-optimizer",
    suggestedDescriptionHtml: sanitizeProductHtml(html),
  };
}

export async function generateAiOptimizationPreview(
  req: AiGenerateRequest,
): Promise<AiPreviewResult> {
  await assertFeatureAllowed(req.shopId, "aiStudio");
  await assertAndConsumeUsage(req.shopId, "aiCreditsUsed", 1);

  const [shop, draft] = await Promise.all([
    prisma.shop.findUniqueOrThrow({ where: { id: req.shopId } }),
    prisma.productDraft.findFirst({ where: { id: req.productDraftId, shopId: req.shopId } }),
  ]);

  if (!draft) {
    throw new Error("Product draft not found for this shop.");
  }

  const settings = parseShopSettings(shop.settingsJson);
  const tone = req.tone ?? settings.ai.defaultTone;
  const targetLanguage = req.targetLanguage ?? settings.ai.defaultLanguage;
  const provider = process.env.AI_PROVIDER || settings.ai.provider || "openai";
  const apiKey = process.env.AI_API_KEY || "";
  const model = process.env.AI_MODEL || "";

  if (apiKey && provider !== "built-in") {
    const prompt = buildPrompt({
      task: req.task,
      tone,
      targetLanguage,
      title: draft.title,
      descriptionText: stripHtml(draft.descriptionHtml),
      vendor: draft.vendor,
      productType: draft.productType,
    });
    const out = await callConfiguredLlm(prompt, provider, apiKey, model);
    return {
      productDraftId: draft.id,
      productTitle: draft.title,
      task: req.task,
      providerUsed: `${provider}:${model || "default"}`,
      suggestedTitle: typeof out.title === "string" ? out.title : undefined,
      suggestedDescriptionHtml:
        typeof out.descriptionHtml === "string"
          ? sanitizeProductHtml(out.descriptionHtml)
          : undefined,
      suggestedSeoTitle: typeof out.seoTitle === "string" ? out.seoTitle.slice(0, 70) : undefined,
      suggestedSeoDescription:
        typeof out.seoDescription === "string" ? out.seoDescription.slice(0, 320) : undefined,
      bulletPoints: Array.isArray(out.bulletPoints) ? out.bulletPoints.map(String) : undefined,
      extractedFeatures: Array.isArray(out.extractedFeatures)
        ? (out.extractedFeatures as Array<{ label: string; value: string }>)
        : undefined,
    };
  }

  const fallback = deterministicFallback({
    task: req.task,
    tone,
    targetLanguage,
    title: draft.title,
    descriptionHtml: draft.descriptionHtml,
    vendor: draft.vendor,
    productType: draft.productType,
  });

  return {
    productDraftId: draft.id,
    productTitle: draft.title,
    task: req.task,
    ...fallback,
  };
}
