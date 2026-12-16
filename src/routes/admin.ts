import { Router } from "express";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { z } from "zod";
import {
  User, WasteCategory, ServiceArea, RecyclingCenter, CollectionRequest, Payment,
} from "../models";
import { requireAuth, requireRole } from "../auth";
import { populateRequest } from "./requests";
import {
  asyncHandler, ok, HttpError, escapeRegex, parsePagination, paginationMeta,
  parseSort, requireObjectId, round2, notify, transition, publicUser,
} from "../utils";

const router = Router();
router.use(requireAuth, requireRole("admin"));

/* ---------------- Dashboard (aggregation) ---------------- */
router.get("/dashboard", asyncHandler(async (_req, res) => {
  const [
    customers, operators, statusAgg, weightAgg, revenueAgg,
    monthlyRequests, monthlyRevenue, categoryAgg, areaAgg, centerAgg, recent,
  ] = await Promise.all([
    User.countDocuments({ role: "customer" }),
    User.countDocuments({ role: "operator" }),
    CollectionRequest.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
    CollectionRequest.aggregate([
      { $unwind: "$items" },
      { $group: { _id: null,
        totalWasteCollected: { $sum: { $ifNull: ["$items.actualKg", 0] } },
        totalRecycled: { $sum: { $ifNull: ["$items.recyclableKg", 0] } },
        totalNonRecyclable: { $sum: { $ifNull: ["$items.nonRecyclableKg", 0] } } } },
    ]),
    Payment.aggregate([
      { $match: { status: "PAID" } },
      { $group: { _id: null, totalRevenue: { $sum: "$amount" }, payments: { $sum: 1 } } },
    ]),
    CollectionRequest.aggregate([
      { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    Payment.aggregate([
      { $match: { status: "PAID" } },
      { $group: { _id: { $dateToString: { format: "%Y-%m", date: { $ifNull: ["$paidAt", "$createdAt"] } } },
                  revenue: { $sum: "$amount" } } },
      { $sort: { _id: 1 } },
    ]),
    CollectionRequest.aggregate([
      { $unwind: "$items" },
      { $group: { _id: "$items.nameSnapshot",
        totalKg: { $sum: { $ifNull: ["$items.actualKg", 0] } },
        estimatedKg: { $sum: "$items.estimatedKg" }, count: { $sum: 1 } } },
      { $sort: { totalKg: -1 } },
    ]),
    CollectionRequest.aggregate([
      { $group: { _id: "$areaNameSnapshot", count: { $sum: 1 },
                  revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "PAID"] }, { $ifNull: ["$finalFee", 0] }, 0] } } } },
      { $sort: { count: -1 } },
    ]),
    CollectionRequest.aggregate([
      { $unwind: "$items" },
      { $match: { "items.recyclingCenter": { $ne: null } } },
      { $lookup: { from: "recyclingcenters", localField: "items.recyclingCenter",
                   foreignField: "_id", as: "center" } },
      { $unwind: { path: "$center", preserveNullAndEmptyArrays: true } },
      { $group: { _id: "$center.name",
        processedKg: { $sum: { $ifNull: ["$items.recyclableKg", 0] } }, count: { $sum: 1 } } },
      { $sort: { processedKg: -1 } },
    ]),
    populateRequest(CollectionRequest.find({})).sort("-createdAt").limit(5),
  ]);

  const byStatus: Record<string, number> = {};
  let totalRequests = 0;
  for (const s of statusAgg) { byStatus[s._id] = s.count; totalRequests += s.count; }

  return ok(res, {
    totalCustomers: customers,
    totalOperators: operators,
    totalRequests,
    pendingRequests: byStatus.REQUESTED || 0,
    scheduledPickups: byStatus.SCHEDULED || 0,
    completedRequests: byStatus.COMPLETED || 0,
    totalWasteCollected: round2(weightAgg[0]?.totalWasteCollected || 0),
    totalRecycledWaste: round2(weightAgg[0]?.totalRecycled || 0),
    totalNonRecyclableWaste: round2(weightAgg[0]?.totalNonRecyclable || 0),
    recycledVsNonRecycled: [
      { name: "Recycled", value: round2(weightAgg[0]?.totalRecycled || 0) },
      { name: "Non-Recycled", value: round2(weightAgg[0]?.totalNonRecyclable || 0) },
    ],
    totalRevenue: round2(revenueAgg[0]?.totalRevenue || 0),
    monthlyRequests: monthlyRequests.map((m) => ({ month: m._id, count: m.count })),
    monthlyRevenue: monthlyRevenue.map((m) => ({ month: m._id, revenue: round2(m.revenue) })),
    categoryDistribution: categoryAgg.map((c) => ({
      category: c._id, totalKg: round2(c.totalKg), estimatedKg: round2(c.estimatedKg), count: c.count,
    })),
    statusDistribution: Object.entries(byStatus).map(([status, count]) => ({ status, count })),
    areaWise: areaAgg.map((a) => ({ area: a._id || "Unknown", count: a.count, revenue: round2(a.revenue) })),
    recyclingCenters: centerAgg.map((c) => ({
      center: c._id || "Unknown", processedKg: round2(c.processedKg), count: c.count,
    })),
    recentRequests: recent,
  });
}));

