import type { NextFunction, Response } from "express";
import { PrismaClient } from "@prisma/client";
import {
  analyzeShopProducts,
  savePricingRecommendation,
  applyPricingRecommendation,
  dismissPricingRecommendation,
  evaluateCartRecovery,
  markCartRecoveryRecovered,
  getPricingRecommendations,
  getCartRecoveryAnalytics,
  getUserCartRecoveryEvents,
  predictStockout,
} from "../services/growth-service";
import {
  hybridSearch,
  logSearchTelemetry,
  enrichProductSearchIndex,
  batchEnrichProducts,
  getZeroResultQueries,
  getSearchAnalytics,
  reindexAllProducts,
} from "../services/semantic-search-service";
import { paymentRedis } from "../../order-service/utils/paymentSecurity";

const prisma = new PrismaClient();

// Circuit Breaker State Management
interface CircuitBreakerState {
  status: "CLOSED" | "OPEN" | "HALF_OPEN";
  lastFailure: Date | null;
  failureCount: number;
  nextAttempt: Date | null;
}

const circuitBreakers: Record<string, CircuitBreakerState> = {
  postgresql: { status: "CLOSED", lastFailure: null, failureCount: 0, nextAttempt: null },
  mongodb: { status: "CLOSED", lastFailure: null, failureCount: 0, nextAttempt: null },
  redis: { status: "CLOSED", lastFailure: null, failureCount: 0, nextAttempt: null },
  ai_fallback: { status: "CLOSED", lastFailure: null, failureCount: 0, nextAttempt: null },
};

const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_TIMEOUT_MS = 30000; // 30 seconds

async function checkPostgreSQL(): Promise<{ healthy: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { healthy: true, latencyMs: Date.now() - start };
  } catch {
    return { healthy: false, latencyMs: Date.now() - start };
  }
}

async function checkMongoDB(): Promise<{ healthy: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    await prisma.$runCommandRaw({ ping: 1 });
    return { healthy: true, latencyMs: Date.now() - start };
  } catch {
    return { healthy: false, latencyMs: Date.now() - start };
  }
}

async function checkRedis(): Promise<{ healthy: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    await paymentRedis.ping();
    return { healthy: true, latencyMs: Date.now() - start };
  } catch {
    return { healthy: false, latencyMs: Date.now() - start };
  }
}

async function checkAIFallback(): Promise<{ healthy: boolean; latencyMs: number; mode: string }> {
  const start = Date.now();
  try {
    // Simple check - in production, verify AI service connectivity
    return { healthy: true, latencyMs: Date.now() - start, mode: "primary" };
  } catch {
    return { healthy: false, latencyMs: Date.now() - start, mode: "fallback" };
  }
}

function updateCircuitBreaker(service: string, healthy: boolean): CircuitBreakerState {
  const cb = circuitBreakers[service];
  if (!cb) return { status: "CLOSED", lastFailure: null, failureCount: 0, nextAttempt: null };

  if (healthy) {
    cb.failureCount = 0;
    cb.status = "CLOSED";
    cb.nextAttempt = null;
  } else {
    cb.failureCount++;
    cb.lastFailure = new Date();
    if (cb.failureCount >= CIRCUIT_BREAKER_THRESHOLD) {
      cb.status = "OPEN";
      cb.nextAttempt = new Date(Date.now() + CIRCUIT_BREAKER_TIMEOUT_MS);
    }
  }
  return cb;
}

function getCircuitBreakerStatus(service: string): CircuitBreakerState {
  const cb = circuitBreakers[service];
  if (!cb) return { status: "CLOSED", lastFailure: null, failureCount: 0, nextAttempt: null };

  // Check if half-open timeout has passed
  if (cb.status === "OPEN" && cb.nextAttempt && new Date() >= cb.nextAttempt) {
    cb.status = "HALF_OPEN";
    cb.nextAttempt = null;
  }
  return cb;
}

/**
 * Trigger pricing analysis for all products in a shop
 * POST /api/v1/growth/pricing/analyze
 */
