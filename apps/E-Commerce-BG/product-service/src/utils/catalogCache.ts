import { Redis } from "@upstash/redis";

const memory = new Map<string, { value: any; expiresAt: number }>();

let redis: Redis | null = null;
const getRedis = () => {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) return null;
  redis ??= new Redis({ url, token });
  return redis;
};

export const catalogCacheGet = async <T>(key: string): Promise<T | null> => {
  try {
    const value = await getRedis()?.get<T>(key);
    if (value !== null && value !== undefined) return value;
  } catch {}
  const entry = memory.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return null;
  }
  return entry.value as T;
};

export const catalogCacheSet = async (key: string, value: unknown, ttl = 60) => {
  memory.set(key, { value, expiresAt: Date.now() + ttl * 1000 });
  try {
    await getRedis()?.set(key, value, { ex: ttl });
  } catch {}
};

export const invalidateCatalogCache = () => {
  for (const key of memory.keys()) {
    if (key.startsWith("catalog:")) memory.delete(key);
  }
};
