import path from "path";
import { createHash } from "node:crypto";
import "./config/env";
import express from "express";
import cors from "cors";

import morgan from "morgan";
import proxy from "express-http-proxy";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import cookieParser from "cookie-parser";
import { errorMiddleware } from "./packages/error-handler";
import authRouter from "./routes/auth.route";
import initializeConfig from "./libs/initializeConfig";
import { createAdminNotification, getAdminCustomization, getAdminDashboard, getAdminNotificationList, getAdminPayments, getAdminSeller, getAdminSellers, updateAdminCustomization } from "./controler/auth.controler";
import { createActivityLogEntry, deleteActivityLogEntry, getActivityLog, getActivityLogs, updateActivityLogEntry } from "./controler/activityLog.controler";
import { activityLoggerMiddleware } from "./utils/activityLogger";
import isAdminAuthenticated from "./utils/middleware/isAdminAuthenticated";
import { requestIdMiddleware } from "./utils/requestId";
import prisma from "./packages/libs/prisma";
import { runCopilotQuery } from "./utils/copilot";

const getTimeoutMs = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1000 && parsed <= 120_000
    ? parsed
    : fallback;
};
const gatewayTimeoutMs = getTimeoutMs(process.env.REQUEST_TIMEOUT_MS, 15_000);
const upstreamTimeoutMs = Math.min(
  getTimeoutMs(process.env.UPSTREAM_TIMEOUT_MS, 15_000),
  gatewayTimeoutMs
);

const app = express();
app.set('trust proxy', 1);
app.use(requestIdMiddleware);
app.use((_req, res, next) => {
  res.setTimeout(gatewayTimeoutMs, () => {
    if (!res.headersSent) {
      res.status(504).json({
        status: "error",
        code: "GATEWAY_TIMEOUT",
        message: "The upstream request timed out.",
        requestId: res.getHeader("x-request-id") || "unknown",
      });
    } else {
      res.destroy();
    }
  });
  next();
});

app.use(
  cors({
    origin: [
      "http://localhost:6001",
      "http://localhost:6002",
      "http://localhost:6003",
      "http://localhost:3000",
    ],
    allowedHeaders: ["Authorization", "Content-Type", "x-auth-role", "x-request-id", "Idempotency-Key"],
    exposedHeaders: ["x-request-id", "Retry-After"],
    credentials: true,
  })
);
app.use(morgan((tokens, req, res) =>
  `${tokens.method(req, res)} ${req.url?.split("?")[0] || "/"} ${tokens.status(req, res)} ${tokens['response-time'](req, res)} ms requestId=${res.getHeader("x-request-id") || "unknown"}`
));
app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ limit: "100mb", extended: true }));
app.use(cookieParser());
app.use(activityLoggerMiddleware);
app.use('/assets', express.static(path.join(__dirname, 'assets')));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: (req: any) => (req.user ? 5000 : 1000),
  message: {
    error: "Too many requests, please try again later!",
  },
  handler: (req: any, res) => {
    const retryAfter = 15 * 60;
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      success: false,
      code: "RATE_LIMITED",
      message: "Too many requests. Please try again later.",
      retryAfter,
      requestId: req.requestId || "unknown",
    });
  },
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req: any) => {
    return ipKeyGenerator(req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress);
  },
  validate: { xForwardedForHeader: false },
  skip: () => process.env.NODE_ENV !== 'production',
});

app.use(limiter);

const authRateLimitWindowMs = 15 * 60 * 1000;
const authRateLimitHandler = (req: any, res: any) => {
  const retryAfter = Math.ceil(authRateLimitWindowMs / 1000);
  const requestId = req.requestId || "unknown";
  res.setHeader("Retry-After", String(retryAfter));
  res.setHeader("x-request-id", requestId);
  return res.status(429).json({
    success: false,
    code: "AUTH_RATE_LIMITED",
    message: "Too many authentication attempts. Please try again later.",
    retryAfter,
    requestId,
  });
};
const makeAuthIpLimiter = (max: number) =>
  rateLimit({
    windowMs: authRateLimitWindowMs,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) =>
      ipKeyGenerator(req.ip || req.socket.remoteAddress || "127.0.0.1"),
    handler: authRateLimitHandler,
    skipSuccessfulRequests: true,
  });
