import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AgentService } from '../services/agent.service.js';
import { AgentContext } from '../services/agent.service.js';
import { asyncHandler, createError } from '../../shared/utils/async-handler.js';

// Input validation schema
const CompareAndConfigureInputSchema = z.object({
  productIds: z.array(z.string().uuid()).min(2).max(4),
  useCase: z.enum(["gaming", "office", "budget", "travel", "creative", "general"]).default("general"),
  includeVariants: z.boolean().default(true),
  includeAddOns: z.boolean().default(true),
});

type CompareAndConfigureInput = z.infer<typeof CompareAndConfigureInputSchema>;

const agentService = new AgentService();

/**
 * POST /v1/recommendations/compare-and-configure
 * Compare 2-4 products and get dynamic variant/add-on configurator
 */
export const compareAndConfigure = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  // Validate input
  const parseResult = CompareAndConfigureInputSchema.safeParse(req.body);
  if (!parseResult.success) {
    return next(createError(400, 'Invalid request body', parseResult.error.errors));
  }

  const input: CompareAndConfigureInput = parseResult.data;

  // Build agent context
  const context: AgentContext = {
    userId: req.user?.id,
    sessionId: req.headers['x-session-id'] as string || req.ip || 'anonymous',
    ip: req.ip,
    userAgent: req.get('user-agent') || undefined,
    locale: req.headers['accept-language']?.split(',')[0] || 'en-US',
    currency: 'USD',
    abTests: [],
  };

  try {
    const result = await agentService.executeTool('compare_and_configure', input, context);

    res.json({
      success: true,
      data: result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /v1/recommendations/compare-and-configure/specs/:productId
 * Get detailed specifications for a single product (for configurator)
 */
export const getProductSpecs = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  const { productId } = req.params;

  if (!productId || !z.string().uuid().safeParse(productId).success) {
    return next(createError(400, 'Invalid product ID'));
  }

  const context: AgentContext = {
    userId: req.user?.id,
    sessionId: req.headers['x-session-id'] as string || req.ip || 'anonymous',
    ip: req.ip,
    userAgent: req.get('user-agent') || undefined,
    locale: req.headers['accept-language']?.split(',')[0] || 'en-US',
    currency: 'USD',
    abTests: [],
  };

  // This would fetch detailed specs from product service
  // For now, return a basic response
  res.json({
    success: true,
    data: {
      productId,
      message: 'Product specs endpoint - to be implemented with full product service integration',
    },
    timestamp: new Date().toISOString(),
  });
});

/**
 * POST /v1/recommendations/compare-and-configure/price-check
 * Check live price for a specific variant + add-on combination
 */
export const checkLivePrice = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  const priceCheckSchema = z.object({
    productId: z.string().uuid(),
    variantId: z.string().uuid().optional(),
    addOnIds: z.array(z.string()).optional(),
  });

  const parseResult = priceCheckSchema.safeParse(req.body);
  if (!parseResult.success) {
    return next(createError(400, 'Invalid request body', parseResult.error.errors));
  }

  const { productId, variantId, addOnIds } = parseResult.data;

  const context: AgentContext = {
    userId: req.user?.id,
    sessionId: req.headers['x-session-id'] as string || req.ip || 'anonymous',
    ip: req.ip,
    userAgent: req.get('user-agent') || undefined,
    locale: req.headers['accept-language']?.split(',')[0] || 'en-US',
    currency: 'USD',
    abTests: [],
  };

  // This would calculate live price with margin check
  // For now, return a basic response
  res.json({
    success: true,
    data: {
      productId,
      variantId,
      addOnIds,
      livePrice: 0,
      originalPrice: 0,
      marginSafe: true,
      savings: 0,
      message: 'Price check endpoint - to be implemented with full pricing service integration',
    },
    timestamp: new Date().toISOString(),
  });
});