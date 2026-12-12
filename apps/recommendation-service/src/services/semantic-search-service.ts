import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

// Configuration constants
const EMBEDDING_DIM = 384; // Using 384-dim for deterministic local embeddings
const SEMANTIC_SIMILARITY_THRESHOLD = 0.3;
const MAX_SEMANTIC_RESULTS = 50;
const MAX_LEXICAL_RESULTS = 50;

/**
 * Deterministic local embedding function
 * Uses a simple hash-based approach for consistent embeddings without external API keys
 */
function generateDeterministicEmbedding(text: string): Float32Array {
  const embedding = new Float32Array(EMBEDDING_DIM);

  // Simple hash-based deterministic embedding
  // In production, this would be replaced with a proper model (sentence-transformers, OpenAI, etc.)
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash) + text.charCodeAt(i);
    hash |= 0; // Convert to 32bit integer
  }

  // Use multiple hash seeds for different dimensions
  for (let dim = 0; dim < EMBEDDING_DIM; dim++) {
    let seedHash = hash;
    // Mix in dimension index for variation
    seedHash = ((seedHash << 5) - seedHash) + dim;
    seedHash |= 0;

    // Use sin/cos for pseudo-random distribution between -1 and 1
    embedding[dim] = Math.sin(seedHash * 0.000001) * 0.5 + Math.cos(seedHash * 0.000002) * 0.5;
  }

  // Normalize to unit vector
  let magnitude = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    magnitude += embedding[i] * embedding[i];
  }
  magnitude = Math.sqrt(magnitude);

  if (magnitude > 0) {
    for (let i = 0; i < EMBEDDING_DIM; i++) {
      embedding[i] /= magnitude;
    }
  }

  return embedding;
}

/**
 * Compute cosine similarity between two vectors
 */
function cosineSimilarity(vecA: Float32Array, vecB: Float32Array): number {
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }

  normA = Math.sqrt(normA);
  normB = Math.sqrt(normB);

  if (normA === 0 || normB === 0) return 0;

  return dotProduct / (normA * normB);
}

/**
 * Extract semantic keywords from product text
 */
function extractSemanticKeywords(text: string): string[] {
  const stopWords = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
    'by', 'from', 'up', 'about', 'into', 'through', 'during', 'before', 'after',
    'above', 'below', 'between', 'among', 'this', 'that', 'these', 'those', 'is',
    'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does',
    'did', 'will', 'would', 'could', 'should', 'may', 'might', 'must', 'can', 'i',
    'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him', 'her', 'us', 'them', 'my',
    'your', 'his', 'its', 'our', 'their', 'mine', 'yours', 'hers', 'ours', 'theirs'
  ]);

  const words = text.toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(word => word.length > 2 && !stopWords.has(word));

  // Count frequencies
  const freq = new Map<string, number>();
  for (const word of words) {
    freq.set(word, (freq.get(word) || 0) + 1);
  }

  // Return top keywords by frequency
  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([word]) => word);
}

/**
 * Extract intent tags from query/product text
 */
function extractIntentTags(text: string): string[] {
  const intentPatterns: Record<string, RegExp[]> = {
    'buy': [/buy|purchase|order|get|acquire|shop/i],
    'compare': [/compare|vs|versus|difference|better|best|top/i],
    'gift': [/gift|present|birthday|anniversary|holiday/i],
    'cheap': [/cheap|budget|affordable|low.price|inexpensive|discount|sale/i],
    'premium': [/premium|luxury|high.end|quality|best|professional/i],
    'review': [/review|rating|feedback|opinion|testimonial/i],
    'specs': [/spec|specification|feature|detail|parameter|technical/i],
    'shipping': [/ship|deliver|delivery|shipping|fast|express/i],
    'size': [/size|fit|dimension|measure|large|small|medium|xl|xs/i],
    'color': [/color|colour|black|white|red|blue|green|yellow|pink|grey|gray/i],
  };

  const tags: string[] = [];
  for (const [tag, patterns] of Object.entries(intentPatterns)) {
    for (const pattern of patterns) {
      if (pattern.test(text)) {
        tags.push(tag);
        break;
      }
    }
  }

  return tags;
}

/**
 * Enrich a product with semantic keywords, intent tags, and embedding
 */
