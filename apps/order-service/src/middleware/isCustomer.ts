import type { NextFunction, Response } from "express";

export default function isCustomer(
  req: any,
  res: Response,
  next: NextFunction
) {
  if (req.role !== "user" || !req.user?.id) {
    return res.status(403).json({
      success: false,
      message: "Customer account access is required.",
    });
  }

  return next();
}