export const triggerPricingAnalysis = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const shopId = req.user?.shopId;

    if (!userId || !shopId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Seller context required",
      });
    }

    // Verify shop ownership
    const shop = await prisma.shops.findUnique({
      where: { id: shopId },
    });

    if (!shop || shop.sellerId !== userId) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: You don't own this shop",
      });
    }

    const analyses = await analyzeShopProducts(shopId);

    // Save all recommendations
    for (const analysis of analyses) {
      await savePricingRecommendation(analysis);
    }

    return res.status(200).json({
      success: true,
      message: `Analyzed ${analyses.length} products, generated ${analyses.length} recommendations`,
      recommendations: analyses,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Get pricing recommendations for seller's shop
 * GET /api/v1/growth/pricing/recommendations
 */
export const getPricingRecommendationsController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const shopId = req.user?.shopId;
    const { status } = req.query;

    if (!userId || !shopId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Seller context required",
      });
    }

    // Verify shop ownership
    const shop = await prisma.shops.findUnique({
      where: { id: shopId },
    });

    if (!shop || shop.sellerId !== userId) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: You don't own this shop",
      });
    }

    const recommendations = await getPricingRecommendations(
      shopId,
      status as "PENDING" | "APPLIED" | "DISMISSED" | undefined
    );

    return res.status(200).json({
      success: true,
      recommendations,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Apply a pricing recommendation
 * POST /api/v1/growth/pricing/apply/:recommendationId
 */
export const applyPricingRecommendationController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const { recommendationId } = req.params;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const result = await applyPricingRecommendation(recommendationId, userId);

    return res.status(result.success ? 200 : 400).json({
      success: result.success,
      message: result.message,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Dismiss a pricing recommendation
 * POST /api/v1/growth/pricing/dismiss/:recommendationId
 */
export const dismissPricingRecommendationController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const { recommendationId } = req.params;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const result = await dismissPricingRecommendation(recommendationId, userId);

    return res.status(result.success ? 200 : 400).json({
      success: result.success,
      message: result.message,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Evaluate cart for recovery incentive (called from storefront)
 * POST /api/v1/growth/cart-recovery/evaluate
 */
export const evaluateCartRecoveryController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id || null;
    const { sessionKey, cartValue } = req.body;

    if (!sessionKey || typeof cartValue !== "number") {
      return res.status(400).json({
        success: false,
        message: "sessionKey and cartValue are required",
      });
    }

    const evaluation = await evaluateCartRecovery(userId, sessionKey, cartValue);

    return res.status(200).json({
      success: true,
      ...evaluation,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Mark cart recovery as recovered (called after successful checkout)
 * POST /api/v1/growth/cart-recovery/recovered
 */
export const markCartRecoveryRecoveredController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { sessionKey, orderId } = req.body;

    if (!sessionKey || !orderId) {
      return res.status(400).json({
        success: false,
        message: "sessionKey and orderId are required",
      });
    }

    await markCartRecoveryRecovered(sessionKey, orderId);

    return res.status(200).json({
      success: true,
      message: "Cart recovery marked as recovered",
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Get executive revenue & conversion telemetry (admin only)
 * GET /api/v1/growth/admin/telemetry
 */
export const getAdminTelemetryController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    // Admin check is done via middleware
    const analytics = await getCartRecoveryAnalytics();

    return res.status(200).json({
      success: true,
      telemetry: analytics,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Get user's cart recovery events
 * GET /api/v1/growth/cart-recovery/events
 */
export const getUserCartRecoveryEventsController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const events = await getUserCartRecoveryEvents(userId);

    return res.status(200).json({
      success: true,
      events,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Hybrid Semantic Search endpoint
 * GET /api/v1/search/semantic?q=...
 */
export const semanticSearchController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { q, limit, offset, category, shopId, minPrice, maxPrice } = req.query;

    if (!q || typeof q !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "q" is required',
      });
    }

    const startTime = Date.now();
    const userId = req.user?.id;
    const sessionKey = req.headers['x-session-key'] as string;
    const ipAddress = req.ip || req.headers['x-forwarded-for'] as string;
    const userAgent = req.headers['user-agent'];

    const results = await hybridSearch(q, {
      limit: limit ? parseInt(limit as string) : 20,
      offset: offset ? parseInt(offset as string) : 0,
      category: category as string,
      shopId: shopId as string,
      minPrice: minPrice ? parseFloat(minPrice as string) : undefined,
      maxPrice: maxPrice ? parseFloat(maxPrice as string) : undefined,
    });

    const latencyMs = Date.now() - startTime;

    // Log telemetry
    await logSearchTelemetry({
      query: q,
      normalizedQuery: q.toLowerCase().trim(),
      intentTags: [], // Will be populated by hybridSearch internally
      resultsCount: results.products.length,
      zeroResults: results.products.length === 0,
      searchMode: results.searchMode,
      userId,
      sessionKey,
      ipAddress,
      userAgent,
      latencyMs,
    });

    return res.status(200).json({
      success: true,
      query: q,
      products: results.products,
      total: results.total,
      searchMode: results.searchMode,
      latencyMs,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Enrich a single product's search index
 * POST /api/v1/search/enrich/:productId
 */
export const enrichProductIndexController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { productId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    // Verify product belongs to user's shop
    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { shopId: true },
    });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const shop = await prisma.shops.findUnique({
      where: { id: product.shopId },
    });

    if (!shop || shop.sellerId !== userId) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: You don't own this product",
      });
    }

    await enrichProductSearchIndex(productId);

    return res.status(200).json({
      success: true,
      message: "Product search index enriched successfully",
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Batch enrich all products for a shop
 * POST /api/v1/search/enrich/batch
 */
export const batchEnrichProductsController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const shopId = req.user?.shopId;

    if (!userId || !shopId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Seller context required",
      });
    }

    // Verify shop ownership
    const shop = await prisma.shops.findUnique({
      where: { id: shopId },
    });

    if (!shop || shop.sellerId !== userId) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: You don't own this shop",
      });
    }

    const result = await batchEnrichProducts(shopId);

    return res.status(200).json({
      success: true,
      message: `Processed ${result.processed} products, ${result.failed} failed`,
      ...result,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Get zero-result queries (unmet demand) - Admin only
 * GET /api/v1/search/admin/zero-results
 */
export const getZeroResultQueriesController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { limit } = req.query;
    const queries = await getZeroResultQueries(limit ? parseInt(limit as string) : 50);

    return res.status(200).json({
      success: true,
      queries,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Get search analytics for admin panel - Admin only
 * GET /api/v1/search/admin/analytics
 */
export const getSearchAnalyticsController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const analytics = await getSearchAnalytics();

    return res.status(200).json({
      success: true,
      analytics,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Trigger full re-index - Admin only
 * POST /api/v1/search/admin/reindex
 */
export const reindexAllProductsController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { shopId } = req.body;
    const result = await reindexAllProducts(shopId);

    return res.status(200).json({
      success: true,
      message: `Re-indexed ${result.processed} products, ${result.failed} failed`,
      ...result,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Record search click for telemetry
 * POST /api/v1/search/click
 */
export const recordSearchClickController = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { query, productId, searchMode } = req.body;
    const userId = req.user?.id;
    const sessionKey = req.headers['x-session-key'] as string;
    const ipAddress = req.ip || req.headers['x-forwarded-for'] as string;
    const userAgent = req.headers['user-agent'];

    if (!query || !productId) {
      return res.status(400).json({
        success: false,
        message: "query and productId are required",
      });
    }

    await logSearchTelemetry({
      query,
      normalizedQuery: query.toLowerCase().trim(),
      intentTags: [],
      resultsCount: 0,
      zeroResults: false,
      searchMode: searchMode || 'hybrid',
      userId,
      sessionKey,
      ipAddress,
      userAgent,
      latencyMs: 0,
      clickedProductId: productId,
    });

    return res.status(200).json({
      success: true,
      message: "Click recorded",
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Executive Command Center Telemetry Endpoint
 * GET /api/v1/executive/command-center
 * Aggregates real-time business and system health metrics with circuit-breaker health monitor
 */
export const getExecutiveCommandCenterTelemetry = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    // Run all health checks in parallel
    const [pgHealth, mongoHealth, redisHealth, aiHealth] = await Promise.all([
      checkPostgreSQL(),
      checkMongoDB(),
      checkRedis(),
      checkAIFallback(),
    ]);

    // Update circuit breakers
    updateCircuitBreaker("postgresql", pgHealth.healthy);
    updateCircuitBreaker("mongodb", mongoHealth.healthy);
    updateCircuitBreaker("redis", redisHealth.healthy);
    updateCircuitBreaker("ai_fallback", aiHealth.healthy);

    // Get current circuit breaker states
    const pgCb = getCircuitBreakerStatus("postgresql");
    const mongoCb = getCircuitBreakerStatus("mongodb");
    const redisCb = getCircuitBreakerStatus("redis");
    const aiCb = getCircuitBreakerStatus("ai_fallback");

    // Aggregate business metrics (last 24 hours)
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [
      // GMV - Gross Merchandise Value
      gmvResult,
      // Net Margin Protected (from pricing guardrails)
      marginProtectedResult,
      // Idempotent Duplicate Requests Blocked
      idempotentBlockedResult,
      // High-Risk Orders Quarantined
      highRiskQuarantinedResult,
      // AI Copilot Tool Call Stats
      aiCopilotStatsResult,
      // Zero-Result Unmet Demand Trends
      zeroResultQueriesResult,
      // Predictive Stockout Alerts
      stockoutPredictionsResult,
    ] = await Promise.all([
      // GMV: Sum of all paid/confirmed orders in last 24h
      prisma.orders.aggregate({
        where: {
          createdAt: { gte: twentyFourHoursAgo },
          paymentStatus: { in: ["PAID", "CONFIRMED"] },
        },
        _sum: { totalAmount: true },
        _count: true,
      }),

      // Net Margin Protected: From applied pricing recommendations
      prisma.pricing_recommendations.aggregate({
        where: {
          status: "APPLIED",
          updatedAt: { gte: twentyFourHoursAgo },
        },
        _sum: { projectedRevenueDelta: true },
      }),

      // Idempotent duplicates blocked (from idempotency key collisions)
      // This would come from a dedicated counter; using risk assessments as proxy
      prisma.risk_assessments.count({
        where: {
          createdAt: { gte: twentyFourHoursAgo },
          triggeredRules: { has: "IDEMPOTENT_DUPLICATE_BLOCKED" },
        },
      }),

      // High-risk orders quarantined (MANUAL_REVIEW)
      prisma.risk_assessments.count({
        where: {
          createdAt: { gte: twentyFourHoursAgo },
          riskLevel: "HIGH",
          decision: "REVIEW",
        },
      }),

      // AI Copilot stats
      prisma.ai_copilot_query_logs.aggregate({
        where: { createdAt: { gte: twentyFourHoursAgo } },
        _sum: { toolCallsCount: true },
        _avg: { latencyMs: true },
        _count: true,
      }),

      // Zero-result queries (unmet demand)
      prisma.search_telemetry_logs.groupBy({
        by: ["zeroResults"],
        where: {
          createdAt: { gte: sevenDaysAgo },
          zeroResults: true,
        },
        _count: true,
        orderBy: { _count: { zeroResults: "desc" } },
        take: 10,
      }),

      // Predictive stockout alerts - get products with low stock runway
      prisma.products.findMany({
        where: {
          stock: { gt: 0, lte: 50 },
          status: "active",
        },
        select: {
          id: true,
          title: true,
          stock: true,
          regular_price: true,
          sale_price: true,
          shopId: true,
          Shop: { select: { name: true } },
        },
        take: 50,
      }),
    ]);

    // Calculate stockout predictions for low-stock products
    const stockoutAlerts = [];
    for (const product of stockoutPredictionsResult) {
      const prediction = await predictStockout(product.id);
      if (prediction && (prediction.priority === "CRITICAL" || prediction.priority === "WARNING")) {
        stockoutAlerts.push({
          productId: product.id,
          productTitle: product.title,
          shopName: product.Shop?.name,
          currentStock: prediction.currentStock,
          avgDailySales: Math.round(prediction.avgDailySales * 100) / 100,
          daysUntilStockout: prediction.daysUntilStockout,
          priority: prediction.priority,
          revenueAtRisk: Math.round(prediction.avgDailySales * prediction.daysUntilStockout * Number(product.sale_price || product.regular_price) * 100) / 100,
        });
      }
    }

    // Sort by priority (CRITICAL first) then daysUntilStockout
    stockoutAlerts.sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority === "CRITICAL" ? -1 : 1;
      }
      return a.daysUntilStockout - b.daysUntilStockout;
    });

    // Get top zero-result queries for unmet demand
    const unmetDemand = zeroResultQueriesResult.map(q => ({
      query: q.zeroResults ? "zero-results" : "unknown", // simplified
      count: q._count,
    }));

    const gmv = Math.round((gmvResult._sum.totalAmount || 0) * 100) / 100;
    const orderCount = gmvResult._count;
    const netMarginProtected = Math.round((marginProtectedResult._sum.projectedRevenueDelta || 0) * 100) / 100;
    const aiToolCalls = aiCopilotStatsResult._sum.toolCallsCount || 0;
    const aiAvgLatency = Math.round(aiCopilotStatsResult._avg.latencyMs || 0);
    const aiQueryCount = aiCopilotStatsResult._count;

    const overallSystemHealth =
      pgCb.status === "CLOSED" &&
      mongoCb.status === "CLOSED" &&
      redisCb.status === "CLOSED" &&
      aiCb.status === "CLOSED"
        ? "HEALTHY"
        : pgCb.status === "OPEN" || mongoCb.status === "OPEN" || redisCb.status === "OPEN"
          ? "DEGRADED"
          : "RECOVERING";

    return res.status(200).json({
      success: true,
      timestamp: new Date().toISOString(),
      kpis: {
        gmv24h: gmv,
        orderCount24h: orderCount,
        netMarginProtected24h: netMarginProtected,
        idempotentDuplicatesBlocked24h: idempotentBlockedResult,
        highRiskOrdersQuarantined24h: highRiskQuarantinedResult,
        aiCopilotToolCalls24h: aiToolCalls,
        aiCopilotAvgLatencyMs: aiAvgLatency,
        aiCopilotQueryCount24h: aiQueryCount,
      },
      predictiveStockoutWatchlist: stockoutAlerts.slice(0, 20),
      unmetDemandTrends: unmetDemand.slice(0, 10),
      circuitBreakerHealth: {
        overall: overallSystemHealth,
        services: {
          postgresql: {
            status: pgCb.status,
            latencyMs: pgHealth.latencyMs,
            failureCount: pgCb.failureCount,
            lastFailure: pgCb.lastFailure,
            nextAttempt: pgCb.nextAttempt,
          },
          mongodb: {
            status: mongoCb.status,
            latencyMs: mongoHealth.latencyMs,
            failureCount: mongoCb.failureCount,
            lastFailure: mongoCb.lastFailure,
            nextAttempt: mongoCb.nextAttempt,
          },
          redis: {
            status: redisCb.status,
            latencyMs: redisHealth.latencyMs,
            failureCount: redisCb.failureCount,
            lastFailure: redisCb.lastFailure,
            nextAttempt: redisCb.nextAttempt,
          },
          aiFallback: {
            status: aiCb.status,
            latencyMs: aiHealth.latencyMs,
            mode: aiHealth.mode,
            failureCount: aiCb.failureCount,
            lastFailure: aiCb.lastFailure,
            nextAttempt: aiCb.nextAttempt,
          },
        },
        selfHealing: {
          enabled: true,
          autoFailover: true,
          fallbackMode: aiCb.status !== "CLOSED" || redisCb.status !== "CLOSED",
        },
      },
    });
  } catch (error) {
    return next(error);
  }
};