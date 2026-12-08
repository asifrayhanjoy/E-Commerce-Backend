/**
 * This is not a production server yet!
 * This is only a minimal backend to get started.
 */

import "./config/env";
import express from 'express';
import * as path from 'path';
import {
  requestIdMiddleware,
  requestTimeoutMiddleware,
} from "../../E-Commerce-BG/src/utils/requestId";

const app = express();

app.use(requestIdMiddleware);
app.use(requestTimeoutMiddleware());
app.use('/assets', express.static(path.join(__dirname, 'assets')));

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to logger-service!' });
});

app.get('/api', (req, res) => {
  res.send({ message: 'Welcome to logger-service!' });
});
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'logger-service', ready: true });
});

const port = process.env.PORT || 8585;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}`);
});
server.on('error', console.error);