const makeAuthIdentifierLimiter = (scope: string, max: number) =>
  rateLimit({
    windowMs: authRateLimitWindowMs,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => {
      const identifier = [
        req.body?.email,
        req.body?.identifier,
        req.body?.mobileNumber,
        req.body?.phone_number,
        req.body?.phone,
      ].find((value) => typeof value === "string" && value.trim());
      const ip = ipKeyGenerator(
        req.ip || req.socket.remoteAddress || "127.0.0.1"
      );
      const normalized = identifier
        ? String(identifier).trim().toLowerCase()
        : ip;
      const digest = createHash("sha256").update(normalized).digest("hex");
      return `auth:${scope}:${digest}`;
    },
    handler: authRateLimitHandler,
    skipSuccessfulRequests: true,
  });

for (const [pathName, scope, ipMax, identifierMax] of [
  ["login", "user-login", 40, 8],
  ["google", "google-login", 40, 10],
  ["login-seller", "seller-login", 30, 8],
  ["login-admin", "admin-login", 20, 5],
  ["refresh-token", "refresh-token", 60, 12],
  ["register", "user-register", 20, 5],
  ["seller-register", "seller-register", 15, 5],
  ["forgot-password-user", "password-reset-request", 15, 5],
  ["reset-password-user", "password-reset-confirm", 20, 6],
] as const) {
  app.use(
    `/api/v1/auth/${pathName}`,
    makeAuthIpLimiter(ipMax),
    makeAuthIdentifierLimiter(scope, identifierMax)
  );
}

const paymentIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip || "127.0.0.1"),
  handler: (req: any, res) => {
    const retryAfter = 15 * 60;
    const requestId = req.requestId || "unknown";
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      success: false,
      code: "PAYMENT_RATE_LIMITED",
      message: "Too many payment requests. Please try again later.",
      retryAfter,
      requestId,
    });
  },
});

app.use(
  [
    "/api/payments",
    "/api/v1/payments",
    "/api/seller/payout-settings",
    "/api/seller/payout-methods",
    "/api/seller/payout-requests",
    "/api/v1/seller/payout-settings",
    "/api/v1/seller/payout-methods",
    "/api/v1/seller/payout-requests",
    "/api/admin/payments",
    "/api/admin/payout-requests",
    "/api/admin/payment-settings",
    "/api/v1/admin/payments/overview",
    "/api/v1/admin/payments/attempts",
    "/api/v1/admin/payments/audit-logs",
    "/api/v1/admin/payout-requests",
    "/api/v1/admin/payment-settings",
  ],
  paymentIpLimiter
);

app.get(['/health', '/gateway-health'], (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "api-gateway",
    ready: true,
  });
});

const productServiceUrl =
  process.env.PRODUCT_SERVICE_URL || "http://127.0.0.1:8181";
const orderServiceUrl =
  process.env.ORDER_SERVICE_URL || "http://127.0.0.1:8282";
const chattingServiceUrl =
  process.env.CHATTING_SERVICE_URL || "http://127.0.0.1:8484";
const adminServiceUrl =
  process.env.ADMIN_SERVICE_URL || "http://127.0.0.1:8383";
const recommendationServiceUrl =
  process.env.RECOMMENDATION_SERVICE_URL || "http://127.0.0.1:8686";
const loggerServiceUrl =
  process.env.LOGGER_SERVICE_URL || "http://127.0.0.1:8585";

const createProxyErrorHandler = (service: string) => (
  err: any,
  res: any,
  next: any
) => {
  const requestId = res.getHeader("x-request-id") || "unknown";
  const timedOut =
    err?.code === "ETIMEDOUT" ||
    err?.code === "ESOCKETTIMEDOUT" ||
    err?.code === "ECONNABORTED" ||
    err?.code === "ABORT_ERR" ||
    err?.name === "TimeoutError";

  console.error("Upstream request failed", {
    service,
    requestId,
    errorCode: typeof err?.code === "string" ? err.code : "UPSTREAM_ERROR",
  });

  if (res.headersSent) return next(err);
  return res.status(timedOut ? 504 : 502).json({
    status: "error",
    code: timedOut ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNAVAILABLE",
    message: timedOut
      ? "The upstream request timed out."
      : `${service} service is unavailable.`,
    requestId,
  });
};

