import type { NextFunction, Request, Response } from "express";
import { PrismaClient } from "@prisma/client";
import { paymentRedis } from "../utils/paymentSecurity";

const prisma = new PrismaClient();

export default function idempotency(ttlSeconds = 86400) {
  return async (req: Request & { user?: any }, res: Response, next: NextFunction) => {
    const key = String(req.headers["idempotency-key"] || "").trim();
    if (!key) {
      return res.status(400).json({
        success: false,
        code: "IDEMPOTENCY_KEY_REQUIRED",
        message: "Idempotency-Key header is required.",
      });
    }
    if (key.length > 128) {
      return res.status(400).json({ success: false, message: "Idempotency-Key is too long." });
    }

    const cacheKey = `idem:${req.user?.id || "anonymous"}:${req.originalUrl}:${key}`;
    const cached = await paymentRedis.get<any>(cacheKey);
    if (cached) {
      return res.status(cached.status || 200).json(cached.body);
    }
    const persisted = await (prisma as any).orders.findUnique({
      where: { idempotencyKey: key },
    });
    if (persisted) {
      return res.status(200).json({ success: true, order: persisted, replayed: true });
    }

    const lockKey = `${cacheKey}:lock`;
    const lock = await paymentRedis.set(lockKey, "1", { ex: 30, nx: true });
    if (!lock) {
      return res.status(409).json({
        success: false,
        code: "IDEMPOTENT_REQUEST_IN_PROGRESS",
        message: "The same request is already being processed.",
      });
    }

    const originalJson = res.json.bind(res);
    res.json = ((body: any) => {
      void paymentRedis.set(
        cacheKey,
        { status: res.statusCode, body },
        { ex: ttlSeconds }
      );
      return originalJson(body);
    }) as typeof res.json;

    (req as any).idempotency = { key, cacheKey, lockKey };
    next();
  };
}
