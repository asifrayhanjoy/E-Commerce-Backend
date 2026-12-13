import express, { Router } from "express";
import isAuthenticated from "../middleware/isAuthenticated";
import isSeller from "../../E-Commerce-BG/src/middleware/isSeller";
import isAdmin from "../../E-Commerce-BG/src/middleware/isAdmin";
import {
  getRecommendedProducts,
  postAiCopilot,
} from "../controller/controller";
import {
  triggerPricingAnalysis,
  getPricingRecommendationsController,
  applyPricingRecommendationController,
  dismissPricingRecommendationController,
  evaluateCartRecoveryController,
  markCartRecoveryRecoveredController,
  getAdminTelemetryController,
  getUserCartRecoveryEventsController,
  getExecutiveCommandCenterTelemetry,
  // Semantic Search controllers
  semanticSearchController,
  enrichProductIndexController,
  batchEnrichProductsController,
  getZeroResultQueriesController,
  getSearchAnalyticsController,
  reindexAllProductsController,
  recordSearchClickController,
} from "../controller/growth-controller";
import {
  postVisualSearch,
  postAnalyzeImage,
  getVisualSearchAnalyticsHandler,
} from "../controllers/visual-search-controller";
import {
  compareAndConfigure,
  getProductSpecs,
  checkLivePrice,
} from "../controllers/comparator-configurator-controller";

const router: Router = express.Router();

// Existing routes
router.get("/get-recommendation-products", isAuthenticated, getRecommendedProducts);
router.post("/ai/copilot", postAiCopilot);

// Growth & Margin-Guard routes
// Seller routes
router.post("/growth/pricing/analyze", isAuthenticated, isSeller, triggerPricingAnalysis);
router.get("/growth/pricing/recommendations", isAuthenticated, isSeller, getPricingRecommendationsController);
router.post("/growth/pricing/apply/:recommendationId", isAuthenticated, isSeller, applyPricingRecommendationController);
router.post("/growth/pricing/dismiss/:recommendationId", isAuthenticated, isSeller, dismissPricingRecommendationController);

// Cart recovery routes (public for storefront, authenticated for user-specific)
router.post("/growth/cart-recovery/evaluate", evaluateCartRecoveryController);
router.post("/growth/cart-recovery/recovered", markCartRecoveryRecoveredController);
router.get("/growth/cart-recovery/events", isAuthenticated, getUserCartRecoveryEventsController);

// Admin routes
router.get("/growth/admin/telemetry", isAuthenticated, isAdmin, getAdminTelemetryController);

// Executive Command Center - CEO Dashboard
router.get("/executive/command-center", isAuthenticated, isAdmin, getExecutiveCommandCenterTelemetry);

// Semantic Search routes
// Public search endpoint
router.get("/search/semantic", semanticSearchController);
// Record search click (for telemetry)
router.post("/search/click", recordSearchClickController);

// Seller routes for search index management
router.post("/search/enrich/:productId", isAuthenticated, isSeller, enrichProductIndexController);
router.post("/search/enrich/batch", isAuthenticated, isSeller, batchEnrichProductsController);

// Admin routes for search intelligence
router.get("/search/admin/zero-results", isAuthenticated, isAdmin, getZeroResultQueriesController);
router.get("/search/admin/analytics", isAuthenticated, isAdmin, getSearchAnalyticsController);
router.post("/search/admin/reindex", isAuthenticated, isAdmin, reindexAllProductsController);

// Visual Search routes (Feature 1: Multimodal Visual Search Engine)
router.post("/search/visual", postVisualSearch);
router.post("/search/visual/analyze", postAnalyzeImage);
router.get("/search/visual/analytics", isAuthenticated, isAdmin, getVisualSearchAnalyticsHandler);

// Compare & Configure routes (Feature 2: Interactive AI Spec Comparator & Dynamic Product Configurator)
router.post("/recommendations/compare-and-configure", compareAndConfigure);
router.get("/recommendations/compare-and-configure/specs/:productId", getProductSpecs);
router.post("/recommendations/compare-and-configure/price-check", checkLivePrice);

export default router;