/* ---------------- Categories CRUD ---------------- */
const categorySchema = z.object({
  name: z.string().trim().min(2),
  description: z.string().optional().default(""),
  image: z.string().optional().default(""),
  pricePerKg: z.number().min(0),
  examples: z.array(z.string()).optional().default([]),
  isActive: z.boolean().optional().default(true),
});
const categoryPatch = categorySchema.partial();

router.get("/categories", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = {};
  const search = String(req.query.search || "").trim();
  if (search) filter.name = new RegExp(escapeRegex(search), "i");
  if (req.query.isActive !== undefined) filter.isActive = req.query.isActive === "true";
  const sort = parseSort(req, ["name", "pricePerKg", "createdAt"], "name");
  const [data, total] = await Promise.all([
    WasteCategory.find(filter).sort(sort).skip(skip).limit(limit),
    WasteCategory.countDocuments(filter),
  ]);
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));
router.post("/categories", asyncHandler(async (req, res) => {
  const body = categorySchema.parse(req.body);
  if (await WasteCategory.findOne({ name: body.name }))
    throw new HttpError(409, "A category with this name already exists");
  return ok(res, await WasteCategory.create(body), 201);
}));
router.get("/categories/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Category");
  const c = await WasteCategory.findById(req.params.id);
  if (!c) throw new HttpError(404, "Category not found");
  return ok(res, c);
}));
router.patch("/categories/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Category");
  const body = categoryPatch.parse(req.body);
  const c = await WasteCategory.findByIdAndUpdate(req.params.id, body, { new: true, runValidators: true });
  if (!c) throw new HttpError(404, "Category not found");
  return ok(res, c);
}));
router.delete("/categories/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Category");
  const c: any = await WasteCategory.findById(req.params.id);
  if (!c) throw new HttpError(404, "Category not found");
  const used = await CollectionRequest.exists({ "items.category": c._id });
  if (used) {
    c.isActive = false;
    await c.save();
    throw new HttpError(409, "Category is used in collection records, so it was deactivated instead of deleted",
      { deactivated: true, data: c });
  }
  await c.deleteOne();
  return ok(res, { deleted: true, id: req.params.id });
}));

/* ---------------- Operators CRUD ---------------- */
const operatorSchema = z.object({
  name: z.string().trim().min(2),
  email: z.string().trim().toLowerCase().email(),
  phone: z.string().trim().min(5),
  image: z.string().optional(),
  password: z.string().min(6).optional(),
  tempPassword: z.string().min(6).optional(),
}).refine((b) => b.password || b.tempPassword, { message: "Temporary password is required" });

