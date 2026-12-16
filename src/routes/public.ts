import { Router } from "express";
import { WasteCategory, ServiceArea } from "../models";
import { asyncHandler, ok, HttpError, escapeRegex, parsePagination, paginationMeta, parseSort, requireObjectId } from "../utils";

const router = Router();

router.get("/categories", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePagination(req);
  const filter: any = { isActive: true };
  const search = String(req.query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: rx }, { description: rx }, { examples: rx }];
  }
  const sort = parseSort(req, ["name", "pricePerKg", "createdAt"], "name");
  const [data, total] = await Promise.all([
    WasteCategory.find(filter).sort(sort).skip(skip).limit(limit),
    WasteCategory.countDocuments(filter),
  ]);
  return ok(res, data, 200, paginationMeta(total, page, limit));
}));

router.get("/categories/:id", asyncHandler(async (req, res) => {
  requireObjectId(req.params.id, "Category");
  const category = await WasteCategory.findOne({ _id: req.params.id, isActive: true });
  if (!category) throw new HttpError(404, "Category not found");
  return ok(res, category);
}));

router.get("/areas", asyncHandler(async (req, res) => {
  const filter: any = { isActive: true };
  const search = String(req.query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ name: rx }, { city: rx }];
  }
  const areas = await ServiceArea.find(filter).sort("name");
  return ok(res, areas);
}));

export default router;
