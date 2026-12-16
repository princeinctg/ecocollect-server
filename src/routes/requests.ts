import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { CollectionRequest, WasteCategory, ServiceArea, Payment, User } from "../models";
import { requireAuth, requireRole } from "../auth";
import {
  asyncHandler, ok, HttpError, escapeRegex, parsePagination, paginationMeta,
  parseSort, requireObjectId, round2, notify, transition, generateRequestNumber,
} from "../utils";

const router = Router();
router.use(requireAuth);

export const populateRequest = (q: any) =>
  q.populate("customer", "name email phone image")
   .populate("assignedOperator", "name email phone image")
   .populate("area", "name city")
   .populate("items.category", "name image pricePerKg")
   .populate("items.recyclingCenter", "name address");

const createSchema = z.object({
  items: z.array(z.object({
    category: z.string().min(1),
    estimatedKg: z.number().positive("Estimated weight must be greater than 0"),
    description: z.string().optional().default(""),
    image: z.string().optional().default(""),
  })).min(1, "Select at least one waste category"),
  pickupAddress: z.string().trim().min(5, "Pickup address is required"),
  area: z.string().min(1),
  preferredDate: z.string().min(1),
  timeSlot: z.string().trim().min(1, "Time slot is required"),
  instructions: z.string().optional().default(""),
});

router.post("/requests", requireRole("customer"), asyncHandler(async (req, res) => {
  const body = createSchema.parse(req.body);
  const preferredDate = new Date(body.preferredDate);
  if (Number.isNaN(preferredDate.getTime())) throw new HttpError(400, "Invalid preferred date");

  requireObjectId(body.area, "Service area");
  const area: any = await ServiceArea.findOne({ _id: body.area, isActive: true });
  if (!area) throw new HttpError(400, "Selected service area is not available");

  const ids = body.items.map((i) => i.category);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, "Duplicate waste categories are not allowed");
  for (const id of ids) requireObjectId(id, "Category");
  const categories: any[] = await WasteCategory.find({ _id: { $in: ids }, isActive: true });
  if (categories.length !== ids.length)
    throw new HttpError(400, "One or more selected categories are not available");
  const byId = new Map(categories.map((c) => [String(c._id), c]));

  const items = body.items.map((i) => {
    const cat = byId.get(i.category);
    return {
      category: cat._id,
      nameSnapshot: cat.name,
      pricePerKgSnapshot: cat.pricePerKg,
      estimatedKg: i.estimatedKg,
      description: i.description || "",
      image: i.image || "",
    };
  });
  const estimatedFee = round2(items.reduce((s, i) => s + i.estimatedKg * i.pricePerKgSnapshot, 0));

  let request: any = null;
  for (let attempt = 0; attempt < 5 && !request; attempt++) {
    try {
      request = await CollectionRequest.create({
        requestNumber: generateRequestNumber(),
        customer: req.user!._id,
        items,
        pickupAddress: body.pickupAddress,
        area: area._id,
        areaNameSnapshot: `${area.name}, ${area.city}`,
        preferredDate,
        timeSlot: body.timeSlot,
        instructions: body.instructions || "",
        status: "REQUESTED",
        paymentStatus: "UNPAID",
        estimatedFee,
        statusHistory: [{ status: "REQUESTED", at: new Date(), note: "Request submitted" }],
      });
    } catch (err: any) {
      if (err?.code !== 11000 || attempt === 4) throw err; // retry request-number collision only
    }
  }

  const admins = await User.find({ role: "admin", isActive: true }).select("_id");
  await Promise.all(admins.map((a) =>
    notify(a._id, "New collection request",
      `${req.user!.name} submitted request ${request.requestNumber}`, "request", request._id)));

  return ok(res, await populateRequest(CollectionRequest.findById(request._id)), 201);
}));

