import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { User, IUser, Role } from "./models";
import { HttpError } from "./utils";

/**
 * Auth contract (same pattern as SalonBook):
 *  - Frontend Better Auth issues a JWT; Express verifies it against the
 *    JWKS at `${BETTER_AUTH_URL}/api/auth/jwks` with jose. Role / isActive /
 *    isBlocked always come from Mongo `users`, never from token claims.
 *    First authed call syncs/upserts a Customer (never role escalation);
 *    an existing user with the same email keeps its stored role.
 *  - Local demo login (POST /api/auth/login) issues an HS256 JWT signed
 *    with JWT_SECRET carrying the same claims, so demo/testing works
 *    without Better Auth. Middleware accepts either token type.
 * jose is ESM-only, hence dynamic imports from this CommonJS codebase.
 */

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { user?: IUser; }
  }
}

const jwtSecret = () => process.env.JWT_SECRET || "dev-secret-change-me";
const betterAuthUrl = () => (process.env.BETTER_AUTH_URL || "").replace(/\/$/, "");

let jwksCache: { url: string; jwks: Promise<any> } | null = null;
function getJwks(url: string): Promise<any> {
  if (!jwksCache || jwksCache.url !== url) {
    jwksCache = {
      url,
      jwks: import("jose").then(({ createRemoteJWKSet }) =>
        createRemoteJWKSet(new URL(`${url}/api/auth/jwks`))
      ),
    };
  }
  return jwksCache.jwks;
}

export async function signLocalToken(user: IUser): Promise<string> {
  const { SignJWT } = await import("jose");
  return new SignJWT({ email: user.email, role: user.role, name: user.name })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(user._id))
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(new TextEncoder().encode(jwtSecret()));
}

async function resolveBetterAuthUser(payload: any): Promise<IUser | null> {
  const sub = payload.sub ? String(payload.sub) : "";
  const email = payload.email ? String(payload.email).toLowerCase() : "";
  if (!sub && !email) return null;

  let user: IUser | null = null;
  if (sub) user = await User.findOne({ authSubject: sub });
  if (!user && sub && mongoose.Types.ObjectId.isValid(sub)) user = await User.findById(sub);
  if (!user && email) user = await User.findOne({ email });

  if (!user) {
    // First authed call: sync as Customer only. Role claims are ignored.
    if (!email) return null;
    user = await User.create({
      name: payload.name || email.split("@")[0],
      email,
      phone: payload.phone || "",
      image: payload.picture || payload.image || "",
      role: "customer",
      authSubject: sub || undefined,
      provider: "better-auth",
    });
    return user;
  }
  if (sub && !user.authSubject) {
    user.authSubject = sub;
    await user.save().catch(() => {});
  }
  return user;
}

export async function authenticateToken(token: string): Promise<IUser | null> {
  const { decodeProtectedHeader, jwtVerify } = await import("jose");
  let alg = "";
  try { alg = decodeProtectedHeader(token).alg || ""; } catch { return null; }

  if (alg === "HS256") {
    try {
      const { payload } = await jwtVerify(token, new TextEncoder().encode(jwtSecret()), {
        algorithms: ["HS256"],
      });
      if (!payload.sub || !mongoose.Types.ObjectId.isValid(String(payload.sub))) return null;
      return await User.findById(payload.sub);
    } catch { return null; }
  }

  const url = betterAuthUrl();
  if (!url) return null;
  try {
    const { payload } = await jwtVerify(token, await getJwks(url), {
      issuer: url,
      audience: url,
    });
    return await resolveBetterAuthUser(payload);
  } catch { return null; }
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) throw new HttpError(401, "Authentication required");
    const user = await authenticateToken(token);
    if (!user) throw new HttpError(401, "Invalid or expired token");
    if (!user.isActive || user.isBlocked)
      throw new HttpError(403, "Your account is inactive or blocked");
    req.user = user;
    next();
  } catch (err) { next(err); }
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, "Authentication required"));
    if (!roles.includes(req.user.role))
      return next(new HttpError(403, "You do not have permission to access this resource"));
    next();
  };
}
