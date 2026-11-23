import { NextFunction, Response } from "express";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

export default async function isAdmin(req: any, res: Response, next: NextFunction) {
  const token =
    req.cookies?.["admin-access-token"] ||
    req.headers.authorization?.replace(/^Bearer\s+/i, "") ||
    "";
  if (!token) return res.status(401).json({ message: "Unauthorized! Admin token missing." });

  let decoded: { id: string; role: string };
  try {
    decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET!) as {
      id: string;
      role: string;
    };
  } catch {
    return res.status(401).json({ message: "Unauthorized! Admin token expired or invalid." });
  }

  if (decoded.role !== "admin") {
    return res.status(403).json({ message: "Access denied: Admin only." });
  }

  try {
    const admin = await prisma.admins.findUnique({
      where: { id: decoded.id },
      select: { id: true },
    });
    if (!admin) return res.status(401).json({ message: "Admin account not found." });
    req.admin = { id: decoded.id, role: "admin" };
    req.role = "admin";
    return next();
  } catch (error) {
    return next(error);
  }
}
