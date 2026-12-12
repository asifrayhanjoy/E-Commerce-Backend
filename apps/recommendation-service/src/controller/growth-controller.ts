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

const prisma = new PrismaClient();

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