router.get("/operators", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { role: "operator" };
  const search = String(req.query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: rx }, { email: rx }];
  }
  const [operators, total, stats] = await Promise.all([
    User.find(filter).sort("name").skip(skip).limit(limit),
    User.countDocuments(filter),
    CollectionRequest.aggregate([
      { $match: { assignedOperator: { $ne: null } } },
      { $group: { _id: "$assignedOperator", assigned: { $sum: 1 },
                  completed: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] } } } },
    ]),
  ]);
  const statMap = new Map(stats.map((s) => [String(s._id), s]));
  const data = operators.map((o: any) => ({
    ...publicUser(o),
    assignedRequests: statMap.get(String(o._id))?.assigned || 0,
    completedRequests: statMap.get(String(o._id))?.completed || 0,
  }));
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));
router.post("/operators", asyncHandler(async (req, res) => {
  const body = operatorSchema.parse(req.body);
  if (await User.findOne({ email: body.email }))
    throw new HttpError(409, "An account with this email already exists");
  const user = await User.create({
    name: body.name, email: body.email, phone: body.phone, role: "operator", image: body.image || "",
    passwordHash: await bcrypt.hash((body.password || body.tempPassword)!, 10),
  });
  return ok(res, publicUser(user), 201);
}));
router.get("/operators/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Operator");
  const operator: any = await User.findOne({ _id: req.params.id, role: "operator" });
  if (!operator) throw new HttpError(404, "Operator not found");
  const [assignedRequests, recentRequests] = await Promise.all([
    CollectionRequest.countDocuments({ assignedOperator: operator._id }),
    populateRequest(CollectionRequest.find({ assignedOperator: operator._id })).sort("-createdAt").limit(10),
  ]);
  return ok(res, { ...publicUser(operator), assignedRequests, recentRequests });
}));
const operatorPatch = z.object({
  name: z.string().trim().min(2).optional(),
  phone: z.string().trim().min(5).optional(),
  image: z.string().optional(),
  isActive: z.boolean().optional(),
  password: z.string().min(6).optional(),
});
router.patch("/operators/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Operator");
  const { password, ...body } = operatorPatch.parse(req.body);
  const operator: any = await User.findOne({ _id: req.params.id, role: "operator" });
  if (!operator) throw new HttpError(404, "Operator not found");
  Object.assign(operator, body);
  if (password) operator.passwordHash = await bcrypt.hash(password, 10);
  await operator.save();
  return ok(res, publicUser(operator));
}));
router.patch("/operators/:id/status", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Operator");
  const { isActive } = z.object({ isActive: z.boolean() }).parse(req.body);
  const operator: any = await User.findOneAndUpdate(
    { _id: req.params.id, role: "operator" }, { isActive }, { new: true });
  if (!operator) throw new HttpError(404, "Operator not found");
  return ok(res, publicUser(operator));
}));
router.delete("/operators/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Operator");
  const operator: any = await User.findOne({ _id: req.params.id, role: "operator" });
  if (!operator) throw new HttpError(404, "Operator not found");
  const used = await CollectionRequest.exists({ assignedOperator: operator._id });
  if (used) {
    operator.isActive = false;
    await operator.save();
    throw new HttpError(409, "Operator has collection records, so the account was deactivated instead of deleted",
      { deactivated: true, data: publicUser(operator) });
  }
  await operator.deleteOne();
  return ok(res, { deleted: true, id: req.params.id });
}));

/* ---------------- Areas CRUD ---------------- */
const areaSchema = z.object({
  name: z.string().trim().min(2),
  city: z.string().trim().min(2).default("Dhaka"),
  description: z.string().optional().default(""),
  isActive: z.boolean().optional().default(true),
});
router.get("/areas", asyncHandler(async (req, res) => {
  const filter: any = {};
  const search = String(req.query.search || "").trim();
  if (search) filter.name = new RegExp(escapeRegex(search), "i");
  return ok(res, await ServiceArea.find(filter).sort("name"));
}));
router.post("/areas", asyncHandler(async (req, res) => {
  const body = areaSchema.parse(req.body);
  if (await ServiceArea.findOne({ name: body.name, city: body.city }))
    throw new HttpError(409, "This service area already exists");
  return ok(res, await ServiceArea.create(body), 201);
}));
router.patch("/areas/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Service area");
  const a = await ServiceArea.findByIdAndUpdate(req.params.id, areaSchema.partial().parse(req.body),
    { new: true, runValidators: true });
  if (!a) throw new HttpError(404, "Service area not found");
  return ok(res, a);
}));
router.delete("/areas/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Service area");
  const a: any = await ServiceArea.findById(req.params.id);
  if (!a) throw new HttpError(404, "Service area not found");
  if (await CollectionRequest.exists({ area: a._id })) {
    a.isActive = false; await a.save();
    throw new HttpError(409, "Area is used in collection records, so it was deactivated instead of deleted",
      { deactivated: true, data: a });
  }
  await a.deleteOne();
  return ok(res, { deleted: true, id: req.params.id });
}));

/* ---------------- Recycling centers CRUD ---------------- */
const centerSchema = z.object({
  name: z.string().trim().min(2),
  address: z.string().optional().default(""),
  isActive: z.boolean().optional().default(true),
});
router.get("/recycling-centers", asyncHandler(async (_req, res) => {
  return ok(res, await RecyclingCenter.find({}).sort("name"));
}));
router.post("/recycling-centers", asyncHandler(async (req, res) => {
  const body = centerSchema.parse(req.body);
  if (await RecyclingCenter.findOne({ name: body.name }))
    throw new HttpError(409, "A recycling center with this name already exists");
  return ok(res, await RecyclingCenter.create(body), 201);
}));
router.patch("/recycling-centers/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Recycling center");
  const c = await RecyclingCenter.findByIdAndUpdate(req.params.id, centerSchema.partial().parse(req.body),
    { new: true, runValidators: true });
  if (!c) throw new HttpError(404, "Recycling center not found");
  return ok(res, c);
}));
router.delete("/recycling-centers/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Recycling center");
  const c: any = await RecyclingCenter.findById(req.params.id);
  if (!c) throw new HttpError(404, "Recycling center not found");
  if (await CollectionRequest.exists({ "items.recyclingCenter": c._id })) {
    c.isActive = false; await c.save();
    throw new HttpError(409, "Recycling center is used in records, so it was deactivated instead of deleted",
      { deactivated: true, data: c });
  }
  await c.deleteOne();
  return ok(res, { deleted: true, id: req.params.id });
}));

