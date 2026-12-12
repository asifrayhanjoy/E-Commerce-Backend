import { PrismaClient, Prisma } from '@prisma/client';
import { semanticSearchService } from './semantic-search-service.js';

const prisma = new PrismaClient();

export interface VisualDescriptor {
  dominantColors: string[];
  colorHistogram: number[];
  objectCategory: string;
  styleAttributes: string[];
  materialAttributes: string[];
  caption?: string;
}

export interface VisualSearchInput {
  imageBase64?: string;
  imageUrl?: string;
  budgetMin?: number;
  budgetMax?: number;
  category?: string;
  subCategory?: string;
  limit?: number;
}

export interface VisualSearchResult {
  product: any;
  similarityScore: number;
  matchExplanations: string[];
  visualMatchDetails: {
    colorMatch: number;
    categoryMatch: boolean;
    styleMatch: number;
  };
}

export interface VisualSearchTelemetry {
  queryFingerprint: string;
  searchMode: 'visual';
  imageSource: 'base64' | 'url';
  hasConstraints: boolean;
  resultsCount: number;
  latencyMs: number;
  userId?: string;
  sessionKey?: string;
  ipAddress?: string;
  userAgent?: string;
}

const VISUAL_EMBEDDING_DIM = 384;
const COLOR_HISTOGRAM_BINS = 64;

// Deterministic color extraction from base64 image (simulated - in production would use sharp/canvas)
function extractColorHistogram(base64: string): number[] {
  // In production: use sharp to decode image and compute actual histogram
  // For deterministic fallback: generate pseudo-random but consistent histogram from base64 hash
  const hash = simpleHash(base64);
  const histogram = new Array(COLOR_HISTOGRAM_BINS).fill(0);

  for (let i = 0; i < COLOR_HISTOGRAM_BINS; i++) {
    // Deterministic pseudo-random values based on hash
    const seed = (hash + i * 31) % 1000000;
    histogram[i] = (seed % 100) / 100;
  }

  // Normalize
  const sum = histogram.reduce((a, b) => a + b, 0);
  return histogram.map(v => v / sum);
}

function simpleHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash);
}

function getDominantColors(histogram: number[]): string[] {
  const colorNames = [
    'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink',
    'brown', 'gray', 'black', 'white', 'teal', 'magenta', 'lime', 'maroon',
    'navy', 'olive', 'silver', 'gold', 'coral', 'indigo', 'violet', 'turquoise'
  ];

  const sortedIndices = histogram
    .map((v, i) => ({ index: i, value: v }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 5)
    .map(x => x.index);

  return sortedIndices.map(i => colorNames[i % colorNames.length]);
}

function inferCategoryFromColors(colors: string[]): string {
  // Simple rule-based category inference from dominant colors
  const colorCategoryMap: Record<string, string[]> = {
    'electronics': ['black', 'gray', 'silver', 'white', 'blue'],
    'fashion': ['black', 'white', 'blue', 'red', 'pink', 'brown'],
    'home': ['white', 'gray', 'brown', 'beige', 'green'],
    'sports': ['red', 'blue', 'black', 'white', 'green'],
    'beauty': ['pink', 'white', 'gold', 'purple', 'red'],
    'books': ['blue', 'red', 'black', 'white', 'brown'],
  };

  let bestCategory = 'general';
  let bestScore = 0;

  for (const [category, catColors] of Object.entries(colorCategoryMap)) {
    const score = colors.filter(c => catColors.includes(c)).length;
    if (score > bestScore) {
      bestScore = score;
      bestCategory = category;
    }
  }

  return bestCategory;
}

function inferStyleAttributes(colors: string[]): string[] {
  const styles: string[] = [];

  if (colors.includes('black') && colors.includes('white')) styles.push('minimalist');
  if (colors.includes('gold') || colors.includes('silver')) styles.push('premium');
  if (colors.includes('red') || colors.includes('orange')) styles.push('bold');
  if (colors.includes('blue') || colors.includes('green')) styles.push('calm');
  if (colors.includes('pink') || colors.includes('purple')) styles.push('playful');
  if (colors.includes('brown') || colors.includes('beige')) styles.push('natural');

  return styles.length > 0 ? styles : ['versatile'];
}

function inferMaterialAttributes(colors: string[]): string[] {
  const materials: string[] = [];

  if (colors.includes('silver') || colors.includes('gray')) materials.push('metal');
  if (colors.includes('brown') || colors.includes('beige')) materials.push('leather');
  if (colors.includes('white') || colors.includes('black')) materials.push('plastic');
  if (colors.includes('blue') || colors.includes('green')) materials.push('fabric');

  return materials.length > 0 ? materials : ['mixed'];
}

// Optional: OpenAI Vision LLM captioning (when OPENAI_API_KEY is present)
async function getVisionCaption(base64: string): Promise<string | undefined> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return undefined;

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this product image in 1-2 sentences focusing on visual attributes: colors, style, category, materials. Be concise.' },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64}` } }
            ]
          }
        ],
        max_tokens: 100,
        temperature: 0.1,
      }),
    });

    if (!response.ok) return undefined;
    const data = await response.json();
    return data.choices?.[0]?.message?.content?.trim();
  } catch {
    return undefined;
  }
}

