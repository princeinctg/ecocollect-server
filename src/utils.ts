import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { Notification } from "./models";

export class HttpError extends Error {
  status: number;
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, extra?: Record<string, unknown>) {
    super(message); this.status = status; this.extra = extra;
  }
}

export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    Promise.resolve(fn(req, res, next)).catch(next);

export function ok(res: Response, data: unknown, status = 200, extra: Record<string, unknown> = {}) {
  return res.status(status).json({ success: true, data, ...extra });
}

export function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parsePagination(req: Request) {
  const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "10"), 10) || 10));
  return { page, limit, skip: (page - 1) * limit };
}

export function paginationMeta(total: number, page: number, limit: number) {
  return { pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

/** Whitelisted sort: ?sort=newest|oldest|<field>|-<field> */
export function parseSort(req: Request, allowed: string[], fallback = "-createdAt") {
  const raw = String(req.query.sort || "");
  if (!raw || raw === "newest") return fallback;
  if (raw === "oldest") return "createdAt";
  const field = raw.replace(/^-/, "");
  if (allowed.includes(field)) return raw;
  return fallback;
}

export function requireObjectId(id: string, label = "Resource") {
  if (!mongoose.Types.ObjectId.isValid(id)) throw new HttpError(404, `${label} not found`);
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export async function notify(
  userId: unknown, title: string, message: string, type = "info", requestId?: unknown
) {
  if (!userId) return;
  try {
    await Notification.create({
      user: userId, title, message, type,
      requestId: requestId && mongoose.Types.ObjectId.isValid(String(requestId)) ? requestId : null,
    });
  } catch { /* notifications must never break the main flow */ }
}

export function transition(reqDoc: any, status: string, note = "") {
  reqDoc.status = status;
  reqDoc.statusHistory.push({ status, at: new Date(), note });
}

export function generateRequestNumber() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `SWC-${ymd}-${rand}`;
}

export function publicUser(u: any) {
  if (!u) return null;
  const o = typeof u.toJSON === "function" ? u.toJSON() : { ...u };
  delete o.passwordHash;
  return o;
}