/* ---------------- Requests management ---------------- */
router.get("/requests", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = {};
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.paymentStatus) filter.paymentStatus = String(req.query.paymentStatus);
  const search = String(req.query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    const customers = await User.find({ role: "customer", name: rx }).select("_id");
    filter.$or = [
      { requestNumber: rx },
      { customer: { $in: customers.map((c) => c._id) } },
    ];
  }
  const sort = parseSort(req, ["createdAt", "preferredDate", "estimatedFee", "finalFee"]);
  const [data, total] = await Promise.all([
    populateRequest(CollectionRequest.find(filter)).sort(sort).skip(skip).limit(limit),
    CollectionRequest.countDocuments(filter),
  ]);
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));

async function getRequest(id: string) {
  requireObjectId(id, "Request");
  const request: any = await CollectionRequest.findById(id);
  if (!request) throw new HttpError(404, "Request not found");
  return request;
}
async function getActiveOperator(operatorId: string) {
  requireObjectId(operatorId, "Operator");
  const operator: any = await User.findOne({ _id: operatorId, role: "operator" });
  if (!operator) throw new HttpError(404, "Operator not found");
  if (!operator.isActive || operator.isBlocked)
    throw new HttpError(400, "Selected operator is inactive");
  return operator;
}
const BEFORE_COLLECTION = ["REQUESTED", "APPROVED", "SCHEDULED"];

router.post("/requests/:id/approve", asyncHandler(async (req, res) => {
  const { operatorId } = z.object({ operatorId: z.string().min(1) }).parse(req.body);
  const request = await getRequest(req.params.id);
  if (request.status !== "REQUESTED")
    throw new HttpError(400, `Only REQUESTED requests can be approved (current: ${request.status})`);
  const operator = await getActiveOperator(operatorId);
  request.assignedOperator = operator._id;
  transition(request, "APPROVED", `Approved and assigned to ${operator.name}`);
  await request.save();
  await notify(request.customer, "Request approved",
    `Your request ${request.requestNumber} was approved`, "request", request._id);
  await notify(operator._id, "New pickup assigned",
    `You were assigned request ${request.requestNumber}`, "request", request._id);
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

router.post("/requests/:id/reject", asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3, "Rejection reason is required") }).parse(req.body);
  const request = await getRequest(req.params.id);
  if (!BEFORE_COLLECTION.includes(request.status))
    throw new HttpError(400, `A request in ${request.status} status cannot be rejected`);
  request.rejectionReason = reason;
  transition(request, "REJECTED", reason);
  await request.save();
  await notify(request.customer, "Request rejected",
    `Your request ${request.requestNumber} was rejected: ${reason}`, "request", request._id);
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

router.post("/requests/:id/reassign", asyncHandler(async (req, res) => {
  const { operatorId } = z.object({ operatorId: z.string().min(1) }).parse(req.body);
  const request = await getRequest(req.params.id);
  if (!BEFORE_COLLECTION.includes(request.status))
    throw new HttpError(400, `Operator can only be reassigned before collection (current: ${request.status})`);
  const operator = await getActiveOperator(operatorId);
  const previous = request.assignedOperator;
  request.assignedOperator = operator._id;
  request.statusHistory.push({
    status: request.status, at: new Date(), note: `Reassigned to ${operator.name}`,
  });
  await request.save();
  await notify(operator._id, "Pickup assigned",
    `You were assigned request ${request.requestNumber}`, "request", request._id);
  if (previous && String(previous) !== String(operator._id))
    await notify(previous, "Pickup reassigned",
      `Request ${request.requestNumber} was reassigned to another operator`, "request", request._id);
  return ok(res, await populateRequest(CollectionRequest.findById(request._id)));
}));

router.get("/customers", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { role: "customer" };
  const search = String(req.query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  const [customers, total, stats] = await Promise.all([
    User.find(filter).sort("-createdAt").skip(skip).limit(limit),
    User.countDocuments(filter),
    CollectionRequest.aggregate([
      { $group: { _id: "$customer", totalRequests: { $sum: 1 },
                  completed: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] } } } },
    ]),
  ]);
  const statMap = new Map(stats.map((s) => [String(s._id), s]));
  const data = customers.map((c: any) => ({
    ...publicUser(c),
    totalRequests: statMap.get(String(c._id))?.totalRequests || 0,
    completedRequests: statMap.get(String(c._id))?.completed || 0,
  }));
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));

// Referenced to keep mongoose import meaningful for aggregation typing in editors.
void mongoose;

export default router;
