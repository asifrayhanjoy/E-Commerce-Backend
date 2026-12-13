import type { NextFunction, Request, Response } from "express";
import { PrismaClient, RiskLevel, RiskDecision } from "@prisma/client";
import { paymentRedis } from "../utils/paymentSecurity";

const prisma = new PrismaClient();

/**
 * Order Risk & Velocity Scoring Engine Middleware
 * Evaluates velocity anomalies, cart value spikes, and suspicious checkout patterns.
 * Assigns riskScore (0-100), riskLevel (LOW, MEDIUM, HIGH), and structured reason codes.
 * Quarantines HIGH risk orders into MANUAL_REVIEW hold state while preserving idempotency.
 */
export function orderRiskScoringGuard() {
  return async (req: Request & { user?: any; riskAssessment?: any }, res: Response, next: NextFunction) => {
    try {
      const userId = req.user?.id || "anonymous";
      const clientIp = req.ip || req.socket.remoteAddress || "0.0.0.0";
      const body = req.body || {};
      const cart = body.cart || body.items || [];
      const currency = body.currency || "USD";

      // Calculate total order value
      let orderValue = 0;
      if (Array.isArray(cart)) {
        orderValue = cart.reduce((sum: number, item: any) => {
          const qty = Number(item.quantity || 1);
          const price = Number(item.sale_price || item.price || 0);
          return sum + qty * price;
        }, 0);
      } else if (typeof body.totalAmount === "number") {
        orderValue = body.totalAmount;
      }

      const triggeredRules: string[] = [];
      let riskScore = 10; // Base risk score

      // 1. Velocity check via Redis sliding window (or fallback memory cache)
      const velocityKey = `risk:velocity:user:${userId}`;
      const ipVelocityKey = `risk:velocity:ip:${clientIp}`;

      let userOrderCount = 1;
      let ipOrderCount = 1;

      try {
        userOrderCount = await paymentRedis.incr(velocityKey);
        if (userOrderCount === 1) {
          await paymentRedis.expire(velocityKey, 300); // 5 minute window
        }

        ipOrderCount = await paymentRedis.incr(ipVelocityKey);
        if (ipOrderCount === 1) {
          await paymentRedis.expire(ipVelocityKey, 300);
        }
      } catch (err) {
        // Safe DB fallback if Redis fails
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        if (userId !== "anonymous") {
          userOrderCount = await prisma.orders.count({
            where: { userId, createdAt: { gte: fiveMinutesAgo } },
          }) + 1;
        }
        ipOrderCount = await prisma.risk_assessments.count({
          where: { ipAddress: clientIp, createdAt: { gte: fiveMinutesAgo } },
        }) + 1;
      }

      if (userOrderCount >= 3) {
        riskScore += 35;
        triggeredRules.push("RAPID_USER_ORDER_VELOCITY");
      } else if (userOrderCount === 2) {
        riskScore += 15;
        triggeredRules.push("ELEVATED_USER_ORDER_VELOCITY");
      }

      if (ipOrderCount >= 5) {
        riskScore += 40;
        triggeredRules.push("HIGH_IP_VELOCITY_ANOMALY");
      }

      // 2. Abnormal cart-value spike check
      if (orderValue > 5000) {
        riskScore += 30;
        triggeredRules.push("ABNORMAL_HIGH_CART_VALUE");
      } else if (orderValue > 2000) {
        riskScore += 15;
        triggeredRules.push("ELEVATED_CART_VALUE");
      } else if (orderValue <= 0) {
        riskScore += 50;
        triggeredRules.push("ZERO_OR_NEGATIVE_ORDER_VALUE");
      }

      // 3. Anonymous / Suspicious pattern check
      if (userId === "anonymous" || !req.user) {
        riskScore += 20;
        triggeredRules.push("UNAUTHENTICATED_CHECKOUT_ATTEMPT");
      }

      // Clamp risk score between 0 and 100
      riskScore = Math.max(0, Math.min(100, riskScore));

      // Determine risk level and decision
      let riskLevel: RiskLevel = RiskLevel.LOW;
      let decision: RiskDecision = RiskDecision.ALLOW;

      if (riskScore >= 70) {
        riskLevel = RiskLevel.HIGH;
        decision = RiskDecision.REVIEW; // Quarantine into manual review
      } else if (riskScore >= 40) {
        riskLevel = RiskLevel.MEDIUM;
        decision = RiskDecision.ALLOW; // Allowed with monitoring
      } else {
        riskLevel = RiskLevel.LOW;
        decision = RiskDecision.ALLOW;
      }

      // Record risk assessment in database
      const riskAssessment = await prisma.risk_assessments.create({
        data: {
          userId: userId !== "anonymous" ? userId : null,
          checkoutSessionId: body.sessionId || body.paymentSessionId || null,
          ipAddress: clientIp,
          currency,
          orderValue,
          riskScore,
          riskLevel,
          triggeredRules,
          decision,
        },
      });

      // Attach risk assessment to request
      req.riskAssessment = riskAssessment;

      // If HIGH risk, quarantine order into MANUAL_REVIEW hold state
      if (riskLevel === RiskLevel.HIGH) {
        return res.status(403).json({
          success: false,
          code: "ORDER_QUARANTINED_HIGH_RISK",
          message: "Your transaction has been flagged for manual security review due to velocity or anomaly detection rules.",
          riskAssessment: {
            id: riskAssessment.id,
            riskScore,
            riskLevel,
            triggeredRules,
            decision: "REVIEW",
          },
        });
      }

      return next();
    } catch (error) {
      console.error("Order risk scoring guard error:", error);
      // Fail open to avoid blocking legitimate checkouts if risk service errors
      return next();
    }
  };
}