export async function enrichProductSearchIndex(productId: string): Promise<void> {
  const product = await prisma.products.findUnique({
    where: { id: productId },
    select: {
      id: true,
      title: true,
      short_description: true,
      detailed_description: true,
      category: true,
      subCategory: true,
      tags: true,
      brand: true,
      highlights: true,
    },
  });

  if (!product || product.isDeleted) {
    return;
  }

  // Combine all text for analysis
  const combinedText = [
    product.title,
    product.short_description,
    product.detailed_description,
    product.category,
    product.subCategory,
    product.tags || '',
    product.brand || '',
    ...(product.highlights || []),
  ].join(' ');

  // Extract semantic keywords
  const semanticKeywords = extractSemanticKeywords(combinedText);

  // Extract intent tags
  const intentTags = extractIntentTags(combinedText);

  // Generate embedding
  const embedding = generateDeterministicEmbedding(combinedText);

  // Upsert to product_search_indexes
  await prisma.product_search_indexes.upsert({
    where: { productId },
    update: {
      semanticKeywords,
      intentTags,
      embeddingVector: Array.from(embedding),
      embeddingDim: EMBEDDING_DIM,
      lastEnrichedAt: new Date(),
    },
    create: {
      productId,
      semanticKeywords,
      intentTags,
      embeddingVector: Array.from(embedding),
      embeddingDim: EMBEDDING_DIM,
    },
  });
}

/**
 * Batch enrich all active products
 */
export async function batchEnrichProducts(shopId?: string): Promise<{ processed: number; failed: number }> {
  const where: any = {
    status: 'Active',
    isDeleted: { not: true },
  };

  if (shopId) {
    where.shopId = shopId;
  }

  const products = await prisma.products.findMany({
    where,
    select: { id: true },
  });

  let processed = 0;
  let failed = 0;

  for (const product of products) {
    try {
      await enrichProductSearchIndex(product.id);
      processed++;
    } catch (error) {
      console.error(`Failed to enrich product ${product.id}:`, error);
      failed++;
    }
  }

  return { processed, failed };
}

/**
 * Hybrid search combining lexical + semantic + intent matching
 */
