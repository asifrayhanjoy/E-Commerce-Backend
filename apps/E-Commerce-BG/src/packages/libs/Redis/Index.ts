import { Redis } from "@upstash/redis";

let redisClient: Redis | null = null;

const getRedisClient = () => {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) {
    throw new Error("Redis is not configured for OTP verification.");
  }

  redisClient ??= new Redis({ url, token });
  return redisClient;
};

const redis = {
  get: (key: string) => getRedisClient().get<string>(key),
  set: (key: string, value: string, options?: { ex?: number }) =>
    getRedisClient().set(key, value, options),
  del: (key: string) => getRedisClient().del(key),
};

export default redis;
