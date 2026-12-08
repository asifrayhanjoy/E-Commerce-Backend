import cors from "cors";
import cookieParser from "cookie-parser";
import express from "express";
import * as path from "path";
import "./config/env";
import morgan from "morgan";
import {
  errorMiddleware,
  notFoundMiddleware,
} from "./middleware/error.middleware";
import { getHomeProducts } from "./controller/product.controller";
import { postAiCopilot } from "./controller/copilot.controller";
import productRouter from "./routes/product.route";
import { activityLoggerMiddleware } from "../../src/utils/activityLogger";
import {
  requestIdMiddleware,
  requestTimeoutMiddleware,
} from "../../src/utils/requestId";

const app = express();
const corsOrigins = [
  "http://localhost:6001",
  "http://localhost:6002",
  "http://localhost:6003",
  "http://localhost:3000",
  ...(process.env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
];

app.set("trust proxy", 1);
app.use(requestIdMiddleware);
app.use(requestTimeoutMiddleware());
app.use(
  cors({
    origin: corsOrigins,
    allowedHeaders: ["Authorization", "Content-Type", "x-auth-role", "x-request-id"],
    exposedHeaders: ["x-request-id", "Retry-After"],
    credentials: true,
  })
);
app.use(morgan((tokens, req, res) =>
  `${tokens.method(req, res)} ${req.url?.split("?")[0] || "/"} ${tokens.status(req, res)} ${tokens["response-time"](req, res)} ms requestId=${res.getHeader("x-request-id") || "unknown"}`
));
app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ limit: "100mb", extended: true }));
app.use(cookieParser());
app.use(activityLoggerMiddleware);
app.use("/assets", express.static(path.join(__dirname, "assets")));

app.post("/api/v1/ai/copilot", postAiCopilot);
app.get("/api", (req, res) => {
  res.send({ message: "Welcome to product-service!" });
});
app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "product-service", ready: true });
});

app.use("/api/v1/products", productRouter);
app.get("/get-home-products", getHomeProducts);
app.use(notFoundMiddleware);
app.use(errorMiddleware);

export default app;
