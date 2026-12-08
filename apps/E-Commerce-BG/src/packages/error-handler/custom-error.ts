import type { ErrorRequestHandler } from "express";
import { AppError } from "./app-error";

export const errorMiddleware: ErrorRequestHandler = (err, req, res, _next) => {
  const requestId = req.requestId || req.get("x-request-id") || "unknown";
  if (err instanceof AppError) {
    console.error("Request failed", {
      requestId,
      method: req.method,
      path: req.path,
      status: err.statusCode,
      errorName: err.name,
    });
    return res.status(err.statusCode).json({
      status: "error",
      message: err.message,
      requestId,
      ...(process.env.NODE_ENV !== "production" &&
        err.details && { details: err.details }),
    });
  }

  console.error("Unhandled request error", {
    requestId,
    method: req.method,
    path: req.path,
    errorName: err instanceof Error ? err.name : "UnknownError",
  });

  return res.status(500).json({
    status: "error",
    message: process.env.NODE_ENV !== "production"
      ? err.message
      : "Something went wrong, please try again!",
    requestId,
  });
};
