import { NextFunction, Response } from "express";

export default function isSeller(req: any, res: Response, next: NextFunction) {
  if (req.role !== "seller" || !req.seller?.id) {
    return res.status(403).json({ message: "Access denied: Seller only." });
  }
  return next();
}
