import { Request, Response } from 'express';
import { visualSearch, analyzeImage, getVisualSearchAnalytics, VisualSearchInput } from '../services/visual-search-service.js';

export async function postVisualSearch(req: Request, res: Response): Promise<void> {
  try {
    const {
      imageBase64,
      imageUrl,
      budgetMin,
      budgetMax,
      category,
      subCategory,
      limit,
    } = req.body as VisualSearchInput;

    // Validate input - must have either imageBase64 or imageUrl
    if (!imageBase64 && !imageUrl) {
      res.status(400).json({
        error: 'Either imageBase64 or imageUrl is required',
        code: 'MISSING_IMAGE',
      });
      return;
    }

    // Validate file size if base64 (rough check: base64 is ~33% larger than binary)
    if (imageBase64 && imageBase64.length > 10 * 1024 * 1024 * 1.33) { // ~10MB limit
      res.status(400).json({
        error: 'Image too large. Maximum size is 10MB',
        code: 'IMAGE_TOO_LARGE',
      });
      return;
    }

    // Validate budget range
    if (budgetMin !== undefined && budgetMax !== undefined && budgetMin > budgetMax) {
      res.status(400).json({
        error: 'budgetMin cannot be greater than budgetMax',
        code: 'INVALID_BUDGET_RANGE',
      });
      return;
    }

    // Validate limit
    const resultLimit = Math.min(Math.max(limit || 20, 1), 50);

    const userContext = {
      userId: (req as any).user?.id,
      sessionKey: req.headers['x-session-key'] as string,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    };

    const results = await visualSearch(
      {
        imageBase64,
        imageUrl,
        budgetMin,
        budgetMax,
        category,
        subCategory,
        limit: resultLimit,
      },
      userContext
    );

    res.json({
      success: true,
      data: {
        results,
        count: results.length,
        searchMetadata: {
          mode: 'visual',
          hasConstraints: !!(budgetMin || budgetMax || category || subCategory),
        },
      },
    });
  } catch (error) {
    console.error('Visual search error:', error);
    res.status(500).json({
      error: 'Internal server error during visual search',
      code: 'VISUAL_SEARCH_FAILED',
    });
  }
}

export async function postAnalyzeImage(req: Request, res: Response): Promise<void> {
  try {
    const { imageBase64, imageUrl } = req.body as Pick<VisualSearchInput, 'imageBase64' | 'imageUrl'>;

    if (!imageBase64 && !imageUrl) {
      res.status(400).json({
        error: 'Either imageBase64 or imageUrl is required',
        code: 'MISSING_IMAGE',
      });
      return;
    }

    const descriptor = await analyzeImage({ imageBase64, imageUrl });

    res.json({
      success: true,
      data: {
        descriptor,
      },
    });
  } catch (error) {
    console.error('Image analysis error:', error);
    res.status(500).json({
      error: 'Failed to analyze image',
      code: 'IMAGE_ANALYSIS_FAILED',
    });
  }
}

export async function getVisualSearchAnalyticsHandler(req: Request, res: Response): Promise<void> {
  try {
    const days = parseInt(req.query.days as string) || 30;
    const analytics = await getVisualSearchAnalytics(days);

    res.json({
      success: true,
      data: analytics,
    });
  } catch (error) {
    console.error('Visual search analytics error:', error);
    res.status(500).json({
      error: 'Failed to fetch visual search analytics',
      code: 'ANALYTICS_FAILED',
    });
  }
}