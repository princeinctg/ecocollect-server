import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { User } from "../models";
import { requireAuth, signLocalToken } from "../auth";
import { asyncHandler, ok, HttpError, publicUser } from "../utils";

const router = Router();

const registerSchema = z.object({
  name: z.string().trim().min(2, "Name is required"),
  email: z.string().trim().toLowerCase().email("Valid email is required"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  phone: z.string().trim().min(5, "Phone number is required"),
  // role intentionally not accepted: public registration is Customer only.
});

router.post("/register", asyncHandler(async (req, res) => {
  const body = registerSchema.parse(req.body);
  const existing = await User.findOne({ email: body.email });
  if (existing) throw new HttpError(409, "An account with this email already exists");
  const user = await User.create({
    name: body.name, email: body.email, phone: body.phone,
    passwordHash: await bcrypt.hash(body.password, 10),
    role: "customer",
  });
  const token = await signLocalToken(user);
  return ok(res, { user: publicUser(user), token }, 201);
}));

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

router.post("/login", asyncHandler(async (req, res) => {
  const body = loginSchema.parse(req.body);
  const user = await User.findOne({ email: body.email }).select("+passwordHash");
  if (!user || !user.passwordHash || !(await bcrypt.compare(body.password, user.passwordHash)))
    throw new HttpError(401, "Invalid email or password");
  if (!user.isActive || user.isBlocked)
    throw new HttpError(403, "Your account is inactive or blocked");
  const token = await signLocalToken(user);
  return ok(res, { user: publicUser(user), token });
}));

router.get("/me", requireAuth, asyncHandler(async (req, res) => {
  return ok(res, publicUser(req.user));
}));

const profileSchema = z.object({
  name: z.string().trim().min(2).optional(),
  phone: z.string().trim().min(5).optional(),
  image: z.string().optional(),
  // email and role can never be changed here.
});

router.patch("/me", requireAuth, asyncHandler(async (req, res) => {
  const body = profileSchema.parse(req.body);
  Object.assign(req.user!, body);
  await req.user!.save();
  return ok(res, publicUser(req.user));
}));
// Alias used by some frontends
router.patch("/profile", requireAuth, asyncHandler(async (req, res) => {
  const body = profileSchema.parse(req.body);
  Object.assign(req.user!, body);
  await req.user!.save();
  return ok(res, publicUser(req.user));
}));

export default router;
