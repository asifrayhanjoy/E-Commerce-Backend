import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

// Configuration constants
const MIN_MARGIN_FLOOR_PERCENT = 0.85; // 85% of regular price
const CART_RECOVERY_MIN_VALUE = 1000; // Minimum cart value in BDT
const CART_RECOVERY_DISCOUNT_MIN = 0.05; // 5%
const CART_RECOVERY_DISCOUNT_MAX = 0.08; // 8%
const RECOVERY_COUPON_TTL_HOURS = 24; // Coupon valid for 24 hours
const LOW_STOCK_THRESHOLD = 10; // Consider low stock when <= 10
const SLOW_MOVING_DAYS = 30; // Days without sales to consider slow moving
const HIGH_CART_DROP_THRESHOLD = 0.7; // 70% cart abandonment rate

export interface StockoutPrediction {
  productId: string;
  currentStock: number;
  avgDailySales: number;
  daysUntilStockout: number;
  priority: "CRITICAL" | "WARNING" | "HEALTHY";
}

interface PricingAnalysisResult {
  productId: string;
  shopId: string;
  currentPrice: number;
  recommendedPrice: number;
  minMarginFloor: number;
  reasonCode: "LOW_STOCK_SURGE" | "SLOW_MOVING_CLEARANCE" | "HIGH_CART_DROP";
  projectedRevenueDelta: number;
}

interface CartRecoveryEvaluation {
  shouldTrigger: boolean;
  couponCode?: string;
  discountPercent?: number;
  reason?: string;
}

/**
 * Analyzes a product and computes a margin-guarded price recommendation
 */
export async function analyzeProductPricing(
  productId: string
): Promise<PricingAnalysisResult | null> {
  const product = await prisma.products.findUnique({
    where: { id: productId },
    include: {
      Shop: true,
    },
  });

  if (!product || product.isDeleted) {
    return null;
  }

  const currentPrice = product.sale_price;
  const regularPrice = product.regular_price;
  const stock = product.stock;
  const shopId = product.shopId;

  // Calculate minimum margin floor (85% of regular price)
  const minMarginFloor = regularPrice * MIN_MARGIN_FLOOR_PERCENT;

  // Get sales velocity - total sales in last 30 days
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  // Calculate cart abandonment rate for this product
  const cartEvents = await prisma.cart_recovery_events.findMany({
    where: {
      createdAt: { gte: thirtyDaysAgo },
      // We need to check carts that contained this product
      // This is a simplified version - in production you'd parse the cart JSON
    },
  });

  // For simplicity, we'll use stock levels and a simulated sales velocity
  // In production, you'd query actual order data
  const recentOrders = await prisma.orders.findMany({
    where: {
      shopId,
      createdAt: { gte: thirtyDaysAgo },
    },
    select: { cart: true },
  });

  // Count how many times this product was in carts/orders
  let productSalesCount = 0;
  let productCartCount = 0;

  for (const order of recentOrders) {
    try {
      const cart = order.cart as any[];
      if (Array.isArray(cart)) {
        for (const item of cart) {
          if (item.productId === productId) {
            productCartCount++;
            if (order.paymentStatus === "PAID" || order.paymentStatus === "CONFIRMED") {
              productSalesCount++;
            }
          }
        }
      }
    } catch (e) {
      // Skip malformed cart data
    }
  }

  const cartAbandonmentRate =
    productCartCount > 0
      ? 1 - productSalesCount / productCartCount
      : 0;

  let reasonCode: PricingAnalysisResult["reasonCode"] = "SLOW_MOVING_CLEARANCE";
  let recommendedPrice = currentPrice;
  let projectedRevenueDelta = 0;

  // Decision logic for pricing recommendations
  if (stock <= LOW_STOCK_THRESHOLD && stock > 0) {
    // LOW_STOCK_SURGE: Increase price slightly to maximize margin on scarce inventory
    reasonCode = "LOW_STOCK_SURGE";
    recommendedPrice = Math.min(currentPrice * 1.1, regularPrice * 0.95);
  } else if (productSalesCount === 0 && product.createdAt < thirtyDaysAgo) {
    // SLOW_MOVING_CLEARANCE: Reduce price to clear inventory
    reasonCode = "SLOW_MOVING_CLEARANCE";
    recommendedPrice = Math.max(currentPrice * 0.9, minMarginFloor);
  } else if (cartAbandonmentRate >= HIGH_CART_DROP_THRESHOLD && productCartCount >= 10) {
    // HIGH_CART_DROP: Reduce price to recover abandoned carts
    reasonCode = "HIGH_CART_DROP";
    recommendedPrice = Math.max(currentPrice * 0.92, minMarginFloor);
  } else {
    // No recommendation needed
    return null;
  }

  // Ensure we never go below margin floor
  recommendedPrice = Math.max(recommendedPrice, minMarginFloor);
  recommendedPrice = Math.min(recommendedPrice, regularPrice); // Never exceed regular price

  // Calculate projected revenue delta
  const projectedAdditionalSales = reasonCode === "HIGH_CART_DROP" ? productCartCount * 0.3 :
                                   reasonCode === "SLOW_MOVING_CLEARANCE" ? 5 :
                                   Math.max(1, stock * 0.2);

  projectedRevenueDelta = (recommendedPrice - currentPrice) * projectedAdditionalSales;

  return {
    productId,
    shopId,
    currentPrice,
    recommendedPrice: Math.round(recommendedPrice * 100) / 100,
    minMarginFloor: Math.round(minMarginFloor * 100) / 100,
    reasonCode,
    projectedRevenueDelta: Math.round(projectedRevenueDelta * 100) / 100,
  };
}