const upstreamProxyOptions = {
  proxyReqOptDecorator: (proxyReqOpts: any, srcReq: any) => {
    proxyReqOpts.headers = proxyReqOpts.headers || {};
    proxyReqOpts.headers["x-request-id"] =
      srcReq.requestId || srcReq.headers["x-request-id"];
    const idempotencyKey = srcReq.headers["idempotency-key"];
    if (typeof idempotencyKey === "string") {
      proxyReqOpts.headers["Idempotency-Key"] = idempotencyKey;
    }
    proxyReqOpts.timeout = upstreamTimeoutMs;
    proxyReqOpts.signal = AbortSignal.timeout(upstreamTimeoutMs);
    return proxyReqOpts;
  },
  proxyErrorHandler: createProxyErrorHandler("Upstream"),
};

app.post("/api/v1/ai/copilot", async (req: any, res) => {
  const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
  if (!query || query.length > 1000) {
    return res.status(400).json({
      success: false,
      message: "Enter a shopping question of up to 1000 characters.",
    });
  }

  const recommendationRoot = recommendationServiceUrl
    .replace(/\/+$/, "")
    .replace(/\/api(?:\/v1)?$/i, "");

  try {
    const response = await fetch(`${recommendationRoot}/api/v1/ai/copilot`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": req.requestId || "unknown",
      },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(upstreamTimeoutMs),
    });
    const responseText = await response.text();
    let responseBody: unknown;
    try {
      responseBody = JSON.parse(responseText);
    } catch {
      responseBody = null;
    }

    if (
      responseBody &&
      typeof responseBody === "object" &&
      !Array.isArray(responseBody) &&
      response.status !== 404 &&
      response.status < 500
    ) {
      return res.status(response.status).json(responseBody);
    }

    console.warn("Recommendation service response unavailable; using gateway catalog fallback.", {
      requestId: req.requestId || "unknown",
      status: response.status,
    });
  } catch (error) {
    console.warn("Recommendation service unreachable; using gateway catalog fallback.", {
      requestId: req.requestId || "unknown",
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }

  const productRoot = productServiceUrl
    .replace(/\/+$/, "")
    .replace(/\/api(?:\/v1)?$/i, "");
  try {
    const response = await fetch(`${productRoot}/api/v1/ai/copilot`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": req.requestId || "unknown",
      },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(upstreamTimeoutMs),
    });
    const responseText = await response.text();
    let responseBody: unknown;
    try {
      responseBody = JSON.parse(responseText);
    } catch {
      responseBody = null;
    }

    if (
      responseBody &&
      typeof responseBody === "object" &&
      !Array.isArray(responseBody) &&
      response.status !== 404 &&
      response.status < 500
    ) {
      return res.status(response.status).json(responseBody);
    }

    console.warn("Product service response unavailable; using gateway catalog fallback.", {
      requestId: req.requestId || "unknown",
      status: response.status,
    });
  } catch (error) {
    console.warn("Product service unreachable; using gateway catalog fallback.", {
      requestId: req.requestId || "unknown",
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }

  try {
    const result = await runCopilotQuery(query);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error("Gateway catalog fallback failed.", {
      requestId: req.requestId || "unknown",
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return res.status(503).json({
      success: false,
      code: "COPILOT_UNAVAILABLE",
      message: "Shopping recommendations are unavailable. Check the catalog database and recommendation service configuration.",
      requestId: req.requestId || "unknown",
    });
  }
});

app.use(
  "/api/v1/products",
  proxy(productServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) => req.originalUrl,
    proxyErrorHandler: createProxyErrorHandler("Product"),
  })
);

app.use(
  "/api/v1/chats",
  proxy(chattingServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) => req.originalUrl,
    proxyErrorHandler: createProxyErrorHandler("Chatting"),
  })
);

app.get(
  "/get-home-products",
  proxy(productServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) => `/api/v1/products${req.originalUrl}`,
    proxyErrorHandler: createProxyErrorHandler("Product"),
  })
);

app.use(
  "/api/v1/admin/orders",
  proxy(orderServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) =>
      req.originalUrl.replace(/^\/api\/v1\/admin\/orders/, "/api/admin/orders"),
    proxyErrorHandler: createProxyErrorHandler("Order"),
  })
);

app.use(
  ["/api/payments", "/api/seller", "/api/admin/orders", "/api/admin/payments", "/api/admin/payout-requests", "/api/admin/payment-settings"],
  proxy(orderServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) => req.originalUrl,
    proxyErrorHandler: createProxyErrorHandler("Order"),
  })
);

