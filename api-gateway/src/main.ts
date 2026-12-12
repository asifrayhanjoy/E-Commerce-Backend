/**
 * This is not a production server yet!
 * This is only a minimal backend to get started.
 */

import express from 'express';
import * as path from 'path';

const app = express();

app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.use(express.json({ limit: "4kb" }));

// Helper to proxy requests to recommendation service
const proxyToRecommendationService = async (req: any, res: any, targetPath: string) => {
  const configuredServiceUrl = process.env.RECOMMENDATION_SERVICE_URL?.trim();
  const serviceUrl = (
    configuredServiceUrl ||
    (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:8686')
  )
    .replace(/\/+$/, '')
    .replace(/\/api(?:\/v1)?$/, '');

  if (!serviceUrl) {
    return res.status(503).json({
      success: false,
      message: 'Recommendation service URL is not configured.',
    });
  }

  try {
    // Forward headers (cookies, auth, etc.)
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (req.headers.cookie) headers.cookie = req.headers.cookie;
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    if (req.headers['x-request-id']) headers['x-request-id'] = req.headers['x-request-id'];

    const response = await fetch(`${serviceUrl}/api${targetPath}`, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
      signal: AbortSignal.timeout(15000),
    });

    const body = await response.text();
    res.status(response.status);
    res.type(response.headers.get('content-type') || 'application/json');
    return res.send(body);
  } catch (error) {
    console.error(`Recommendation service request failed for ${targetPath}`, {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return res.status(502).json({
      success: false,
      message: 'Recommendation service is temporarily unavailable.',
    });
  }
};

// AI Copilot
app.post('/api/v1/ai/copilot', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/ai/copilot');
});

// Growth & Margin-Guard Pricing Routes
app.post('/api/v1/growth/pricing/analyze', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/growth/pricing/analyze');
});

app.get('/api/v1/growth/pricing/recommendations', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/growth/pricing/recommendations');
});

app.post('/api/v1/growth/pricing/apply/:recommendationId', async (req, res) => {
  await proxyToRecommendationService(req, res, `/v1/growth/pricing/apply/${req.params.recommendationId}`);
});

app.post('/api/v1/growth/pricing/dismiss/:recommendationId', async (req, res) => {
  await proxyToRecommendationService(req, res, `/v1/growth/pricing/dismiss/${req.params.recommendationId}`);
});

// Cart Recovery Routes
app.post('/api/v1/growth/cart-recovery/evaluate', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/growth/cart-recovery/evaluate');
});

app.post('/api/v1/growth/cart-recovery/recovered', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/growth/cart-recovery/recovered');
});

app.get('/api/v1/growth/cart-recovery/events', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/growth/cart-recovery/events');
});

// Admin Telemetry
app.get('/api/v1/growth/admin/telemetry', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/growth/admin/telemetry');
});

// Admin Growth Telemetry (for admin-ui dashboard)
app.get('/api/admin/growth/telemetry', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/growth/admin/telemetry');
});

// Semantic Search Routes
app.get('/api/v1/search/semantic', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/semantic');
});

app.post('/api/v1/search/click', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/click');
});

// Seller search index management
app.post('/api/v1/search/enrich/:productId', async (req, res) => {
  await proxyToRecommendationService(req, res, `/v1/search/enrich/${req.params.productId}`);
});

app.post('/api/v1/search/enrich/batch', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/enrich/batch');
});

// Admin search intelligence
app.get('/api/v1/search/admin/zero-results', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/admin/zero-results');
});

app.get('/api/v1/search/admin/analytics', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/admin/analytics');
});

app.post('/api/v1/search/admin/reindex', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/admin/reindex');
});

// Visual Search Routes (Feature 1: Multimodal Visual Search Engine)
// Note: Increase body limit for image uploads
app.post('/api/v1/search/visual', express.json({ limit: '15mb' }), async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/visual');
});

app.post('/api/v1/search/visual/analyze', express.json({ limit: '15mb' }), async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/visual/analyze');
});

app.get('/api/v1/search/visual/analytics', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/search/visual/analytics');
});

// Compare & Configure Routes (Feature 2: Interactive AI Spec Comparator & Dynamic Product Configurator)
app.post('/api/v1/recommendations/compare-and-configure', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/recommendations/compare-and-configure');
});

app.get('/api/v1/recommendations/compare-and-configure/specs/:productId', async (req, res) => {
  await proxyToRecommendationService(req, res, `/v1/recommendations/compare-and-configure/specs/${req.params.productId}`);
});

app.post('/api/v1/recommendations/compare-and-configure/price-check', async (req, res) => {
  await proxyToRecommendationService(req, res, '/v1/recommendations/compare-and-configure/price-check');
});

app.get('/api', (req, res) => {
  res.send({ message: 'Welcome to api-gateway!' });
});

const port = process.env.PORT || 8080;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}/api`);
});
server.on('error', console.error);
