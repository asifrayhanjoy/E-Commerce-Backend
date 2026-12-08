import "./config/env";
import express from 'express';
import cors from "cors"
import cookieParser from 'cookie-parser';
import {
  errorMiddleware,
  notFoundMiddleware,
} from "./middleware/error.middleware";
import router from './routes/order.route';
import { createOrder } from './controllers/order.controller';
import { stripeWebhook } from './controllers/payment.controller';
import { activityLoggerMiddleware } from "../../E-Commerce-BG/src/utils/activityLogger";
import {
  requestIdMiddleware,
  requestTimeoutMiddleware,
} from "../../E-Commerce-BG/src/utils/requestId";
import { startDomainEventProcessor } from "../../E-Commerce-BG/src/utils/domainEvents";
import {
  orderDomainEventHandlers,
  orderEventPrisma,
} from "./utils/domainEventHandlers";


const app = express();

app.use(requestIdMiddleware);
app.use(requestTimeoutMiddleware());
app.use(
  cors({
    origin: [
      "http://localhost:6001",
      "http://localhost:6002",
      "http://localhost:6003",
      "http://localhost:3000",
    ],
    allowedHeaders: ["Authorization", "Content-Type", "x-auth-role", "x-request-id", "Idempotency-Key"],
    exposedHeaders: ["x-request-id", "Retry-After"],
    credentials: true,
  })
);

app.use(cookieParser());
app.use(activityLoggerMiddleware);

app.post("/api/create-order", express.raw({ type: "application/json" }),(req, res, next) => {
    (req as any).rawBody = req.body;
    next();
  },
  createOrder
);

app.post(
  "/api/payments/stripe/webhook",
  express.raw({ type: "application/json" }),
  (req, _res, next) => {
    (req as any).rawBody = req.body;
    next();
  },
  stripeWebhook
);

app.use(express.json());

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to order-service!' });
});
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'order-service', ready: true });
});

app.use("/api", router)
app.use(notFoundMiddleware);
app.use(errorMiddleware);

const port = process.env.PORT || 8282;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}/api`);
  startDomainEventProcessor(orderEventPrisma, orderDomainEventHandlers);
});
server.on('error', console.error);