/**
 * Bulk analyze all active products for a shop
 */
export async function analyzeShopProducts(shopId: string): Promise<PricingAnalysisResult[]> {
  const products = await prisma.products.findMany({
    where: {
      shopId,
      status: "Active",
      isDeleted: { not: true },
    },
    select: { id: true },
  });

  const results: PricingAnalysisResult[] = [];

  for (const product of products) {
    const analysis = await analyzeProductPricing(product.id);
    if (analysis) {
      results.push(analysis);
    }
  }

  return results;
}

/**
 * Save pricing recommendation to database
 */
export async function savePricingRecommendation(
  analysis: PricingAnalysisResult
): Promise<void> {
  await prisma.pricing_recommendations.upsert({
    where: {
      productId_shopId_status: {
        productId: analysis.productId,
        shopId: analysis.shopId,
        status: "PENDING",
      },
    },
    update: {
      currentPrice: analysis.currentPrice,
      recommendedPrice: analysis.recommendedPrice,
      minMarginFloor: analysis.minMarginFloor,
      reasonCode: analysis.reasonCode,
      projectedRevenueDelta: analysis.projectedRevenueDelta,
      updatedAt: new Date(),
    },
    create: {
      productId: analysis.productId,
      shopId: analysis.shopId,
      currentPrice: analysis.currentPrice,
      recommendedPrice: analysis.recommendedPrice,
      minMarginFloor: analysis.minMarginFloor,
      reasonCode: analysis.reasonCode,
      projectedRevenueDelta: analysis.projectedRevenueDelta,
      status: "PENDING",
    },
  });
}

/**
 * Apply a pricing recommendation (update product price)
 */
export async function applyPricingRecommendation(
  recommendationId: string,
  userId: string
): Promise<{ success: boolean; message: string }> {
  const recommendation = await prisma.pricing_recommendations.findUnique({
    where: { id: recommendationId },
    include: { product: true },
  });

  if (!recommendation) {
    return { success: false, message: "Recommendation not found" };
  }

  if (recommendation.status !== "PENDING") {
    return { success: false, message: "Recommendation already processed" };
  }

  // Verify the user owns the shop
  const shop = await prisma.shops.findUnique({
    where: { id: recommendation.shopId },
  });

  if (!shop || shop.sellerId !== userId) {
    return { success: false, message: "Unauthorized" };
  }

  // Update product price atomically
  await prisma.$transaction(async (tx) => {
    await tx.products.update({
      where: { id: recommendation.productId },
      data: {
        sale_price: recommendation.recommendedPrice,
        updatedAt: new Date(),
      },
    });

    await tx.pricing_recommendations.update({
      where: { id: recommendationId },
      data: {
        status: "APPLIED",
        updatedAt: new Date(),
      },
    });

    // Create audit log
    await tx.activity_logs.create({
      data: {
        userId,
        userName: "Seller",
        userRole: "SELLER",
        action: "PRICE_UPDATE",
        module: "GROWTH_PRICING",
        description: `Applied AI pricing recommendation for product ${recommendation.productId}: ${recommendation.currentPrice} → ${recommendation.recommendedPrice} (Reason: ${recommendation.reasonCode})`,
        targetId: recommendation.productId,
        targetName: recommendation.product.title,
        ipAddress: "system",
        userAgent: "system",
        requestMethod: "POST",
        endpoint: "/api/v1/growth/pricing/apply",
        status: "SUCCESS",
      },
    });
  });

  return { success: true, message: "Price updated successfully" };
}

