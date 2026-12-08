import { Redis } from "@upstash/redis";
import { PrismaClient } from "@prisma/client";
import { createActivityLog } from "../../../E-Commerce-BG/src/utils/activityLogger";

const prisma = new PrismaClient();

export const isDemoCredentialValue = (value: string) =>
  /(?:demo|fake|placeholder|sandbox|example|change[-_ ]?me)/i.test(value) ||
  /^sk_test_/i.test(value);

export const isPrismaDataConversionError = (error: unknown) => {
  if (!(error instanceof Error)) return false;

  const code =
    "code" in error && typeof error.code === "string" ? error.code : undefined;
  return (
    code === "P2023" ||
    code === "P2032" ||
    /error converting field|inconsistent column data|conversion failed/i.test(
      error.message
    )
  );
};

const usesDemoPaymentCredentials = () =>
  [
    process.env.STRIPE_SECRET_KEY,
    process.env.STRIPE_WEBHOOK_SECRET,
    process.env.BKASH_BASE_URL,
    process.env.BKASH_APP_KEY,
    process.env.BKASH_APP_SECRET,
    process.env.BKASH_USERNAME,
    process.env.BKASH_PASSWORD,
    process.env.NAGAD_BASE_URL,
    process.env.NAGAD_MERCHANT_ID,
    process.env.NAGAD_PUBLIC_KEY,
    process.env.NAGAD_PRIVATE_KEY,
    process.env.BANK_TRANSFER_BANK_NAME,
    process.env.BANK_TRANSFER_ACCOUNT_NAME,
    process.env.BANK_TRANSFER_ACCOUNT_NUMBER,
    process.env.BANK_TRANSFER_ROUTING_NUMBER,
    process.env.BANK_TRANSFER_BRANCH,
  ].some(
    (value) =>
      typeof value !== "string" ||
      !value.trim() ||
      isDemoCredentialValue(value)
  );

export type PaymentAuditInput = {
  userId?: string | null;
  orderId?: string | null;
  checkoutSessionId?: string | null;
  gateway: string;
  paymentMethod?: string | null;
  currency?: string | null;
  totalAmount?: number | null;
  maskedPaymentIdentifier?: string | null;
  action: string;
  ipAddress?: string | null;
  status: string;
  reason?: string | null;
  endpoint?: string;
  userRole?: "Admin" | "Seller" | "User" | "System";
};

export const isDemoPaymentLockEnabled = (persistedLock = true) => {
  const environmentValue = process.env.PAYMENT_DEMO_LOCK?.trim().toLowerCase();
  if (environmentValue !== "false" || usesDemoPaymentCredentials()) {
    return true;
  }
  return persistedLock;
};

type RedisSetOptions = {
  ex?: number;
  nx?: boolean;
};

type MemoryCacheEntry = {
  value: unknown;
  expiresAt: number;
};

let redisClient: Redis | null = null;
let warnedAboutMemoryCache = false;
const memoryCache = new Map<string, MemoryCacheEntry>();

const warnAboutMemoryCache = () => {
  if (warnedAboutMemoryCache) return;
  warnedAboutMemoryCache = true;
  console.warn(
    "Payment Redis is unavailable; using process-local demo sessions while payment execution is locked."
  );
};

const readMemoryCache = (key: string) => {
  const entry = memoryCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    memoryCache.delete(key);
    return undefined;
  }
  return entry.value;
};

const writeMemoryCache = (
  key: string,
  value: unknown,
  ttlSeconds?: number
) => {
  const now = Date.now();
  for (const [cachedKey, entry] of memoryCache) {
    if (entry.expiresAt <= now) memoryCache.delete(cachedKey);
  }
  memoryCache.set(key, {
    value,
    expiresAt: ttlSeconds
      ? now + ttlSeconds * 1000
      : memoryCache.get(key)?.expiresAt || Number.MAX_SAFE_INTEGER,
  });
};

const getRedisClient = () => {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (
    !url ||
    !token ||
    isDemoCredentialValue(url) ||
    isDemoCredentialValue(token)
  ) {
    return null;
  }

  try {
    redisClient ??= new Redis({ url, token });
    return redisClient;
  } catch (error) {
    if (!isDemoPaymentLockEnabled()) throw error;
    warnAboutMemoryCache();
    return null;
  }
};

