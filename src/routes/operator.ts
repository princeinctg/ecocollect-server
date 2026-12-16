import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { CollectionRequest, RecyclingCenter } from "../models";
import { requireAuth, requireRole } from "../auth";
import { populateRequest } from "./requests";
import {
  asyncHandler, ok, HttpError, escapeRegex, parsePagination, paginationMeta,
  parseSort, requireObjectId, round2, notify, transition,
} from "../utils";

const router = Router();
router.use(requireAuth, requireRole("operator"));

async function ownRequest(req: any, id: string) {
  requireObjectId(id, "Request");
  const request: any = await CollectionRequest.findById(id);
  if (!request) throw new HttpError(404, "Request not found");
  if (String(request.assignedOperator || "") !== String(req.user._id))
    throw new HttpError(403, "This request is not assigned to you");
  return request;
}

router.get("/dashboard", asyncHandler(async (req, res) => {
  const operatorId = new mongoose.Types.ObjectId(String(req.user!._id));
  const [statusAgg, weightAgg, categoryAgg, recent] = await Promise.all([
    CollectionRequest.aggregate([
      { $match: { assignedOperator: operatorId } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    CollectionRequest.aggregate([
      { $match: { assignedOperator: operatorId } },
      { $unwind: "$items" },
      { $group: { _id: null,
        totalCollectedWeight: { $sum: { $ifNull: ["$items.actualKg", 0] } },
        totalRecycled: { $sum: { $ifNull: ["$items.recyclableKg", 0] } },
        totalNonRecyclable: { $sum: { $ifNull: ["$items.nonRecyclableKg", 0] } } } },
    ]),
    CollectionRequest.aggregate([
      { $match: { assignedOperator: operatorId } },
      { $unwind: "$items" },
      { $group: { _id: "$items.nameSnapshot",
        totalKg: { $sum: { $ifNull: ["$items.actualKg", 0] } }, count: { $sum: 1 } } },
      { $sort: { totalKg: -1 } },
    ]),
    populateRequest(CollectionRequest.find({ assignedOperator: operatorId })).sort("-createdAt").limit(5),
  ]);
  const byStatus: Record<string, number> = {};
  let totalAssigned = 0;
  for (const s of statusAgg) { byStatus[s._id] = s.count; totalAssigned += s.count; }
  return ok(res, {
    totalAssignedRequests: totalAssigned,
    newAssignedRequests: byStatus.APPROVED || 0,
    scheduledPickups: byStatus.SCHEDULED || 0,
    collectedRequests: (byStatus.COLLECTED || 0) + (byStatus.AWAITING_PAYMENT || 0) + (byStatus.PAID || 0),
    completedRequests: byStatus.COMPLETED || 0,
    totalCollectedWeight: round2(weightAgg[0]?.totalCollectedWeight || 0),
    totalRecycled: round2(weightAgg[0]?.totalRecycled || 0),
    totalNonRecyclable: round2(weightAgg[0]?.totalNonRecyclable || 0),
    categoryDistribution: categoryAgg.map((c) => ({ category: c._id, totalKg: round2(c.totalKg), count: c.count })),
    statusOverview: Object.entries(byStatus).map(([status, count]) => ({ status, count })),
    recentRequests: recent,
  });
}));

router.get("/requests", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { assignedOperator: req.user!._id };
  if (req.query.status) filter.status = String(req.query.status);
  const search = String(req.query.search || "").trim();
  if (search) filter.requestNumber = new RegExp(escapeRegex(search), "i");
  const sort = parseSort(req, ["createdAt", "preferredDate", "scheduledDate"]);
  const [data, total] = await Promise.all([
    populateRequest(CollectionRequest.find(filter)).sort(sort).skip(skip).limit(limit),
    CollectionRequest.countDocuments(filter),
  ]);
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));

const scheduleSchema = z.object({
  scheduledDate: z.string().optional(),
  date: z.string().optional(),
  scheduledTimeSlot: z.string().optional(),
  timeSlot: z.string().optional(),
}).refine((b) => (b.scheduledDate || b.date) && (b.scheduledTimeSlot || b.timeSlot),
  { message: "Scheduled date and time slot are required" });

router.post("/requests/:id/schedule", asyncHandler(async (req, res) => {
  const body = scheduleSchema.parse(req.body);
  const request = await ownRequest(req, req.params.id);
  if (request.status !== "APPROVED")
    throw new HttpError(400, `Only APPROVED requests can be scheduled (current: ${request.status})`);
  const date = new Date((body.scheduledDate || body.date)!);
  if (Number.isNaN(date.getTime())) throw new HttpError(400, "Invalid scheduled date");
  request.scheduledDate = date;
  request.scheduledTimeSlot = body.scheduledTimeSlot || body.timeSlot;
  transition(request, "SCHEDULED", `Pickup scheduled for ${request.scheduledTimeSlot}`);
  await request.save();
  await notify(request.customer, "Pickup scheduled",
    `Your pickup for request ${request.requestNumber} is scheduled`, "schedule", request._id);
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

const collectSchema = z.object({
  items: z.array(z.object({
    itemId: z.string().optional(),
    category: z.string().optional(),
    categoryId: z.string().optional(),
    actualKg: z.number().positive("Actual weight must be greater than 0"),
  })).min(1),
  collectionNotes: z.string().optional().default(""),
  proofImage: z.string().optional().default(""),
});

router.post("/requests/:id/collect", asyncHandler(async (req, res) => {
  const body = collectSchema.parse(req.body);
  const request = await ownRequest(req, req.params.id);
  if (request.status !== "SCHEDULED")
    throw new HttpError(400, `Only SCHEDULED requests can be collected (current: ${request.status})`);

  for (const item of request.items) {
    const entry = body.items.find(
      (i) => (i.itemId && i.itemId === String(item._id)) ||
             ((i.category || i.categoryId) && (i.category || i.categoryId) === String(item.category))
    );
    if (!entry) throw new HttpError(400, `Actual weight is required for ${item.nameSnapshot}`);
    item.actualKg = entry.actualKg;
  }
  request.collectedAt = new Date();
  request.collectionNotes = body.collectionNotes || "";
  if (body.proofImage) request.proofImage = body.proofImage;
  transition(request, "COLLECTED", "Waste collected; actual weights recorded");

  // Final fee is always calculated on the backend from saved unit prices.
  request.finalFee = round2(
    request.items.reduce((s: number, i: any) => s + i.actualKg * i.pricePerKgSnapshot, 0)
  );
  transition(request, "AWAITING_PAYMENT", `Final fee calculated: ${request.finalFee} BDT`);
  await request.save();
  await notify(request.customer, "Waste collected - payment due",
    `Request ${request.requestNumber} collected. Final fee: ${request.finalFee} BDT`,
    "payment", request._id);
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

router.get("/recycling", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { assignedOperator: req.user!._id, status: "PAID" };
  const search = String(req.query.search || "").trim();
  if (search) filter.requestNumber = new RegExp(escapeRegex(search), "i");
  const [data, total] = await Promise.all([
    populateRequest(CollectionRequest.find(filter)).sort("-updatedAt").skip(skip).limit(limit),
    CollectionRequest.countDocuments(filter),
  ]);
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));

const recyclingSchema = z.object({
  items: z.array(z.object({
    itemId: z.string().optional(),
    category: z.string().optional(),
    categoryId: z.string().optional(),
    recyclableKg: z.number().min(0),
    nonRecyclableKg: z.number().min(0),
    recyclingCenter: z.string().optional().nullable(),
    processingNotes: z.string().optional().default(""),
  })).min(1),
});

router.post("/requests/:id/recycling", asyncHandler(async (req, res) => {
  const body = recyclingSchema.parse(req.body);
  const request = await ownRequest(req, req.params.id);
  if (request.status !== "PAID")
    throw new HttpError(400, `Recycling can only be recorded for PAID requests (current: ${request.status})`);

  // Validate everything before mutating anything.
  const planned: { item: any; entry: any }[] = [];
  for (const entry of body.items) {
    const item = request.items.find(
      (i: any) => (entry.itemId && entry.itemId === String(i._id)) ||
                  ((entry.category || entry.categoryId) && (entry.category || entry.categoryId) === String(i.category))
    );
    if (!item) throw new HttpError(400, "Recycling entry does not match any item in this request");
    if (item.actualKg == null) throw new HttpError(400, `No actual weight recorded for ${item.nameSnapshot}`);
    if (Math.abs(entry.recyclableKg + entry.nonRecyclableKg - item.actualKg) > 0.001)
      throw new HttpError(400,
        `Recyclable + non-recyclable must equal actual weight (${item.actualKg} kg) for ${item.nameSnapshot}`);
    if (entry.recyclingCenter) {
      requireObjectId(entry.recyclingCenter, "Recycling center");
      const center = await RecyclingCenter.findOne({ _id: entry.recyclingCenter, isActive: true });
      if (!center) throw new HttpError(400, "Selected recycling center is not available");
    }
    planned.push({ item, entry });
  }
  for (const { item, entry } of planned) {
    item.recyclableKg = entry.recyclableKg;
    item.nonRecyclableKg = entry.nonRecyclableKg;
    item.recyclingCenter = entry.recyclingCenter || item.recyclingCenter || null;
    item.processingNotes = entry.processingNotes || "";
    item.processingStatus = "PROCESSED";
  }
  await request.save();
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

router.post("/requests/:id/complete", asyncHandler(async (req, res) => {
  const request = await ownRequest(req, req.params.id);
  if (request.status !== "PAID")
    throw new HttpError(400, `Only PAID requests can be completed (current: ${request.status})`);
  if (!request.items.every((i: any) => i.processingStatus === "PROCESSED"))
    throw new HttpError(400, "All waste categories must be processed before completing the request");
  transition(request, "COMPLETED", "Recycling completed");
  await request.save();
  await notify(request.customer, "Recycling completed",
    `Request ${request.requestNumber} has been fully processed`, "recycling", request._id);
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

export default router;