export async function hybridSearch(
  query: string,
  options: {
    limit?: number;
    offset?: number;
    category?: string;
    shopId?: string;
    minPrice?: number;
    maxPrice?: number;
  } = {}
): Promise<{
  products: any[];
  total: number;
  searchMode: 'hybrid' | 'semantic' | 'lexical';
  latencyMs: number;
}> {
  const startTime = Date.now();
  const limit = options.limit || 20;
  const offset = options.offset || 0;

  // Normalize query
  const normalizedQuery = query.toLowerCase().trim();

  // Extract intent tags from query
  const queryIntentTags = extractIntentTags(query);

  // Generate query embedding
  const queryEmbedding = generateDeterministicEmbedding(query);

  // 1. Lexical search (existing approach - title/category/tags matching)
  const lexicalResults = await prisma.products.findMany({
    where: {
      status: 'Active',
      isDeleted: { not: true },
      OR: [
        { title: { contains: normalizedQuery, mode: 'insensitive' } },
        { short_description: { contains: normalizedQuery, mode: 'insensitive' } },
        { category: { contains: normalizedQuery, mode: 'insensitive' } },
        { subCategory: { contains: normalizedQuery, mode: 'insensitive' } },
        { tags: { contains: normalizedQuery, mode: 'insensitive' } },
        { brand: { contains: normalizedQuery, mode: 'insensitive' } },
      ],
      ...(options.category ? { category: options.category } : {}),
      ...(options.shopId ? { shopId: options.shopId } : {}),
      ...(options.minPrice || options.maxPrice ? {
        sale_price: {
          ...(options.minPrice ? { gte: options.minPrice } : {}),
          ...(options.maxPrice ? { lte: options.maxPrice } : {}),
        },
      } : {}),
    },
    take: MAX_LEXICAL_RESULTS,
    skip: 0,
    select: {
      id: true,
      title: true,
      slug: true,
      category: true,
      subCategory: true,
      short_description: true,
      images: true,
      sale_price: true,
      regular_price: true,
      ratings: true,
      shopId: true,
    },
  });

  // 2. Semantic search using embeddings
  const searchIndexes = await prisma.product_search_indexes.findMany({
    where: {
      embeddingVector: { not: [] },
      product: {
        status: 'Active',
        isDeleted: { not: true },
        ...(options.category ? { category: options.category } : {}),
        ...(options.shopId ? { shopId: options.shopId } : {}),
        ...(options.minPrice || options.maxPrice ? {
          sale_price: {
            ...(options.minPrice ? { gte: options.minPrice } : {}),
            ...(options.maxPrice ? { lte: options.maxPrice } : {}),
          },
        } : {}),
      },
    },
    take: MAX_SEMANTIC_RESULTS,
    include: {
      product: {
        select: {
          id: true,
          title: true,
          slug: true,
          category: true,
          subCategory: true,
          short_description: true,
          images: true,
          sale_price: true,
          regular_price: true,
          ratings: true,
          shopId: true,
        },
      },
    },
  });

  // Score semantic results
  const semanticScored = searchIndexes
    .map(idx => {
      const embedding = new Float32Array(idx.embeddingVector);
      const similarity = cosineSimilarity(queryEmbedding, embedding);
      return {
        ...idx.product,
        semanticScore: similarity,
      };
    })
    .filter(r => r.semanticScore >= SEMANTIC_SIMILARITY_THRESHOLD)
    .sort((a, b) => b.semanticScore - a.semanticScore);

  // 3. Intent-tag matching
  const intentMatches = await prisma.product_search_indexes.findMany({
    where: {
      intentTags: { hasSome: queryIntentTags },
      product: {
        status: 'Active',
        isDeleted: { not: true },
        ...(options.category ? { category: options.category } : {}),
        ...(options.shopId ? { shopId: options.shopId } : {}),
        ...(options.minPrice || options.maxPrice ? {
          sale_price: {
            ...(options.minPrice ? { gte: options.minPrice } : {}),
            ...(options.maxPrice ? { lte: options.maxPrice } : {}),
          },
        } : {}),
      },
    },
    take: MAX_SEMANTIC_RESULTS,
    include: {
      product: {
        select: {
          id: true,
          title: true,
          slug: true,
          category: true,
          subCategory: true,
          short_description: true,
          images: true,
          sale_price: true,
          regular_price: true,
          ratings: true,
          shopId: true,
        },
      },
    },
  });

  // Score intent matches
  const intentScored = intentMatches.map(idx => {
    const matchingTags = idx.intentTags.filter(tag => queryIntentTags.includes(tag));
    const intentScore = matchingTags.length / Math.max(queryIntentTags.length, 1);
    return {
      ...idx.product,
      intentScore,
      matchingIntentTags: matchingTags,
    };
  }).filter(r => r.intentScore > 0);

  // 4. Combine and deduplicate results with hybrid scoring
  const combinedMap = new Map<string, any>();

  // Add lexical results (base score)
  for (const product of lexicalResults) {
    combinedMap.set(product.id, {
      ...product,
      lexicalScore: 1.0,
      semanticScore: 0,
      intentScore: 0,
      matchingIntentTags: [],
      hybridScore: 0.4, // Base lexical weight
    });
  }

  // Merge semantic scores
  for (const product of semanticScored) {
    const existing = combinedMap.get(product.id);
    if (existing) {
      existing.semanticScore = product.semanticScore;
      existing.hybridScore =
        0.4 * existing.lexicalScore +
        0.4 * product.semanticScore +
        0.2 * existing.intentScore;
    } else {
      combinedMap.set(product.id, {
        ...product,
        lexicalScore: 0,
        semanticScore: product.semanticScore,
        intentScore: 0,
        matchingIntentTags: [],
        hybridScore: 0.4 * product.semanticScore,
      });
    }
  }

  // Merge intent scores
  for (const product of intentScored) {
    const existing = combinedMap.get(product.id);
    if (existing) {
      existing.intentScore = product.intentScore;
      existing.matchingIntentTags = product.matchingIntentTags;
      existing.hybridScore =
        0.4 * existing.lexicalScore +
        0.4 * existing.semanticScore +
        0.2 * product.intentScore;
    } else {
      combinedMap.set(product.id, {
        ...product,
        lexicalScore: 0,
        semanticScore: 0,
        intentScore: product.intentScore,
        matchingIntentTags: product.matchingIntentTags,
        hybridScore: 0.2 * product.intentScore,
      });
    }
  }

  // Sort by hybrid score
  const sortedResults = Array.from(combinedMap.values())
    .sort((a, b) => b.hybridScore - a.hybridScore)
    .slice(offset, offset + limit);

  const latencyMs = Date.now() - startTime;

  // Determine search mode
  const hasSemantic = semanticScored.length > 0;
  const hasIntent = intentScored.length > 0;
  const hasLexical = lexicalResults.length > 0;

  let searchMode: 'hybrid' | 'semantic' | 'lexical' = 'lexical';
  if (hasSemantic && hasLexical) searchMode = 'hybrid';
  else if (hasSemantic) searchMode = 'semantic';

  return {
    products: sortedResults,
    total: combinedMap.size,
    searchMode,
    latencyMs,
  };
}

/**
 * Log search telemetry
 */
