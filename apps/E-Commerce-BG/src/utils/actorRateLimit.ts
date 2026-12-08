import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

type Bucket = {
  count: number;
  resetAt: number;
};

type RateLimitOptions = {
  scope: string;
  windowMs: number;
  maxPerAccount: number;
  maxPerIp: number;
};

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const consume = (key: string, maximum: number, windowMs: number) => {
  const now = Date.now();
  const existing = buckets.get(key);
  const bucket =
    existing && existing.resetAt > now
      ? existing
      : { count: 0, resetAt: now + windowMs };

  bucket.count += 1;
  buckets.set(key, bucket);

  if (buckets.size > MAX_BUCKETS) {
    for (const [bucketKey, value] of buckets) {
      if (value.resetAt <= now) buckets.delete(bucketKey);
      if (buckets.size <= MAX_BUCKETS / 2) break;
    }
    if (buckets.size > MAX_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey) buckets.delete(oldestKey);
    }
  }

  return {
    allowed: bucket.count <= maximum,
    resetAt: bucket.resetAt,
  };
};

export const actorAndIpRateLimit = ({
  scope,
  windowMs,
  maxPerAccount,
  maxPerIp,
}: RateLimitOptions) => (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const actorId = (req as Request & { user?: { id?: string } }).user?.id;
  if (!actorId) {
    return res.status(401).json({
      success: false,
      code: "AUTHENTICATION_REQUIRED",
      message: "Authentication is required.",
      requestId: req.requestId || req.get("x-request-id") || "unknown",
    });
  }

  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const accountLimit = consume(
    `${scope}:account:${hash(actorId)}`,
    maxPerAccount,
    windowMs
  );
  const ipLimit = consume(`${scope}:ip:${hash(ip)}`, maxPerIp, windowMs);
  const blocked = [accountLimit, ipLimit].filter((limit) => !limit.allowed);

  if (blocked.length) {
    const retryAfter = Math.max(
      1,
      Math.ceil((Math.max(...blocked.map((limit) => limit.resetAt)) - Date.now()) / 1000)
    );
    const requestId = req.requestId || req.get("x-request-id") || "unknown";

    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      success: false,
      code: "RATE_LIMITED",
      message: "Too many requests. Please try again later.",
      retryAfter,
      requestId,
    });
  }

  return next();
};
