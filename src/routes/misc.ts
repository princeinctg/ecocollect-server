import { Router } from "express";
import { z } from "zod";
import { Notification } from "../models";
import { requireAuth } from "../auth";
import {
  asyncHandler, ok, HttpError, parsePagination, paginationMeta, requireObjectId,
} from "../utils";

/* ---------------- Notifications ---------------- */
export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

notificationsRouter.get("/", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { user: req.user!._id };
  if (req.query.isRead !== undefined) filter.isRead = req.query.isRead === "true";
  const [data, total, unreadCount] = await Promise.all([
    Notification.find(filter).sort("-createdAt").skip(skip).limit(limit),
    Notification.countDocuments(filter),
    Notification.countDocuments({ user: req.user!._id, isRead: false }),
  ]);
  return ok(res, data, 200, { ...paginationMeta(total, page, limit), unreadCount });
}));

notificationsRouter.patch("/read-all", asyncHandler(async (req, res) => {
  await Notification.updateMany({ user: req.user!._id, isRead: false }, { isRead: true });
  return ok(res, { updated: true });
}));

notificationsRouter.patch("/:id/read", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Notification");
  const n = await Notification.findOneAndUpdate(
    { _id: req.params.id, user: req.user!._id }, { isRead: true }, { new: true });
  if (!n) throw new HttpError(404, "Notification not found");
  return ok(res, n);
}));

/* ---------------- AI assistant (Gemini) ---------------- */
export const aiRouter = Router();

const chatSchema = z.object({
  messages: z.array(z.object({
    role: z.enum(["user", "assistant", "model"]).default("user"),
    content: z.string().trim().min(1).max(4000),
  })).min(1).max(30).optional(),
  message: z.string().trim().min(1).max(4000).optional(),
  history: z.array(z.object({
    role: z.enum(["user", "assistant", "model"]).default("user"),
    content: z.string().trim().min(1).max(4000),
  })).max(30).optional(),
}).transform((b) => ({
  messages: b.messages ?? [...(b.history ?? []), ...(b.message ? [{ role: "user" as const, content: b.message }] : [])],
})).refine((b) => b.messages.length >= 1, { message: "message is required" });

const SYSTEM_INSTRUCTION = [
  "You are the Smart Waste Collection & Recycling Platform assistant.",
  "Help users understand waste categories (plastic, paper, glass, metal, e-waste, organic),",
  "suggest the right category for described waste, explain how materials are recycled,",
  "guide users through requesting a pickup (submit request -> admin approves -> operator",
  "collects -> customer pays the final fee -> waste is sorted and recycled), and give",
  "waste-reduction tips. Keep answers concise and friendly.",
  "Never invent collection records, payment information, prices, or platform statistics.",
  "If asked about a specific request, payment, or statistic, tell the user to check their",
  "dashboard, because you do not have access to their account data.",
].join(" ");

aiRouter.post("/chat", asyncHandler(async (req, res) => {
  const body = chatSchema.parse(req.body);
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey)
    throw new HttpError(503, "Sorry, the AI assistant is temporarily unavailable. Please try again later.");
  // gemini-2.0-flash was shut down (404). Default to a current model and,
  // if the configured model is unavailable (404), fall back to other
  // current models so a stale GEMINI_MODEL env cannot break the chatbot.
  const models = [...new Set([
    process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-2.5-flash-lite",
  ])];

  let response: globalThis.Response | null = null;
  for (const model of models) {
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
            contents: body.messages.map((m) => ({
              role: m.role === "user" ? "user" : "model",
              parts: [{ text: m.content }],
            })),
          }),
        }
      );
    } catch {
      throw new HttpError(502, "AI service is unreachable right now. Please try again.");
    }
    if (response.ok) break;
    console.error(`Gemini model ${model} returned ${response.status}`);
    if (response.status !== 404) break;
  }
  if (!response || !response.ok)
    throw new HttpError(502, `AI service error (${response?.status ?? "unknown"}). Please try again later.`);

  const data: any = await response.json().catch(() => null);
  const reply = data?.candidates?.[0]?.content?.parts
    ?.map((p: any) => p.text || "").join("").trim();
  if (!reply) throw new HttpError(502, "AI service returned an empty response. Please try again.");
  return ok(res, { reply, message: reply, role: "assistant" });
}));

/* ---------------- Image upload ---------------- */
export const uploadRouter = Router();
uploadRouter.use(requireAuth);

const uploadSchema = z.object({
  image: z.string().min(1, "Image data URL is required"),
});

uploadRouter.post("/image", asyncHandler(async (req, res) => {
  const { image } = uploadSchema.parse(req.body);
  const match = image.match(/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new HttpError(400, "Only PNG, JPG, WEBP or GIF images are allowed (base64 data URL)");
  const approxBytes = Math.floor((match[2].length * 3) / 4);
  if (approxBytes > 2 * 1024 * 1024) throw new HttpError(400, "Image must be 2MB or smaller");

  // Cloudinary is the primary image host (Assignment requirement).
  if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_UPLOAD_PRESET) {
    const form = new FormData();
    form.set("file", image);
    form.set("upload_preset", process.env.CLOUDINARY_UPLOAD_PRESET);
    if (process.env.CLOUDINARY_FOLDER) form.set("folder", process.env.CLOUDINARY_FOLDER);
    const r = await fetch(
      `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload`,
      { method: "POST", body: form }).catch(() => null);
    const data: any = r ? await r.json().catch(() => null) : null;
    if (data?.secure_url) return ok(res, { url: data.secure_url, provider: "cloudinary" });
    throw new HttpError(502, "Image upload to Cloudinary failed");
  }

  if (process.env.IMGBB_API_KEY) {
    const form = new URLSearchParams();
    form.set("image", match[2]);
    const r = await fetch(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`,
      { method: "POST", body: form }).catch(() => null);
    const data: any = r ? await r.json().catch(() => null) : null;
    const url = data?.data?.display_url || data?.data?.url;
    if (url) return ok(res, { url, provider: "imgbb" });
    throw new HttpError(502, "Image upload to ImgBB failed");
  }

  return ok(res, {
    url: image,
    provider: "passthrough",
    note: "No image host configured (CLOUDINARY_CLOUD_NAME/CLOUDINARY_UPLOAD_PRESET); returning the data URL as-is.",
  });
}));
