import { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";

const prisma = new PrismaClient();

export type CopilotIntent = {
  keywords: string[];
  budget?: number;
  minRating?: number;
  inStock: boolean;
  sortBy: "relevance" | "rating" | "price";
};

type ProductRecord = {
  id: string;
  title: string;
  slug: string;
  category: string;
  subCategory: string;
  short_description: string;
  detailed_description: string;
  highlights: string[];
  suitableFor: string[];
  returnPolicy: string | null;
  tags: string | null;
  brand: string | null;
  stock: number;
  sale_price: number;
  regular_price: number;
  ratings: number;
  images: Array<{ url: string }>;
  Shop: { name: string };
  productReviews: Array<{ rating: number }>;
};

const stopWords = new Set([
  "a", "an", "and", "are", "best", "compare", "for", "from", "give", "in",
  "me", "of", "on", "or", "please", "product", "products", "show", "the",
  "to", "top", "under", "with", "৳", "tk", "taka", "items", "item",
  "available", "stock", "rated", "rating", "high", "price", "budget",
  "what", "which", "this", "my", "cheapest", "lowest", "least",
]);

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const parseProviderIntent = (value: unknown): CopilotIntent | null => {
  const parsed = asObject(value);
  const keywords = Array.isArray(parsed.keywords)
    ? parsed.keywords
        .filter((keyword): keyword is string => typeof keyword === "string")
        .map((keyword) => keyword.trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 8)
    : [];
  const budget =
    typeof parsed.budget === "number" && Number.isFinite(parsed.budget) && parsed.budget > 0
      ? parsed.budget
      : undefined;
  const minRating =
    typeof parsed.minRating === "number" &&
    Number.isFinite(parsed.minRating) &&
    parsed.minRating >= 0 &&
    parsed.minRating <= 5
      ? parsed.minRating
      : undefined;
  const sortBy =
    parsed.sortBy === "rating" || parsed.sortBy === "price"
      ? parsed.sortBy
      : "relevance";

  if (
    typeof parsed.inStock !== "boolean" ||
    !Array.isArray(parsed.keywords)
  ) {
    return null;
  }

  return { keywords, budget, minRating, inStock: parsed.inStock, sortBy };
};

const deterministicIntent = (query: string): CopilotIntent => {
  const normalized = query.toLowerCase();
  // Match budget phrases: "under 1000", "below 1000", "max 1000", "৳1000", "tk 1000", etc.
  // Also match standalone numbers at the end of query like "clock 1000", "jeans 1500"
  const amountMatch = normalized.match(
    /(?:under|below|less than|max(?:imum)?|within|up to|৳|tk\.?)\s*৳?\s*([\d,]+(?:\.\d+)?)/i
  );
  let budget: number | undefined = amountMatch
    ? Number(amountMatch[1].replace(/,/g, ""))
    : undefined;

  // If no explicit budget phrase found, look for standalone numbers in the query
  if (budget === undefined) {
    const standaloneNumbers = normalized.match(/\b(\d[\d,]*(?:\.\d+)?)\b/g);
    if (standaloneNumbers && standaloneNumbers.length > 0) {
      // Take the last number as the budget (e.g., "clock 1000" -> 1000)
      const lastNumber = standaloneNumbers[standaloneNumbers.length - 1];
      const parsed = Number(lastNumber.replace(/,/g, ""));
      if (Number.isFinite(parsed) && parsed > 0) {
        budget = parsed;
      }
    }
  }
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu) || [];
  const keywords = [...new Set(
    tokens.filter((token) => !stopWords.has(token) && !/^\d+$/.test(token))
  )].slice(0, 8);
  const ratingQuery = /\b(top[- ]rated|highest rated|best rated|rating)\b/i.test(normalized);
  const priceQuery = /\b(cheapest|lowest price|least expensive)\b/i.test(normalized);
  const outOfStockQuery = /\b(out of stock|unavailable)\b/i.test(normalized);
  const ratingMatch = normalized.match(
    /(?:at least|above|over|minimum|min(?:imum)?)\s*(\d(?:\.\d)?)\s*(?:stars?|rating)?|(\d(?:\.\d)?)\s*(?:stars?|rating)/i
  );
  const minRating = ratingMatch
    ? Number(ratingMatch[1] || ratingMatch[2])
    : undefined;

  return {
    keywords,
    budget: Number.isFinite(budget) ? budget : undefined,
    minRating:
      minRating !== undefined && minRating >= 0 && minRating <= 5
        ? minRating
        : /\b(five)\s*star\b/i.test(normalized)
          ? 5
          : undefined,
    inStock: !outOfStockQuery,
    sortBy: ratingQuery ? "rating" : priceQuery ? "price" : "relevance",
  };
};