const requireDemoCacheFallback = () => {
  if (!isDemoPaymentLockEnabled()) {
    throw new Error("Payment Redis is required when Demo Mode is disabled.");
  }
  warnAboutMemoryCache();
};

export const paymentRedis = {
  get: async <T = unknown>(key: string): Promise<T | null> => {
    const client = getRedisClient();
    if (client) {
      try {
        const value = await client.get<T>(key);
        if (value !== null) return value;
      } catch (error) {
        if (!isDemoPaymentLockEnabled()) throw error;
        warnAboutMemoryCache();
      }
    } else {
      requireDemoCacheFallback();
    }

    return (readMemoryCache(key) as T | undefined) ?? null;
  },
  set: async (
    key: string,
    value: unknown,
    options?: RedisSetOptions
  ): Promise<string | null> => {
    const client = getRedisClient();
    if (client) {
      try {
        const result = await client.set(key, value, options);
        if (result === "OK") writeMemoryCache(key, value, options?.ex);
        return result;
      } catch (error) {
        if (!isDemoPaymentLockEnabled()) throw error;
        warnAboutMemoryCache();
      }
    } else {
      requireDemoCacheFallback();
    }

    if (options?.nx && readMemoryCache(key) !== undefined) return null;
    writeMemoryCache(key, value, options?.ex);
    return "OK";
  },
  del: async (key: string): Promise<number> => {
    const client = getRedisClient();
    if (client) {
      try {
        const result = await client.del(key);
        memoryCache.delete(key);
        return result;
      } catch (error) {
        if (!isDemoPaymentLockEnabled()) throw error;
        warnAboutMemoryCache();
      }
    } else {
      requireDemoCacheFallback();
    }

    return memoryCache.delete(key) ? 1 : 0;
  },
  incr: async (key: string): Promise<number> => {
    const client = getRedisClient();
    if (client) {
      try {
        const result = await client.incr(key);
      writeMemoryCache(key, result);
        return result;
      } catch (error) {
        if (!isDemoPaymentLockEnabled()) throw error;
        warnAboutMemoryCache();
      }
    } else {
      requireDemoCacheFallback();
    }

    const count = Number(readMemoryCache(key) || 0) + 1;
    writeMemoryCache(key, count);
    return count;
  },
  expire: async (key: string, seconds: number): Promise<number> => {
    const client = getRedisClient();
    if (client) {
      try {
        const result = await client.expire(key, seconds);
        if (result) writeMemoryCache(key, readMemoryCache(key), seconds);
        return result;
      } catch (error) {
        if (!isDemoPaymentLockEnabled()) throw error;
        warnAboutMemoryCache();
      }
    } else {
      requireDemoCacheFallback();
    }

    const value = readMemoryCache(key);
    if (value === undefined) return 0;
    writeMemoryCache(key, value, seconds);
    return 1;
  },
};

export const writePaymentAudit = async ({
  userId,
  orderId,
  checkoutSessionId,
  gateway,
  paymentMethod,
  currency,
  totalAmount,
  maskedPaymentIdentifier,
  action,
  ipAddress,
  status,
  reason,
  endpoint = "/api/payments",
  userRole = "User",
}: PaymentAuditInput) => {
  const audit = await (prisma as any).payment_audit_logs.create({
    data: {
      userId: userId || null,
      orderId: orderId || null,
      checkoutSessionId: checkoutSessionId || null,
      gateway,
      paymentMethod: paymentMethod || null,
      currency: currency || null,
      totalAmount: totalAmount ?? null,
      maskedPaymentIdentifier: maskedPaymentIdentifier || null,
      action,
      ipAddress: ipAddress || null,
      status,
      reason: reason || null,
    },
  });

  await createActivityLog({
    userId: userId || undefined,
    userRole,
    action,
    module: "Payments",
    description: `${action}: ${status}${reason ? ` (${reason})` : ""}.`,
    targetId: orderId || undefined,
    ipAddress: ipAddress || undefined,
    requestMethod: "POST",
    endpoint,
    status: status === "PASSED" ? "Success" : "Failed",
  });

  return audit;
};
