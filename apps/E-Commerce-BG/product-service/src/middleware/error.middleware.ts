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
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
};

export const errorMiddleware = (
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction
) => {
  console.error("Product service error:", err);
  const status = hasHttpStatus(err) ? err.status : 500;

  return res.status(status).json({
    status: "error",
    message:
      process.env.NODE_ENV !== "production"
        ? err.message
        : "Something went wrong, please try again!",
  });
};
