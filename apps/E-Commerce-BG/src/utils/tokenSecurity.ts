import crypto from "crypto";
import redis from "../packages/libs/Redis/Index";

const memory = new Map<string, { value: string; expiresAt: number }>();
const usePersistentRedis =
  process.env.NODE_ENV === "production" ||
  process.env.AUTH_TOKEN_REDIS_ENABLED === "true";

const hash = (value: string) =>
  crypto.createHash("sha256").update(value).digest("hex");

const read = async (key: string) => {
  if (usePersistentRedis) {
    const value = await redis.get(key);
    return value !== null && value !== undefined ? String(value) : null;
  }

  const entry = memory.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return null;
  }
  return entry.value;
};

const write = async (key: string, value: string, ttlSeconds: number) => {
  if (usePersistentRedis) {
    await redis.set(key, value, { ex: ttlSeconds });
    return;
  }

  memory.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
};

export const revokeRefreshFamily = async (familyId: string) => {
  await write(`refresh-family:${familyId}:revoked`, "1", 604800);
};

export const revokeAccountRefreshSessions = async (
  accountId: string,
  accountRole: "user" | "seller" | "admin"
) => {
  await write(`refresh-account:${accountRole}:${accountId}:revoked`, String(Date.now()), 604800);
};

export const createRefreshSession = async (
  accountId: string,
  accountRole: "user" | "seller" | "admin"
) => {
  const familyId = crypto.randomUUID();
  const tokenId = crypto.randomUUID();
  await write(
    `refresh-token:${hash(`${familyId}:${tokenId}`)}`,
    JSON.stringify({ familyId, accountId, accountRole, rotated: false }),
    604800
  );
  return {
    familyId,
    tokenId,
    refreshTokenClaims: { familyId, jti: tokenId, accountId, role: accountRole },
  };
};

export const rotateRefreshSession = async (
  refreshTokenClaims: { familyId: string; jti: string; accountId: string; role: string },
  ttlSeconds = 604800
) => {
  const oldKey = `refresh-token:${hash(`${refreshTokenClaims.familyId}:${refreshTokenClaims.jti}`)}`;
  const active = await read(oldKey);
  if (!active) throw new Error("Refresh token expired or revoked.");
  if ((await read(`refresh-family:${refreshTokenClaims.familyId}:revoked`)) === "1") {
    throw new Error("Refresh token reuse detected.");
  }
  if (
    (await read(
      `refresh-account:${refreshTokenClaims.role}:${refreshTokenClaims.accountId}:revoked`
    ))
  ) {
    throw new Error("Refresh sessions revoked for this account.");
  }

  const newTokenId = crypto.randomUUID();
  await write(oldKey, JSON.stringify({ rotated: true }), ttlSeconds);
  await write(
    `refresh-token:${hash(`${refreshTokenClaims.familyId}:${newTokenId}`)}`,
    JSON.stringify({
      familyId: refreshTokenClaims.familyId,
      accountId: refreshTokenClaims.accountId,
      accountRole: refreshTokenClaims.role,
      rotated: false,
    }),
    ttlSeconds
  );

  return {
    tokenId: newTokenId,
    familyId: refreshTokenClaims.familyId,
  };
};

export const detectRefreshReuse = async (
  refreshTokenClaims: { familyId: string; jti: string }
) => {
  const oldKey = `refresh-token:${hash(`${refreshTokenClaims.familyId}:${refreshTokenClaims.jti}`)}`;
  const value = await read(oldKey);
  if (value && JSON.parse(value).rotated === true) {
    await revokeRefreshFamily(refreshTokenClaims.familyId);
    return true;
  }
  return false;
};