router.get("/requests/my", requireRole("customer"), asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { customer: req.user!._id };
  if (req.query.status) filter.status = String(req.query.status);
  const search = String(req.query.search || "").trim();
  if (search) filter.requestNumber = new RegExp(escapeRegex(search), "i");
  const sort = parseSort(req, ["createdAt", "preferredDate", "estimatedFee", "finalFee"]);
  const [data, total] = await Promise.all([
    populateRequest(CollectionRequest.find(filter)).sort(sort).skip(skip).limit(limit),
    CollectionRequest.countDocuments(filter),
  ]);
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));

router.get("/requests/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Request");
  const request: any = await populateRequest(CollectionRequest.findById(req.params.id));
  if (!request) throw new HttpError(404, "Request not found");
  const uid = String(req.user!._id);
  const ownerId = String(request.customer?._id || request.customer);
  const operatorId = request.assignedOperator
    ? String(request.assignedOperator._id || request.assignedOperator) : "";
  const allowed =
    req.user!.role === "admin" ||
    (req.user!.role === "customer" && ownerId === uid) ||
    (req.user!.role === "operator" && operatorId === uid);
  if (!allowed) throw new HttpError(403, "You do not have access to this request");
  return ok(res, request);
}));

router.post("/requests/:id/cancel", requireRole("customer"), asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Request");
  const request: any = await CollectionRequest.findOne({ _id: req.params.id, customer: req.user!._id });
  if (!request) throw new HttpError(404, "Request not found");
  if (!["REQUESTED", "APPROVED", "SCHEDULED"].includes(request.status))
    throw new HttpError(400, `A request in ${request.status} status cannot be cancelled`);
  transition(request, "CANCELLED", "Cancelled by customer");
  await request.save();
  if (request.assignedOperator)
    await notify(request.assignedOperator, "Request cancelled",
      `Request ${request.requestNumber} was cancelled by the customer`, "request", request._id);
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

router.get("/payments/my", requireRole("customer"), asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { customer: req.user!._id };
  if (req.query.status) filter.status = String(req.query.status);
  const [data, total] = await Promise.all([
    Payment.find(filter).populate("request", "requestNumber status finalFee")
      .sort("-createdAt").skip(skip).limit(limit),
    Payment.countDocuments(filter),
  ]);
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));

router.get("/dashboard/customer", requireRole("customer"), asyncHandler(async (req, res) => {
  const customerId = new mongoose.Types.ObjectId(String(req.user!._id));
  const [statusAgg, weightAgg, paidAgg, recent] = await Promise.all([
    CollectionRequest.aggregate([
      { $match: { customer: customerId } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    CollectionRequest.aggregate([
      { $match: { customer: customerId } },
      { $unwind: "$items" },
      { $group: { _id: null, totalWasteCollected: { $sum: { $ifNull: ["$items.actualKg", 0] } },
                  totalRecycled: { $sum: { $ifNull: ["$items.recyclableKg", 0] } } } },
    ]),
    Payment.aggregate([
      { $match: { customer: customerId, status: "PAID" } },
      { $group: { _id: null, totalAmountPaid: { $sum: "$amount" }, payments: { $sum: 1 } } },
    ]),
    populateRequest(CollectionRequest.find({ customer: customerId })).sort("-createdAt").limit(5),
  ]);
  const byStatus: Record<string, number> = {};
  let totalRequests = 0;
  for (const s of statusAgg) { byStatus[s._id] = s.count; totalRequests += s.count; }
  return ok(res, {
    totalRequests,
    pendingRequests: byStatus.REQUESTED || 0,
    scheduledPickups: byStatus.SCHEDULED || 0,
    completedCollections: byStatus.COMPLETED || 0,
    totalWasteCollected: round2(weightAgg[0]?.totalWasteCollected || 0),
    totalRecycled: round2(weightAgg[0]?.totalRecycled || 0),
    totalAmountPaid: round2(paidAgg[0]?.totalAmountPaid || 0),
    statusOverview: Object.entries(byStatus).map(([status, count]) => ({ status, count })),
    recentRequests: recent,
  });
}));

export default router;
