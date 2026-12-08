/**
 * This is not a production server yet!
 * This is only a minimal backend to get started.
 */

import express from 'express';
import * as path from 'path';

const app = express();

app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.use(express.json({ limit: "4kb" }));

app.post('/api/v1/ai/copilot', async (req, res) => {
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
    const response = await fetch(`${serviceUrl}/api/ai/copilot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(12000),
    });
    const body = await response.text();
    res.status(response.status);
    res.type(response.headers.get('content-type') || 'application/json');
    return res.send(body);
  } catch (error) {
    console.error('AI copilot service request failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return res.status(502).json({
      success: false,
      message: 'Shopping assistant is temporarily unavailable.',
    });
  }
});

app.get('/api', (req, res) => {
  res.send({ message: 'Welcome to api-gateway!' });
});

const port = process.env.PORT || 8080;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}/api`);
});
server.on('error', console.error);
