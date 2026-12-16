import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import mongoose from "mongoose";
import { ZodError } from "zod";
import authRouter from "./routes/auth";
import publicRouter from "./routes/public";
import requestsRouter from "./routes/requests";
import { paymentsRouter, stripeWebhook } from "./routes/payments";
import operatorRouter from "./routes/operator";
import adminRouter from "./routes/admin";
import { notificationsRouter, aiRouter, uploadRouter } from "./routes/misc";
import { HttpError } from "./utils";

const app = express();
app.set("trust proxy", 1);
app.use(helmet());

const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",").map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin) || process.env.NODE_ENV !== "production")
      return cb(null, true);
    return cb(new Error("Not allowed by CORS"));
  },
  credentials: true,
}));

// Stripe webhook needs the raw body for signature verification: mount first.
app.post("/api/payments/webhook", express.raw({ type: "application/json" }), stripeWebhook);

app.use(express.json({ limit: "3mb" }));

if (process.env.NODE_ENV !== "test") {
  app.use("/api", rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false }));
  app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, max: 100, standardHeaders: true, legacyHeaders: false }));
  app.use("/api/ai", rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false }));
}

app.get("/health", (_req, res) => res.json({ success: true, status: "ok", service: "smart-waste-server" }));
app.get("/ready", (_req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  return res.status(dbReady ? 200 : 503).json({
    success: dbReady, status: dbReady ? "ready" : "not-ready",
    database: dbReady ? "connected" : "disconnected",
  });
});
app.get("/", (_req, res) => res.json({
  success: true, service: "Smart Waste Collection & Recycling Platform API", health: "/health",
}));

app.use("/api/auth", authRouter);
app.use("/api", publicRouter);
app.use("/api/ai", aiRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/upload", uploadRouter);
app.use("/api", paymentsRouter);
app.use("/api/operator", operatorRouter);
app.use("/api/admin", adminRouter);
// requestsRouter applies requireAuth to everything under it: mount last.
app.use("/api", requestsRouter);

app.use((_req, _res, next) => next(new HttpError(404, "Route not found")));

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      message: err.errors.map((e) => e.message).join("; ") || "Validation failed",
      errors: err.errors,
    });
  }
  if (err?.code === 11000) {
    const field = Object.keys(err.keyPattern || err.keyValue || {})[0] || "field";
    return res.status(409).json({ success: false, message: `Duplicate value for ${field}` });
  }
  const status = err instanceof HttpError ? err.status : err.status || 500;
  if (status >= 500 && !(err instanceof HttpError)) console.error(err);
  return res.status(status).json({
    success: false,
    message: err.message || "Internal server error",
    ...(err instanceof HttpError && err.extra ? err.extra : {}),
  });
});

export default app;
