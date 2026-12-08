import "./config/env";
import express from "express";
import cookieParser from "cookie-parser";
import router from "./routes/routes";
import {
  requestIdMiddleware,
  requestTimeoutMiddleware,
} from "../../E-Commerce-BG/src/utils/requestId";

const app = express();

app.use(requestIdMiddleware);
app.use(requestTimeoutMiddleware());
app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ limit: "100mb", extended: true }));
app.use(cookieParser());

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to recommendation-service!' });
});

app.get('/api', (req, res) => {
  res.send({ message: 'Welcome to recommendation-service!' });
});
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'recommendation-service', ready: true });
});

app.use("/api/v1", router);
app.use("/api", router);

app.use((error: any, req: any, res: any, _next: any) => {
  const status =
    typeof error?.status === "number" && error.status >= 400 && error.status <= 599
      ? error.status
      : 500;
  const requestId = req.requestId || req.get("x-request-id") || "unknown";
  console.error("Recommendation service request failed", {
    requestId,
    status,
    errorName: error instanceof Error ? error.name : "UnknownError",
  });

  return res.status(status).json({
    status: "error",
    code: status >= 500 ? "RECOMMENDATION_SERVICE_ERROR" : "REQUEST_ERROR",
    message:
      process.env.NODE_ENV === "production"
        ? "Something went wrong, please try again!"
        : error instanceof Error
          ? error.message
          : "Request failed.",
    requestId,
  });
});

const port = process.env.PORT || 8686;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}`);
});
server.on('error', console.error);
