import "./config/env";
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import {
  requestIdMiddleware,
  requestTimeoutMiddleware,
} from '../../E-Commerce-BG/src/utils/requestId';

const router = require('./routers/admin.router').default;
const { getAdminDashboard } = require('./controllers/admin.controllers');

const app = express();
app.use(requestIdMiddleware);
app.use(requestTimeoutMiddleware());
app.use(
  cors({
    origin: true,
    exposedHeaders: ['x-request-id', 'Retry-After'],
    credentials: true,
  })
);
app.use(express.json());
app.use(cookieParser());

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to admin-service!' });
});

app.get('/api/v1/admin/dashboard', getAdminDashboard);
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'admin-service', ready: true });
});

const errorMiddleware: ErrorRequestHandler = (err, req, res, _next) => {
  const requestId = req.requestId || req.get('x-request-id') || 'unknown';

  const status =
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : 500;
  console.error('Admin service request failed', {
    requestId,
    status,
    errorName: err instanceof Error ? err.name : 'UnknownError',
  });

  return res.status(status).json({
    status: 'error',
    requestId,
    message:
      process.env.NODE_ENV !== 'production'
        ? err.message
        : 'Something went wrong, please try again!',
  });
};

app.use("/api",router)
app.use(errorMiddleware);

const port = process.env.PORT || 8383;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}/api`);
});
server.on('error', console.error);
