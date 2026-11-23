import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { paymentRedis } from "../utils/paymentSecurity";

const windowSeconds = 15 * 60;

const createCounterKey = (scope: string, value: string) =>
  `payment-rate:${scope}:${createHash("sha256").update(value).digest("hex")}`;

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
      message: "Authentication is required for payment actions.",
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
        res.setHeader("Retry-After", String(windowSeconds));
        return res.status(429).json({
          success: false,
          code: "PAYMENT_RATE_LIMITED",
          message: "Too many payment attempts. Please try again later.",
        });
      }
    }

    return next();
  } catch (error) {
    return next(error);
  }
};
