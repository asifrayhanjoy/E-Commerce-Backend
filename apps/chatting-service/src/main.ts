import "./config/env";
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from "cors";
import chatRouter from "./routes/chat.route";
import { createChatSocketServer } from "./websocket";
import {
  requestIdMiddleware,
  requestTimeoutMiddleware,
} from "../../E-Commerce-BG/src/utils/requestId";

const app = express();

app.set("trust proxy", 1);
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
    allowedHeaders: ["Authorization", "Content-Type", "x-auth-role", "x-request-id"],
    exposedHeaders: ["x-request-id", "Retry-After"],
    credentials: true,
  })
);
app.use(express.json());
app.use(cookieParser());

app.get('/', (req, res) => {
  res.send({ message: 'Welcome to chatting-service!' });
});
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'chatting-service', ready: true });
});

app.use("/api/v1/chats", chatRouter);

app.use((req, res) => {
  return res.status(404).json({
    status: "error",
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
});

app.use((err: any, req: any, res: any, _next: any) => {
  const status = typeof err.status === "number" ? err.status : 500;
  const requestId = req.requestId || req.get("x-request-id") || "unknown";
  console.error("Chatting service request failed", {
    requestId,
    status,
    errorName: err instanceof Error ? err.name : "UnknownError",
  });

  return res.status(status).json({
    status: "error",
    requestId,
    message:
      process.env.NODE_ENV !== "production"
        ? err.message
        : "Something went wrong, please try again!",
  });
});

const port = process.env.PORT || 8484;
const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}`);
});
createChatSocketServer(server);
server.on('error', console.error);
