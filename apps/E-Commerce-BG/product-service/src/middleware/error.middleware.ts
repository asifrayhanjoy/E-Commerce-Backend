import { NextFunction, Request, Response } from "express";

type HttpError = Error & { status: number };

const hasHttpStatus = (error: Error): error is HttpError =>
  "status" in error &&
  typeof error.status === "number" &&
  Number.isInteger(error.status) &&
  error.status >= 400 &&
  error.status <= 599;

export const notFoundMiddleware = (req: Request, res: Response) => {
  return res.status(404).json({
    status: "error",
    message: `Route ${req.method} ${req.path} not found`,
    requestId: req.requestId || req.get("x-request-id") || "unknown",
  });
};

export const errorMiddleware = (
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction
) => {
  const requestId = req.requestId || req.get("x-request-id") || "unknown";
  const status = hasHttpStatus(err) ? err.status : 500;
  console.error("Product service request failed", {
    requestId,
    status,
    errorName: err.name,
  });

  return res.status(status).json({
    status: "error",
    code: status >= 500 ? "PRODUCT_SERVICE_ERROR" : "REQUEST_ERROR",
    message:
      process.env.NODE_ENV !== "production"
        ? err.message
        : "Something went wrong, please try again!",
    requestId,
  });
};
