import type { NextFunction, Request, Response } from "express";
import { runCopilotQuery } from "../../../src/utils/copilot";

export const postAiCopilot = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
  if (!query || query.length > 1000) {
    return res.status(400).json({
      success: false,
      message: "Enter a shopping question of up to 1000 characters.",
    });
  }

  try {
    const result = await runCopilotQuery(query);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return next(error);
  }
};