/**
 * Dismiss a pricing recommendation
 */
export async function dismissPricingRecommendation(
  recommendationId: string,
  userId: string
): Promise<{ success: boolean; message: string }> {
  const recommendation = await prisma.pricing_recommendations.findUnique({
    where: { id: recommendationId },
    include: { product: true },
  });

  if (!recommendation) {
    return { success: false, message: "Recommendation not found" };
  }

  if (recommendation.status !== "PENDING") {
    return { success: false, message: "Recommendation already processed" };
  }

  // Verify the user owns the shop
  const shop = await prisma.shops.findUnique({
    where: { id: recommendation.shopId },
  });

  if (!shop || shop.sellerId !== userId) {
    return { success: false, message: "Unauthorized" };
  }

  await prisma.pricing_recommendations.update({
    where: { id: recommendationId },
    data: {
      status: "DISMISSED",
      updatedAt: new Date(),
    },
  });

  return { success: true, message: "Recommendation dismissed" };
}

/**
 * Evaluate if a cart qualifies for recovery incentive
 */
export async function evaluateCartRecovery(
  userId: string | null,
  sessionKey: string,
  cartValue: number
): Promise<CartRecoveryEvaluation> {
  // Check minimum cart value
  if (cartValue < CART_RECOVERY_MIN_VALUE) {
    return { shouldTrigger: false, reason: "Cart value below threshold" };
  }

  // Check if user already has an active recovery event
  const existingEvent = await prisma.cart_recovery_events.findFirst({
    where: {
      OR: [
        { userId: userId || undefined },
        { sessionKey },
      ],
      status: { in: ["TRIGGERED", "RECOVERED"] },
    },
  });

  if (existingEvent) {
    return { shouldTrigger: false, reason: "Active recovery event exists" };
  }

  // Check risk assessment if user is logged in
  if (userId) {
    const recentRisk = await prisma.risk_assessments.findFirst({
      where: {
        userId,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }, // Last 24 hours
      },
      orderBy: { createdAt: "desc" },
    });

    if (recentRisk && recentRisk.riskLevel === "HIGH") {
      return { shouldTrigger: false, reason: "User flagged as high risk" };
    }
  }

  // Generate a unique coupon code
  const couponCode = `RECOVER-${sessionKey.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

  // Calculate discount (5-8% based on cart value)
  const discountPercent = Math.min(
    CART_RECOVERY_DISCOUNT_MIN + (cartValue / 10000) * (CART_RECOVERY_DISCOUNT_MAX - CART_RECOVERY_DISCOUNT_MIN),
    CART_RECOVERY_DISCOUNT_MAX
  );

  // Create recovery event
  await prisma.cart_recovery_events.create({
    data: {
      userId: userId || undefined,
      sessionKey,
      cartValue,
      couponCode,
      discountPercent: Math.round(discountPercent * 10000) / 10000,
      status: "TRIGGERED",
    },
  });

  return {
    shouldTrigger: true,
    couponCode,
    discountPercent: Math.round(discountPercent * 10000) / 10000,
  };
}

/**
 * Mark cart recovery as recovered when order completes
 */
export async function markCartRecoveryRecovered(
  sessionKey: string,
  orderId: string
): Promise<void> {
  await prisma.cart_recovery_events.updateMany({
    where: {
      sessionKey,
      status: "TRIGGERED",
    },
    data: {
      status: "RECOVERED",
      recoveredOrderId: orderId,
      updatedAt: new Date(),
    },
  });
}

/**
 * Get pricing recommendations for a shop
 */
export async function getPricingRecommendations(
  shopId: string,
  status?: "PENDING" | "APPLIED" | "DISMISSED"
): Promise<any[]> {
  return prisma.pricing_recommendations.findMany({
    where: {
      shopId,
      ...(status ? { status } : {}),
    },
    include: {
      product: {
        select: {
          id: true,
          title: true,
          slug: true,
          images: true,
          stock: true,
          regular_price: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Get cart recovery analytics for admin dashboard
 */
export async function getCartRecoveryAnalytics(): Promise<{
  totalRecoveredRevenue: number;
  recoveryConversionRate: number;
  totalTriggered: number;
  totalRecovered: number;
  activeOptimizations: number;
  netMarginProtected: number;
}> {
  const [triggered, recovered, pendingRecommendations, appliedRecommendations] = await Promise.all([
    prisma.cart_recovery_events.count({ where: { status: "TRIGGERED" } }),
    prisma.cart_recovery_events.count({ where: { status: "RECOVERED" } }),
    prisma.pricing_recommendations.count({ where: { status: "PENDING" } }),
    prisma.pricing_recommendations.findMany({
      where: { status: "APPLIED" },
      select: { projectedRevenueDelta: true, currentPrice: true, recommendedPrice: true },
    }),
  ]);

  // Calculate recovered revenue
  const recoveredEvents = await prisma.cart_recovery_events.findMany({
    where: { status: "RECOVERED" },
    include: { recoveredOrder: true },
  });

  let totalRecoveredRevenue = 0;
  for (const event of recoveredEvents) {
    if (event.recoveredOrder) {
      totalRecoveredRevenue += event.recoveredOrder.totalAmount;
    }
  }

  // Calculate conversion rate
  const totalTriggered = triggered + recovered;
  const recoveryConversionRate = totalTriggered > 0 ? (recovered / totalTriggered) * 100 : 0;

  // Calculate net margin protected (sum of margin floors maintained)
  let netMarginProtected = 0;
  for (const rec of appliedRecommendations) {
    const marginProtected = rec.currentPrice - rec.minMarginFloor;
    netMarginProtected += marginProtected > 0 ? marginProtected : 0;
  }

  return {
    totalRecoveredRevenue: Math.round(totalRecoveredRevenue * 100) / 100,
    recoveryConversionRate: Math.round(recoveryConversionRate * 100) / 100,
    totalTriggered,
    totalRecovered: recovered,
    activeOptimizations: pendingRecommendations,
    netMarginProtected: Math.round(netMarginProtected * 100) / 100,
  };
}

/**
 * Get cart recovery events for a user
 */
export async function getUserCartRecoveryEvents(userId: string): Promise<any[]> {
  return prisma.cart_recovery_events.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Predict stockout for a product based on sales velocity
 */
export async function predictStockout(
  productId: string
): Promise<StockoutPrediction | null> {
  const product = await prisma.products.findUnique({
    where: { id: productId },
    select: { stock: true },
  });

  if (!product) return null;

  // Calculate sales velocity over last 30 days
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const recentOrders = await prisma.orders.findMany({
    where: {
      createdAt: { gte: thirtyDaysAgo },
    },
    select: { cart: true, paymentStatus: true },
  });

  let totalSold = 0;
  for (const order of recentOrders) {
    if (order.paymentStatus !== "PAID" && order.paymentStatus !== "CONFIRMED") continue;
    try {
      const cart = order.cart as any[];
      if (Array.isArray(cart)) {
        const item = cart.find((i) => i.productId === productId);
        if (item) totalSold += item.quantity;
      }
    } catch {}
  }

  const avgDailySales = totalSold / 30;
  const daysUntilStockout = avgDailySales > 0 ? Math.floor(product.stock / avgDailySales) : 999;

  let priority: StockoutPrediction["priority"] = "HEALTHY";
  if (daysUntilStockout <= 7) priority = "CRITICAL";
  else if (daysUntilStockout <= 14) priority = "WARNING";

  return {
    productId,
    currentStock: product.stock,
    avgDailySales,
    daysUntilStockout,
    priority,
  };
}