export async function logSearchTelemetry(data: {
  query: string;
  normalizedQuery: string;
  intentTags: string[];
  resultsCount: number;
  zeroResults: boolean;
  searchMode: string;
  userId?: string;
  sessionKey?: string;
  ipAddress?: string;
  userAgent?: string;
  latencyMs: number;
  clickedProductId?: string;
}): Promise<void> {
  await prisma.search_telemetry_logs.create({
    data: {
      query: data.query,
      normalizedQuery: data.normalizedQuery,
      intentTags: data.intentTags,
      resultsCount: data.resultsCount,
      zeroResults: data.zeroResults,
      searchMode: data.searchMode,
      userId: data.userId,
      sessionKey: data.sessionKey,
      ipAddress: data.ipAddress,
      userAgent: data.userAgent,
      latencyMs: data.latencyMs,
      clickedProductId: data.clickedProductId,
    },
  });
}

/**
 * Get zero-result queries (unmet demand)
 */
export async function getZeroResultQueries(limit: number = 50): Promise<any[]> {
  return prisma.search_telemetry_logs.findMany({
    where: {
      zeroResults: true,
      createdAt: {
        gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000), // Last 30 days
      },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      query: true,
      normalizedQuery: true,
      intentTags: true,
      searchMode: true,
      createdAt: true,
      userId: true,
      sessionKey: true,
    },
  });
}

/**
 * Get search analytics for admin panel
 */
export async function getSearchAnalytics(): Promise<{
  totalSearches: number;
  semanticHitRate: number;
  lexicalHitRate: number;
  hybridHitRate: number;
  zeroResultRate: number;
  avgLatencyMs: number;
  topZeroQueries: { query: string; count: number }[];
  searchModeDistribution: { mode: string; count: number }[];
}> {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [
    totalSearches,
    semanticSearches,
    lexicalSearches,
    hybridSearches,
    zeroResults,
    avgLatency,
    zeroQueries,
    modeDistribution,
  ] = await Promise.all([
    prisma.search_telemetry_logs.count({
      where: { createdAt: { gte: thirtyDaysAgo } },
    }),
    prisma.search_telemetry_logs.count({
      where: { searchMode: 'semantic', createdAt: { gte: thirtyDaysAgo }, resultsCount: { gt: 0 } },
    }),
    prisma.search_telemetry_logs.count({
      where: { searchMode: 'lexical', createdAt: { gte: thirtyDaysAgo }, resultsCount: { gt: 0 } },
    }),
    prisma.search_telemetry_logs.count({
      where: { searchMode: 'hybrid', createdAt: { gte: thirtyDaysAgo }, resultsCount: { gt: 0 } },
    }),
    prisma.search_telemetry_logs.count({
      where: { zeroResults: true, createdAt: { gte: thirtyDaysAgo } },
    }),
    prisma.search_telemetry_logs.aggregate({
      where: { createdAt: { gte: thirtyDaysAgo } },
      _avg: { latencyMs: true },
    }),
    prisma.search_telemetry_logs.groupBy({
      by: ['normalizedQuery'],
      where: { zeroResults: true, createdAt: { gte: thirtyDaysAgo } },
      _count: { normalizedQuery: true },
      orderBy: { _count: { normalizedQuery: 'desc' } },
      take: 10,
    }),
    prisma.search_telemetry_logs.groupBy({
      by: ['searchMode'],
      where: { createdAt: { gte: thirtyDaysAgo } },
      _count: { searchMode: true },
    }),
  ]);

  const semanticTotal = await prisma.search_telemetry_logs.count({
    where: { searchMode: 'semantic', createdAt: { gte: thirtyDaysAgo } },
  });
  const lexicalTotal = await prisma.search_telemetry_logs.count({
    where: { searchMode: 'lexical', createdAt: { gte: thirtyDaysAgo } },
  });
  const hybridTotal = await prisma.search_telemetry_logs.count({
    where: { searchMode: 'hybrid', createdAt: { gte: thirtyDaysAgo } },
  });

  return {
    totalSearches,
    semanticHitRate: semanticTotal > 0 ? (semanticSearches / semanticTotal) * 100 : 0,
    lexicalHitRate: lexicalTotal > 0 ? (lexicalSearches / lexicalTotal) * 100 : 0,
    hybridHitRate: hybridTotal > 0 ? (hybridSearches / hybridTotal) * 100 : 0,
    zeroResultRate: totalSearches > 0 ? (zeroResults / totalSearches) * 100 : 0,
    avgLatencyMs: avgLatency._avg.latencyMs || 0,
    topZeroQueries: zeroQueries.map(q => ({
      query: q.normalizedQuery,
      count: q._count.normalizedQuery,
    })),
    searchModeDistribution: modeDistribution.map(m => ({
      mode: m.searchMode,
      count: m._count.searchMode,
    })),
  };
}

/**
 * Trigger re-index of all products
 */
export async function reindexAllProducts(shopId?: string): Promise<{ processed: number; failed: number }> {
  return batchEnrichProducts(shopId);
}