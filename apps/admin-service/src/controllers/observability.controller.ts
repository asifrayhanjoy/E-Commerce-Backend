import type { Request, Response } from "express";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const DAY_IN_MS = 24 * 60 * 60 * 1000;

export const getAdminObservability = async (_req: Request, res: Response) => {
  const since = new Date(Date.now() - DAY_IN_MS);
  const [queryCount, groundedHitCount, latencySummary, recentRiskAssessments] =
    await Promise.all([
      (prisma as any).ai_copilot_query_logs.count({
        where: { createdAt: { gte: since } },
      }),
      (prisma as any).ai_copilot_query_logs.count({
        where: { createdAt: { gte: since }, grounded: true },
      }),
      (prisma as any).ai_copilot_query_logs.aggregate({
        where: { createdAt: { gte: since } },
        _avg: { latencyMs: true },
      }),
      (prisma as any).risk_assessments.findMany({
        where: {
          createdAt: { gte: since },
          decision: { in: ["REVIEW", "BLOCK"] },
        },
        select: {
          id: true,
          riskScore: true,
          riskLevel: true,
          triggeredRules: true,
          decision: true,
          currency: true,
          orderValue: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
        take: 20,
      }),
    ]);

  return res.json({
    success: true,
    copilot: {
      queriesServed: queryCount,
      groundedHitRate: queryCount
        ? Number((groundedHitCount / queryCount * 100).toFixed(1))
        : 0,
      averageLatencyMs: queryCount
        ? Math.round(latencySummary._avg.latencyMs || 0)
        : 0,
    },
    riskAlerts: recentRiskAssessments,
  });
};
