import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

declare global {
  namespace Express {
    interface Request {
      requestId?: string;
    }
  }
}

export const requestIdMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const incoming = req.get("x-request-id")?.trim();
  const requestId =
    incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)
      ? incoming
      : randomUUID();

  req.requestId = requestId;
  req.headers["x-request-id"] = requestId;
  res.setHeader("x-request-id", requestId);
  next();
};

export const getRequestId = (req: Request) =>
  req.requestId || req.get("x-request-id") || "unknown";

export const requestTimeoutMiddleware = (defaultTimeoutMs = 30_000) => (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const configuredTimeout = Number(process.env.DOWNSTREAM_REQUEST_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(configuredTimeout) &&
    configuredTimeout >= 1000 &&
    configuredTimeout <= 120_000
      ? configuredTimeout
      : defaultTimeoutMs;
  const timeout = setTimeout(() => {
    if (res.writableEnded) return;
    if (!res.headersSent) {
      res.status(504).json({
        status: "error",
        code: "REQUEST_TIMEOUT",
        message: "The service request timed out.",
        requestId: getRequestId(req),
      });
      return;
    }
    res.destroy();
  }, timeoutMs);
  timeout.unref?.();

  res.once("finish", () => clearTimeout(timeout));
  res.once("close", () => clearTimeout(timeout));
  next();
};