app.use(
  [
    "/api/v1/payments",
    "/api/v1/seller/payout-settings",
    "/api/v1/seller/payout-methods",
    "/api/v1/seller/payout-requests",
    "/api/v1/seller/earnings-summary",
    "/api/v1/admin/payments/overview",
    "/api/v1/admin/payments/attempts",
    "/api/v1/admin/payments/audit-logs",
    "/api/v1/admin/payout-requests",
    "/api/v1/admin/payment-settings",
  ],
  proxy(orderServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) =>
      req.originalUrl.replace(/^\/api\/v1(?=\/)/, "/api"),
    proxyErrorHandler: createProxyErrorHandler("Order"),
  })
);

app.use(
  "/api/v1/recommendations",
  proxy(recommendationServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) => req.originalUrl,
  })
);

app.use(
  ["/api/v1/admin-service", "/api/internal/admin"],
  proxy(adminServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) => req.originalUrl,
  })
);

app.use(
  ["/api/v1/loggers", "/api/internal/logger"],
  proxy(loggerServiceUrl, {
    ...upstreamProxyOptions,
    proxyReqPathResolver: (req) => req.originalUrl,
  })
);

app.use(express.json({ limit: "100mb" }))
app.use(cookieParser())
app.get("/api/v1/admin/dashboard", isAdminAuthenticated, getAdminDashboard);
app.get("/api/v1/admin/reliability", isAdminAuthenticated, async (req: any, res) => {
  const now = new Date();
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  try {
    const [
      pending,
      processing,
      completed,
      deadLetter,
      oldestPending,
      auditLogsLast24Hours,
    ] = await Promise.all([
      prisma.domain_events.count({ where: { status: "PENDING" } }),
      prisma.domain_events.count({ where: { status: "PROCESSING" } }),
      prisma.domain_events.count({ where: { status: "COMPLETED" } }),
      prisma.domain_events.count({ where: { status: "DEAD_LETTER" } }),
      prisma.domain_events.findFirst({
        where: { status: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: { eventType: true, createdAt: true },
      }),
      prisma.activity_logs.count({ where: { createdAt: { gte: dayAgo } } }),
    ]);

    return res.status(200).json({
      success: true,
      generatedAt: now.toISOString(),
      metrics: {
        pending,
        processing,
        completed,
        deadLetter,
        oldestPendingAt: oldestPending?.createdAt.toISOString() || null,
        oldestPendingEventType: oldestPending?.eventType || null,
        auditLogsLast24Hours,
      },
    });
  } catch (error) {
    console.error("Reliability summary query failed", {
      requestId: req.requestId || "unknown",
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return res.status(503).json({
      success: false,
      code: "RELIABILITY_SUMMARY_UNAVAILABLE",
      message: "Reliability metrics are temporarily unavailable.",
      requestId: req.requestId || "unknown",
    });
  }
});
app.get("/api/v1/admin/notifications", isAdminAuthenticated, getAdminNotificationList);
app.post("/api/v1/admin/notifications", isAdminAuthenticated, createAdminNotification);
app.get("/api/v1/admin/payments", isAdminAuthenticated, getAdminPayments);
app.get("/api/v1/admin/customization", isAdminAuthenticated, getAdminCustomization);
app.patch("/api/v1/admin/customization", isAdminAuthenticated, updateAdminCustomization);
app.get("/api/v1/site/customization", getAdminCustomization);
app.get("/api/v1/admin/sellers", isAdminAuthenticated, getAdminSellers);
app.get("/api/v1/admin/sellers/:sellerId", isAdminAuthenticated, getAdminSeller);
app.get("/api/v1/admin/loggers", isAdminAuthenticated, getActivityLogs);
app.post("/api/v1/admin/loggers", isAdminAuthenticated, createActivityLogEntry);
app.get("/api/v1/admin/loggers/:logId", isAdminAuthenticated, getActivityLog);
app.patch("/api/v1/admin/loggers/:logId", isAdminAuthenticated, updateActivityLogEntry);
app.delete("/api/v1/admin/loggers/:logId", isAdminAuthenticated, deleteActivityLogEntry);
app.use("/api/v1/auth", authRouter);

app.use(errorMiddleware);

const port = process.env.PORT || 8080;
const server = app.listen(port, () => {
console.log(`API Gateway is listening at http://localhost:${port}`);
  try{
   initializeConfig();
   console.log("Side Config Initialized Successfully!");
  }catch(error){
console.error("failed Initialized Config")
  }
});

server.on('error', console.error);