const requestOpenAiIntent = async (query: string, apiKey: string) => {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      model: "gpt-4o-mini",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            'Extract search filters as JSON only: {"keywords":string[],"budget":number|null,"minRating":number|null,"inStock":boolean,"sortBy":"relevance"|"rating"|"price"}. Use BDT budget values, default inStock=true, and never provide products or prices.',
        },
        { role: "user", content: query.slice(0, 1000) },
      ],
    }),
  });
  if (!response.ok) {
    throw new Error(`OpenAI intent request returned ${response.status}.`);
  }

  const body = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error("OpenAI intent response did not contain structured filters.");
  }
  return {
    intent: parseProviderIntent(JSON.parse(content)),
    inputTokens: Number(body.usage?.prompt_tokens || 0),
    outputTokens: Number(body.usage?.completion_tokens || 0),
  };
};

const requestAnthropicIntent = async (query: string, apiKey: string) => {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      model: "claude-3-5-haiku-latest",
      max_tokens: 300,
      temperature: 0,
      system:
        'Extract search filters as JSON only: {"keywords":string[],"budget":number|null,"minRating":number|null,"inStock":boolean,"sortBy":"relevance"|"rating"|"price"}. Use BDT budget values, default inStock=true, and never provide products or prices.',
      messages: [{ role: "user", content: query.slice(0, 1000) }],
    }),
  });
  if (!response.ok) {
    throw new Error(`Anthropic intent request returned ${response.status}.`);
  }

  const body = await response.json() as {
    content?: Array<{ type?: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const content = body.content?.find((item) => item.type === "text")?.text;
  if (typeof content !== "string") {
    throw new Error("Anthropic intent response did not contain structured filters.");
  }
  return {
    intent: parseProviderIntent(JSON.parse(content)),
    inputTokens: Number(body.usage?.input_tokens || 0),
    outputTokens: Number(body.usage?.output_tokens || 0),
  };
};

const resolveIntent = async (query: string) => {
  const openAiKey = process.env.OPENAI_API_KEY?.trim();
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
  const provider = openAiKey
    ? { mode: "openai", run: () => requestOpenAiIntent(query, openAiKey) }
    : anthropicKey
      ? { mode: "anthropic", run: () => requestAnthropicIntent(query, anthropicKey) }
      : null;

  if (!provider) {
    return {
      intent: deterministicIntent(query),
      providerMode: "deterministic",
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  try {
    const result = await provider.run();
    inputTokens = result.inputTokens;
    outputTokens = result.outputTokens;
    if (result.intent) {
      return {
        ...result,
        providerMode: provider.mode,
      };
    }
    console.warn("Copilot provider returned invalid intent; using deterministic retrieval.");
  } catch (error) {
    console.warn("Copilot provider intent parsing failed; using deterministic retrieval.", {
      provider: provider.mode,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }

  return {
    intent: deterministicIntent(query),
    providerMode: `${provider.mode}_fallback`,
    inputTokens,
    outputTokens,
  };
};

const searchableText = (product: ProductRecord) =>
  [
    product.title,
    product.category,
    product.subCategory,
    product.short_description,
    product.detailed_description,
    product.tags,
    product.brand,
    ...product.highlights,
    ...product.suitableFor,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

const computeEffectivePrice = (product: ProductRecord): number => {
  return product.sale_price > 0 ? product.sale_price : product.regular_price;
};

const computeRealRating = (reviews: Array<{ rating: number }>): { average: number; count: number } => {
  if (reviews.length === 0) {
    return { average: 0, count: 0 };
  }
  const sum = reviews.reduce((acc, r) => acc + r.rating, 0);
  return { average: Number((sum / reviews.length).toFixed(1)), count: reviews.length };
};

const normalizeProduct = (product: ProductRecord) => {
  const effectivePrice = computeEffectivePrice(product);
  const realRating = computeRealRating(product.productReviews);
  return {
    id: product.id ?? "",
    title: product.title ?? "Untitled Product",
    slug: product.slug ?? product.id ?? "",
    category: product.category ?? "General",
    subCategory: product.subCategory ?? "General",
    short_description: product.short_description ?? "",
    detailed_description: product.detailed_description ?? "",
    highlights: Array.isArray(product.highlights) ? product.highlights : [],
    suitableFor: Array.isArray(product.suitableFor) ? product.suitableFor : [],
    returnPolicy: product.returnPolicy ?? null,
    tags: product.tags ?? null,
    brand: product.brand ?? null,
    stock: typeof product.stock === "number" ? product.stock : 0,
    sale_price: typeof product.sale_price === "number" ? product.sale_price : 0,
    regular_price: typeof product.regular_price === "number" ? product.regular_price : 0,
    ratings: typeof product.ratings === "number" ? product.ratings : 0,
    images: Array.isArray(product.images) ? product.images : [],
    Shop: product.Shop && typeof product.Shop.name === "string" ? product.Shop : { name: "Unknown Shop" },
    productReviews: Array.isArray(product.productReviews) ? product.productReviews : [],
    effectivePrice,
    realRating,
  };
};

export const runCopilotQuery = async (query: string) => {
  const startedAt = Date.now();
  const { intent, providerMode, inputTokens, outputTokens } =
    await resolveIntent(query);

  const catalog = await prisma.products.findMany({
    where: {
      status: "Active",
      OR: [{ isDeleted: false }, { isDeleted: null }],
    },
    select: {
      id: true,
      title: true,
      slug: true,
      category: true,
      subCategory: true,
      short_description: true,
      detailed_description: true,
      highlights: true,
      suitableFor: true,
      returnPolicy: true,
      tags: true,
      brand: true,
      stock: true,
      sale_price: true,
      regular_price: true,
      ratings: true,
      images: { select: { url: true } },
      Shop: { select: { name: true } },
      productReviews: { select: { rating: true } },
    },
    take: 1000,
  });

  // Normalize all catalog items upfront to handle partial/legacy MongoDB records
  const normalizedCatalog = catalog.map(normalizeProduct);

  const terms = intent.keywords;

  // First pass: filter by stock and budget using effective price
  let filtered = normalizedCatalog
    .filter((product) =>
      intent.inStock ? product.stock > 0 : product.stock <= 0
    )
    .filter((product) => {
      if (intent.budget === undefined) return true;
      return product.effectivePrice <= intent.budget;
    });

  // If user provided keywords, filter by keyword relevance
  const keywordMatches = terms.length > 0
    ? filtered.filter((product) => {
        const text = searchableText(product as ProductRecord);
        return terms.some((term) => text.includes(term));
      })
    : filtered;

  // If no keyword matches found but we have keywords, don't return random items
  let matchedProducts: ReturnType<typeof normalizeProduct>[];
  let noKeywordMatch = false;

  if (terms.length > 0 && keywordMatches.length === 0) {
    noKeywordMatch = true;
    matchedProducts = [];
  } else {
    matchedProducts = keywordMatches.length > 0 ? keywordMatches : filtered;
  }

  // Apply minRating filter on matched products
  if (intent.minRating !== undefined) {
    matchedProducts = matchedProducts.filter((product) => {
      return product.realRating.average >= intent.minRating!;
    });
  }

  // Score and rank
  const ranked = matchedProducts
    .map((product) => {
      const text = searchableText(product as ProductRecord);
      const keywordScore = terms.reduce(
        (score, term) => score + (text.includes(term) ? 1 : 0),
        0
      );
      return {
        product,
        score: keywordScore + product.realRating.average * 0.1,
      };
    })
    .sort((first, second) => {
      if (intent.sortBy === "rating") {
        return second.product.realRating.average - first.product.realRating.average ||
          second.score - first.score;
      }
      if (intent.sortBy === "price") {
        return first.product.effectivePrice - second.product.effectivePrice ||
          second.score - first.score;
      }
      return second.score - first.score ||
        second.product.realRating.average - first.product.realRating.average;
    })
    .slice(0, 6);

  // Build fallback items if no keyword match but budget was specified
  let fallbackProducts: typeof ranked = [];
  if (noKeywordMatch && intent.budget !== undefined) {
    fallbackProducts = filtered
      .filter((p) => !matchedProducts.some((m) => m.id === p.id))
      .map((product) => ({
        product,
        score: 0,
      }))
      .sort((first, second) => {
        if (intent.sortBy === "rating") {
          return second.product.realRating.average - first.product.realRating.average;
        }
        if (intent.sortBy === "price") {
          return first.product.effectivePrice - second.product.effectivePrice;
        }
        return first.product.effectivePrice - second.product.effectivePrice;
      })
      .slice(0, 6);
  }

  const allRanked = [...ranked, ...fallbackProducts].slice(0, 6);

  const latencyMs = Date.now() - startedAt;
  const matchedProductIds = allRanked.map((item) => item.product.id);
  const groundedHit = matchedProductIds.length > 0;
  const queryFingerprint = createHash("sha256")
    .update(query.trim().toLowerCase())
    .digest("hex");

  try {
    await (prisma as any).ai_copilot_query_logs.create({
      data: {
        queryFingerprint,
        providerMode,
        latencyMs,
        inputTokens,
        outputTokens,
        matchedProductIds,
        grounded: groundedHit,
      },
    });
  } catch (error) {
    console.error("Copilot query telemetry could not be persisted.", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }

  // Build answer message
  let answer: string;
  if (noKeywordMatch && ranked.length === 0) {
    if (fallbackProducts.length > 0) {
      answer = `I couldn't find any products matching "${terms.join(", ")}" within your ৳${intent.budget?.toLocaleString("en-BD")} budget. Here are the closest items within your budget:`;
    } else {
      answer = `I couldn't find any products matching "${terms.join(", ")}" within your ৳${intent.budget?.toLocaleString("en-BD")} budget. Try a different keyword or increase your budget.`;
    }
  } else if (ranked.length > 0) {
    const policyDetails = allRanked
      .map((item) => item.product.returnPolicy)
      .find((policy) => typeof policy === "string" && policy.trim());
    answer = /\b(return|refund|exchange|warranty|policy)\b/i.test(query) && policyDetails
      ? `I found ${allRanked.length} matching in-stock item${allRanked.length === 1 ? "" : "s"}. Product policy: ${policyDetails}`
      : `I found ${allRanked.length} matching product${allRanked.length === 1 ? "" : "s"} from the live catalog.`;
  } else if (intent.budget !== undefined && terms.length === 0) {
    // Budget-only query like "1000" or "under 1000" with no keywords
    if (allRanked.length > 0) {
      answer = `I found ${allRanked.length} product${allRanked.length === 1 ? "" : "s"} at or under ৳${intent.budget.toLocaleString("en-BD")}.`;
    } else {
      answer = `I couldn't find any products at or under ৳${intent.budget.toLocaleString("en-BD")}. Try a higher budget.`;
    }
  } else {
    answer = "I couldn't find matching products in the live catalog. Try a different keyword or budget.";
  }

  const products = allRanked.map(({ product }) => ({
    id: product.id,
    title: product.title,
    slug: product.slug,
    category: product.category,
    subCategory: product.subCategory,
    price: product.effectivePrice,
    regularPrice: product.regular_price,
    stock: product.stock,
    inStock: product.stock > 0,
    rating: product.realRating.average,
    reviewCount: product.realRating.count,
    imageUrl: product.images[0]?.url || null,
    shopName: product.Shop.name,
    highlights: product.highlights.slice(0, 3),
    suitableFor: product.suitableFor.slice(0, 3),
    returnPolicy: product.returnPolicy,
  }));

  return {
    answer,
    products,
    filters: intent,
    telemetry: {
      latencyMs,
      providerMode,
      inputTokens,
      outputTokens,
      groundedHit,
    },
  };
};