function generateVisualEmbedding(descriptor: VisualDescriptor): number[] {
  // Generate a 384-dim deterministic embedding from visual descriptors
  // This fuses with the existing semantic search pipeline
  const embedding = new Array(VISUAL_EMBEDDING_DIM).fill(0);

  // Color histogram contributes to first 64 dimensions
  for (let i = 0; i < Math.min(COLOR_HISTOGRAM_BINS, VISUAL_EMBEDDING_DIM); i++) {
    embedding[i] = descriptor.colorHistogram[i] || 0;
  }

  // Category hash contributes to next dimensions
  const categoryHash = simpleHash(descriptor.objectCategory);
  for (let i = 0; i < 32; i++) {
    embedding[64 + i] = ((categoryHash >> i) & 1) * 0.1;
  }

  // Style attributes
  const styleHash = simpleHash(descriptor.styleAttributes.join(','));
  for (let i = 0; i < 32; i++) {
    embedding[96 + i] = ((styleHash >> i) & 1) * 0.1;
  }

  // Material attributes
  const materialHash = simpleHash(descriptor.materialAttributes.join(','));
  for (let i = 0; i < 32; i++) {
    embedding[128 + i] = ((materialHash >> i) & 1) * 0.1;
  }

  // Caption hash (if available)
  if (descriptor.caption) {
    const captionHash = simpleHash(descriptor.caption);
    for (let i = 0; i < 64; i++) {
      embedding[160 + i] = ((captionHash >> i) & 1) * 0.05;
    }
  }

  // Normalize to unit vector
  const norm = Math.sqrt(embedding.reduce((sum, val) => sum + val * val, 0));
  return norm > 0 ? embedding.map(v => v / norm) : embedding;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

function generateMatchExplanations(
  queryDescriptor: VisualDescriptor,
  product: any,
  colorMatch: number,
  categoryMatch: boolean,
  styleMatch: number
): string[] {
  const explanations: string[] = [];

  if (colorMatch > 0.7) {
    explanations.push(`Strong color match (${Math.round(colorMatch * 100)}% similarity)`);
  } else if (colorMatch > 0.4) {
    explanations.push(`Moderate color tone match`);
  }

  if (categoryMatch) {
    explanations.push(`Matched category: ${queryDescriptor.objectCategory}`);
  }

  if (styleMatch > 0.6) {
    explanations.push(`Similar style: ${queryDescriptor.styleAttributes.join(', ')}`);
  }

  if (queryDescriptor.materialAttributes.length > 0) {
    explanations.push(`Material cues: ${queryDescriptor.materialAttributes.join(', ')}`);
  }

  if (explanations.length === 0) {
    explanations.push('Visual similarity detected');
  }

  return explanations;
}

export async function analyzeImage(input: VisualSearchInput): Promise<VisualDescriptor> {
  const base64 = input.imageBase64 || '';

  // Extract visual descriptors (deterministic local fallback)
  const colorHistogram = extractColorHistogram(base64);
  const dominantColors = getDominantColors(colorHistogram);
  const objectCategory = input.category || inferCategoryFromColors(dominantColors);
  const styleAttributes = inferStyleAttributes(dominantColors);
  const materialAttributes = inferMaterialAttributes(dominantColors);

  // Optional vision LLM captioning
  const caption = await getVisionCaption(base64);

  return {
    dominantColors,
    colorHistogram,
    objectCategory,
    styleAttributes,
    materialAttributes,
    caption,
  };
}

export async function visualSearch(input: VisualSearchInput, userContext?: { userId?: string; sessionKey?: string; ipAddress?: string; userAgent?: string }): Promise<VisualSearchResult[]> {
  const startTime = Date.now();

  // Step 1: Analyze image to get visual descriptors
  const descriptor = await analyzeImage(input);

  // Step 2: Generate visual embedding
  const visualEmbedding = generateVisualEmbedding(descriptor);

  // Step 3: Fetch candidate products from database
  // Apply budget/category filters at DB level
  const where: Prisma.productsWhereInput = {
    status: 'Active',
    isDeleted: false,
  };

  if (input.budgetMin !== undefined || input.budgetMax !== undefined) {
    where.sale_price = {};
    if (input.budgetMin !== undefined) where.sale_price.gte = input.budgetMin;
    if (input.budgetMax !== undefined) where.sale_price.lte = input.budgetMax;
  }

  if (input.category) {
    where.category = input.category;
  }

  if (input.subCategory) {
    where.subCategory = input.subCategory;
  }

  const limit = input.limit || 20;
  const candidates = await prisma.products.findMany({
    where,
    take: limit * 3, // Fetch more for re-ranking
    include: {
      searchIndex: true,
    },
  });

  // Step 4: Score candidates using visual embedding + semantic search index
  const results: VisualSearchResult[] = [];

  for (const product of candidates) {
    let similarityScore = 0;
    let colorMatch = 0;
    let categoryMatch = false;
    let styleMatch = 0;

    // If product has semantic search index with embedding, use hybrid scoring
    if (product.searchIndex?.embeddingVector && product.searchIndex.embeddingVector.length === VISUAL_EMBEDDING_DIM) {
      const semanticSimilarity = cosineSimilarity(visualEmbedding, product.searchIndex.embeddingVector as number[]);

      // Color match from dominant colors
      const productColors = product.colors ? product.colors.split(',').map((c: string) => c.trim().toLowerCase()) : [];
      const colorOverlap = descriptor.dominantColors.filter(c => productColors.includes(c)).length;
      colorMatch = productColors.length > 0 ? colorOverlap / Math.max(productColors.length, descriptor.dominantColors.length) : 0;

      // Category match
      categoryMatch = product.category?.toLowerCase() === descriptor.objectCategory.toLowerCase();

      // Style match from intent tags
      const productStyles = product.searchIndex.intentTags || [];
      const styleOverlap = descriptor.styleAttributes.filter(s => productStyles.includes(s)).length;
      styleMatch = productStyles.length > 0 ? styleOverlap / Math.max(productStyles.length, descriptor.styleAttributes.length) : 0;

      // Combined score: 50% semantic, 25% color, 15% category, 10% style
      similarityScore =
        semanticSimilarity * 0.5 +
        colorMatch * 0.25 +
        (categoryMatch ? 0.15 : 0) +
        styleMatch * 0.1;
    } else {
      // Fallback: color + category only
      const productColors = product.colors ? product.colors.split(',').map((c: string) => c.trim().toLowerCase()) : [];
      const colorOverlap = descriptor.dominantColors.filter(c => productColors.includes(c)).length;
      colorMatch = productColors.length > 0 ? colorOverlap / Math.max(productColors.length, descriptor.dominantColors.length) : 0;
      categoryMatch = product.category?.toLowerCase() === descriptor.objectCategory.toLowerCase();

      similarityScore = colorMatch * 0.7 + (categoryMatch ? 0.3 : 0);
    }

    if (similarityScore > 0.1) { // Minimum threshold
      results.push({
        product,
        similarityScore,
        matchExplanations: generateMatchExplanations(descriptor, product, colorMatch, categoryMatch, styleMatch),
        visualMatchDetails: {
          colorMatch,
          categoryMatch,
          styleMatch,
        },
      });
    }
  }

  // Sort by similarity score descending
  results.sort((a, b) => b.similarityScore - a.similarityScore);

  // Limit results
  const finalResults = results.slice(0, limit);

  // Step 5: Log telemetry
  const latencyMs = Date.now() - startTime;
  await logVisualSearchTelemetry({
    queryFingerprint: simpleHash(JSON.stringify(input)).toString(36),
    searchMode: 'visual',
    imageSource: input.imageBase64 ? 'base64' : 'url',
    hasConstraints: !!(input.budgetMin || input.budgetMax || input.category || input.subCategory),
    resultsCount: finalResults.length,
    latencyMs,
    ...userContext,
  });

  return finalResults;
}

async function logVisualSearchTelemetry(telemetry: VisualSearchTelemetry): Promise<void> {
  try {
    await prisma.search_telemetry_logs.create({
      data: {
        query: `visual_search:${telemetry.queryFingerprint}`,
        normalizedQuery: `visual_search:${telemetry.queryFingerprint}`,
        intentTags: ['visual_search'],
        resultsCount: telemetry.resultsCount,
        zeroResults: telemetry.resultsCount === 0,
        searchMode: 'hybrid', // visual uses hybrid pipeline
        userId: telemetry.userId,
        sessionKey: telemetry.sessionKey,
        ipAddress: telemetry.ipAddress,
        userAgent: telemetry.userAgent,
        latencyMs: telemetry.latencyMs,
      },
    });
  } catch (error) {
    console.error('Failed to log visual search telemetry:', error);
  }
}

export async function getVisualSearchAnalytics(days: number = 30): Promise<any> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const logs = await prisma.search_telemetry_logs.findMany({
    where: {
      searchMode: 'hybrid',
      intentTags: { has: 'visual_search' },
      createdAt: { gte: since },
    },
    orderBy: { createdAt: 'desc' },
  });

  const totalSearches = logs.length;
  const zeroResultSearches = logs.filter(l => l.zeroResults).length;
  const avgLatency = logs.reduce((sum, l) => sum + l.latencyMs, 0) / totalSearches || 0;
  const avgResults = logs.reduce((sum, l) => sum + l.resultsCount, 0) / totalSearches || 0;

  return {
    totalSearches,
    zeroResultRate: totalSearches > 0 ? zeroResultSearches / totalSearches : 0,
    avgLatencyMs: Math.round(avgLatency),
    avgResultsPerSearch: Math.round(avgResults * 100) / 100,
    periodDays: days,
  };
}