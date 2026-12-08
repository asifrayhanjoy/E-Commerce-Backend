import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { paymentRedis } from "../utils/paymentSecurity";

const windowSeconds = 15 * 60;
const fallbackBuckets = new Map<string, { count: number; expiresAt: number }>();

const createCounterKey = (scope: string, value: string) =>
  `payment-rate:${scope}:${createHash("sha256").update(value).digest("hex")}`;

const consumeFallback = (key: string, maximum: number) => {
  const now = Date.now();
  const current = fallbackBuckets.get(key);
  const bucket =
    current && current.expiresAt > now
      ? current
      : { count: 0, expiresAt: now + windowSeconds * 1000 };
  bucket.count += 1;
  fallbackBuckets.set(key, bucket);

  if (fallbackBuckets.size > 10_000) {
    for (const [bucketKey, value] of fallbackBuckets) {
      if (value.expiresAt <= now) fallbackBuckets.delete(bucketKey);
      if (fallbackBuckets.size <= 5_000) break;
    }
  }

  return {
    allowed: bucket.count <= maximum,
    retryAfter: Math.max(1, Math.ceil((bucket.expiresAt - now) / 1000)),
  };
};

export const paymentRateLimit = (
  action: string,
  maxPerWindow: number
) => async (req: Request, res: Response, next: NextFunction) => {
  const authenticatedRequest = req as Request & {
    user?: { id?: string };
    seller?: { id?: string };
    admin?: { id?: string };
  };
  const actorId =
    authenticatedRequest.user?.id ||
    authenticatedRequest.seller?.id ||
    authenticatedRequest.admin?.id;
  if (!actorId) {
    return res.status(401).json({
      success: false,
      code: "AUTHENTICATION_REQUIRED",
      message: "Authentication is required for payment actions.",
      requestId: req.get("x-request-id") || "unknown",
    });
  }

  const clientIp = req.ip || req.socket.remoteAddress || "";
  const limits = [
    { scope: `${action}:actor`, value: actorId, maximum: maxPerWindow },
    ...(clientIp
      ? [
          {
            scope: `${action}:ip`,
            value: clientIp,
            maximum: maxPerWindow * 10,
          },
        ]
      : []),
  ];

  try {
    for (const limit of limits) {
      const key = createCounterKey(limit.scope, limit.value);
      const count = await paymentRedis.incr(key);
      if (count === 1) {
        await paymentRedis.expire(key, windowSeconds);
      }
      if (count > limit.maximum) {
        const requestId = req.get("x-request-id") || "unknown";
        res.setHeader("Retry-After", String(windowSeconds));
        return res.status(429).json({
          success: false,
          code: "PAYMENT_RATE_LIMITED",
          message: "Too many payment attempts. Please try again later.",
          retryAfter: windowSeconds,
          requestId,
        });
      }
    }

    return next();
  } catch (error) {
    const requestId = req.get("x-request-id") || "unknown";
    console.error("Payment rate limiter using local fallback", {
      action,
      requestId,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });

    for (const limit of limits) {
      const local = consumeFallback(
        createCounterKey(limit.scope, limit.value),
        limit.maximum
      );
      if (!local.allowed) {
        res.setHeader("Retry-After", String(local.retryAfter));
        return res.status(429).json({
          success: false,
          code: "PAYMENT_RATE_LIMITED",
          message: "Too many payment attempts. Please try again later.",
          retryAfter: local.retryAfter,
          requestId,
        });
      }
    }

    return next();
  }
};
