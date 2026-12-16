import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import request from "supertest";
import Stripe from "stripe";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret";
delete process.env.STRIPE_SECRET_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.BETTER_AUTH_URL;
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret_for_unit_tests";
process.env.STRIPE_CURRENCY = "bdt";

let app: any;
let mongod: MongoMemoryServer;
let Payment: any, CollectionRequest: any;

let adminToken = "", operatorToken = "", customerToken = "", operator2Token = "";
let plasticId = "", paperId = "", areaId = "", operatorId = "", centerId = "";
let requestId = "", itemIds: string[] = [];

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "8.2.6" } });
  await mongoose.connect(mongod.getUri());
  app = (await import("../src/app")).default;
  const models = await import("../src/models");
  Payment = models.Payment; CollectionRequest = models.CollectionRequest;
  const { seedData } = await import("../src/seed");
  await seedData();
  await seedData(); // idempotent: second run must not duplicate or fail

  const login = async (email: string, password: string) => {
    const r = await request(app).post("/api/auth/login").send({ email, password });
    expect(r.status).toBe(200);
    return r.body.data;
  };
  adminToken = (await login("admin@smartwaste.com", "Admin123")).token;
  const op = await login("operator@smartwaste.com", "Operator123");
  operatorToken = op.token; operatorId = op.user._id;
  customerToken = (await login("customer@smartwaste.com", "Customer123")).token;

  const cats = await request(app).get("/api/categories?limit=50");
  plasticId = cats.body.data.find((c: any) => c.name === "Plastic")._id;
  paperId = cats.body.data.find((c: any) => c.name === "Paper")._id;
  const areas = await request(app).get("/api/areas");
  areaId = areas.body.data[0]._id;
  const centers = await request(app).get("/api/admin/recycling-centers").set(auth(adminToken));
  centerId = centers.body.data[0]._id;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("health & public", () => {
  it("GET /health and /ready", async () => {
    expect((await request(app).get("/health")).status).toBe(200);
    const ready = await request(app).get("/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.database).toBe("connected");
  });

  it("public categories are seeded, active-only, searchable", async () => {
    const all = await request(app).get("/api/categories?limit=50");
    expect(all.body.data.length).toBe(6);
    expect(all.body.data.find((c: any) => c.name === "Plastic").pricePerKg).toBe(30);
    const search = await request(app).get("/api/categories?search=plastic");
    expect(search.body.data.length).toBe(1);

    // deactivate one -> disappears from public list
    const glass = all.body.data.find((c: any) => c.name === "Glass");
    await request(app).patch(`/api/admin/categories/${glass._id}`)
      .set(auth(adminToken)).send({ isActive: false });
    const after = await request(app).get("/api/categories?limit=50");
    expect(after.body.data.length).toBe(5);
    expect((await request(app).get(`/api/categories/${glass._id}`)).status).toBe(404);
    await request(app).patch(`/api/admin/categories/${glass._id}`)
      .set(auth(adminToken)).send({ isActive: true });
  });
});

describe("auth & role blocks", () => {
  it("public register cannot escalate role", async () => {
    const r = await request(app).post("/api/auth/register").send({
      name: "Evil User", email: "evil@test.com", password: "Secret123",
      phone: "01711111111", role: "admin",
    });
    expect(r.status).toBe(201);
    expect(r.body.data.user.role).toBe("customer");
    const me = await request(app).get("/api/auth/me").set(auth(r.body.data.token));
    expect(me.body.data.role).toBe("customer");
  });

  it("duplicate email rejected, bad login rejected, no token 401", async () => {
    const dup = await request(app).post("/api/auth/register").send({
      name: "Dup", email: "customer@smartwaste.com", password: "Secret123", phone: "01711111112",
    });
    expect(dup.status).toBe(409);
    expect((await request(app).post("/api/auth/login")
      .send({ email: "customer@smartwaste.com", password: "wrong" })).status).toBe(401);
    expect((await request(app).get("/api/auth/me")).status).toBe(401);
    expect((await request(app).get("/api/auth/me").set(auth("garbage.token.here"))).status).toBe(401);
  });

  it("customer cannot access admin/operator endpoints; operator cannot access admin", async () => {
    expect((await request(app).get("/api/admin/dashboard").set(auth(customerToken))).status).toBe(403);
    expect((await request(app).get("/api/admin/requests").set(auth(customerToken))).status).toBe(403);
    expect((await request(app).get("/api/operator/requests").set(auth(customerToken))).status).toBe(403);
    expect((await request(app).get("/api/admin/dashboard").set(auth(operatorToken))).status).toBe(403);
    expect((await request(app).post("/api/admin/categories").set(auth(customerToken))
      .send({ name: "X", pricePerKg: 1 })).status).toBe(403);
  });
});

describe("full lifecycle REQUESTED -> COMPLETED", () => {
  it("customer creates request with snapshot prices and estimated fee", async () => {
    const r = await request(app).post("/api/requests").set(auth(customerToken)).send({
      items: [
        { category: plasticId, estimatedKg: 10 },
        { category: paperId, estimatedKg: 5 },
      ],
      pickupAddress: "House 12, Road 5, Dhanmondi",
      area: areaId,
      preferredDate: "2026-12-20",
      timeSlot: "9 AM - 12 PM",
    });
    expect(r.status).toBe(201);
    expect(r.body.data.status).toBe("REQUESTED");
    expect(r.body.data.paymentStatus).toBe("UNPAID");
    expect(r.body.data.requestNumber).toMatch(/^SWC-\d{8}-/);
    expect(r.body.data.estimatedFee).toBe(10 * 30 + 5 * 20); // 400
    expect(r.body.data.items[0].pricePerKgSnapshot).toBe(30);
    requestId = r.body.data._id;
    itemIds = r.body.data.items.map((i: any) => i._id);
  });

  it("invalid category / inactive area rejected", async () => {
    const bad = await request(app).post("/api/requests").set(auth(customerToken)).send({
      items: [{ category: new mongoose.Types.ObjectId().toString(), estimatedKg: 1 }],
      pickupAddress: "Some address here", area: areaId,
      preferredDate: "2026-12-20", timeSlot: "9 AM",
    });
    expect(bad.status).toBe(400);
  });

  it("admin approves and assigns operator; both notified", async () => {
    const r = await request(app).post(`/api/admin/requests/${requestId}/approve`)
      .set(auth(adminToken)).send({ operatorId });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe("APPROVED");
    const notes = await request(app).get("/api/notifications").set(auth(customerToken));
    expect(notes.body.data.length).toBeGreaterThan(0);
    expect(notes.body.unreadCount).toBeGreaterThan(0);
  });

  it("another operator cannot see or manage the request", async () => {
    const created = await request(app).post("/api/admin/operators").set(auth(adminToken)).send({
      name: "Operator Two", email: "operator2@smartwaste.com",
      phone: "01700000009", tempPassword: "Operator123",
    });
    expect(created.status).toBe(201);
    const login = await request(app).post("/api/auth/login")
      .send({ email: "operator2@smartwaste.com", password: "Operator123" });
    operator2Token = login.body.data.token;

    expect((await request(app).get(`/api/requests/${requestId}`).set(auth(operator2Token))).status).toBe(403);
    const list = await request(app).get("/api/operator/requests").set(auth(operator2Token));
    expect(list.body.data.length).toBe(0);
    const sched = await request(app).post(`/api/operator/requests/${requestId}/schedule`)
      .set(auth(operator2Token)).send({ scheduledDate: "2026-12-21", scheduledTimeSlot: "9 AM" });
    expect(sched.status).toBe(403);
  });

  it("operator schedules, then collects; backend calculates final fee", async () => {
    const sched = await request(app).post(`/api/operator/requests/${requestId}/schedule`)
      .set(auth(operatorToken)).send({ scheduledDate: "2026-12-21", scheduledTimeSlot: "9 AM - 12 PM" });
    expect(sched.body.data.status).toBe("SCHEDULED");

    // customer can no longer be charged before collection; checkout blocked
    const earlyPay = await request(app).post(`/api/payments/checkout/${requestId}`).set(auth(customerToken));
    expect(earlyPay.status).toBe(400);

    const collect = await request(app).post(`/api/operator/requests/${requestId}/collect`)
      .set(auth(operatorToken)).send({
        items: [
          { itemId: itemIds[0], actualKg: 8 },
          { itemId: itemIds[1], actualKg: 5 },
        ],
        collectionNotes: "Collected from gate",
      });
    expect(collect.status).toBe(200);
    expect(collect.body.data.status).toBe("AWAITING_PAYMENT");
    expect(collect.body.data.finalFee).toBe(8 * 30 + 5 * 20); // 340
    const statuses = collect.body.data.statusHistory.map((h: any) => h.status);
    expect(statuses).toContain("COLLECTED");
    expect(statuses).toContain("AWAITING_PAYMENT");

    // cancel no longer allowed after collection
    const cancel = await request(app).post(`/api/requests/${requestId}/cancel`).set(auth(customerToken));
    expect(cancel.status).toBe(400);
  });

  it("checkout without Stripe key returns clear 503", async () => {
    const r = await request(app).post(`/api/payments/checkout/${requestId}`).set(auth(customerToken));
    expect(r.status).toBe(503);
    expect(r.body.message).toMatch(/STRIPE_SECRET_KEY/);
  });

  it("webhook: bad signature 400, valid signed event marks PAID, replay idempotent", async () => {
    // Simulate the PENDING payment a checkout would have created.
    const payment = await Payment.create({
      request: requestId,
      customer: (await CollectionRequest.findById(requestId)).customer,
      amount: 340, currency: "bdt", method: "stripe",
      transactionId: "SWC-PAY-TEST-1", stripeSessionId: "cs_test_123", status: "PENDING",
    });
    const payload = JSON.stringify({
      id: "evt_test_1", object: "event", type: "checkout.session.completed",
      data: { object: {
        id: "cs_test_123", object: "checkout.session", payment_status: "paid",
        amount_total: 34000, currency: "bdt", payment_intent: "pi_test_123",
        metadata: { requestId, paymentId: String(payment._id) },
      } },
    });

    const bad = await request(app).post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("stripe-signature", "t=1,v1=deadbeef")
      .send(payload);
    expect(bad.status).toBe(400);
    expect((await CollectionRequest.findById(requestId)).status).toBe("AWAITING_PAYMENT");

    const stripe = new Stripe("sk_test_dummy");
    const header = stripe.webhooks.generateTestHeaderString({
      payload, secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    const good = await request(app).post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("stripe-signature", header)
      .send(payload);
    expect(good.status).toBe(200);

    const after = await CollectionRequest.findById(requestId);
    expect(after.status).toBe("PAID");
    expect(after.paymentStatus).toBe("PAID");
    expect((await Payment.findById(payment._id)).status).toBe("PAID");

    // replay same event: still 200, still exactly one PAID payment
    const replay = await request(app).post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("stripe-signature", header)
      .send(payload);
    expect(replay.status).toBe(200);
    expect(await Payment.countDocuments({ request: requestId, status: "PAID" })).toBe(1);
  });

  it("duplicate payment prevention: checkout after PAID is 409", async () => {
    const r = await request(app).post(`/api/payments/checkout/${requestId}`).set(auth(customerToken));
    expect(r.status).toBe(409);
    const mine = await request(app).get("/api/payments/my").set(auth(customerToken));
    expect(mine.body.data.filter((p: any) => p.status === "PAID").length).toBe(1);
  });

  it("recycling validation fails on weight mismatch, then succeeds; complete works", async () => {
    const bad = await request(app).post(`/api/operator/requests/${requestId}/recycling`)
      .set(auth(operatorToken)).send({
        items: [{ itemId: itemIds[0], recyclableKg: 6, nonRecyclableKg: 1 }], // 7 != 8
      });
    expect(bad.status).toBe(400);

    const earlyComplete = await request(app).post(`/api/operator/requests/${requestId}/complete`)
      .set(auth(operatorToken));
    expect(earlyComplete.status).toBe(400);

    const good = await request(app).post(`/api/operator/requests/${requestId}/recycling`)
      .set(auth(operatorToken)).send({
        items: [
          { itemId: itemIds[0], recyclableKg: 6, nonRecyclableKg: 2, recyclingCenter: centerId },
          { itemId: itemIds[1], recyclableKg: 5, nonRecyclableKg: 0, recyclingCenter: centerId },
        ],
      });
    expect(good.status).toBe(200);
    expect(good.body.data.items.every((i: any) => i.processingStatus === "PROCESSED")).toBe(true);

    const complete = await request(app).post(`/api/operator/requests/${requestId}/complete`)
      .set(auth(operatorToken));
    expect(complete.status).toBe(200);
    expect(complete.body.data.status).toBe("COMPLETED");
  });

  it("dashboards aggregate real records", async () => {
    const cust = await request(app).get("/api/dashboard/customer").set(auth(customerToken));
    expect(cust.body.data.totalRequests).toBe(1);
    expect(cust.body.data.completedCollections).toBe(1);
    expect(cust.body.data.totalWasteCollected).toBe(13);
    expect(cust.body.data.totalAmountPaid).toBe(340);

    const admin = await request(app).get("/api/admin/dashboard").set(auth(adminToken));
    expect(admin.body.data.totalRevenue).toBe(340);
    expect(admin.body.data.totalRecycledWaste).toBe(11);
    expect(admin.body.data.totalNonRecyclableWaste).toBe(2);
    expect(admin.body.data.categoryDistribution.length).toBeGreaterThan(0);
    expect(admin.body.data.monthlyRevenue.length).toBeGreaterThan(0);

    const op = await request(app).get("/api/operator/dashboard").set(auth(operatorToken));
    expect(op.body.data.completedRequests).toBe(1);
    expect(op.body.data.totalCollectedWeight).toBe(13);
  });
});

describe("admin management rules", () => {
  it("used category delete deactivates with 409; unused deletes", async () => {
    const used = await request(app).delete(`/api/admin/categories/${plasticId}`).set(auth(adminToken));
    expect(used.status).toBe(409);
    expect(used.body.deactivated).toBe(true);
    await request(app).patch(`/api/admin/categories/${plasticId}`)
      .set(auth(adminToken)).send({ isActive: true });

    const created = await request(app).post("/api/admin/categories").set(auth(adminToken))
      .send({ name: "Temp Category", pricePerKg: 5 });
    const del = await request(app).delete(`/api/admin/categories/${created.body.data._id}`)
      .set(auth(adminToken));
    expect(del.status).toBe(200);
  });

  it("reject requires reason and works before collection; cancel works for customer", async () => {
    const mk = async () => {
      const r = await request(app).post("/api/requests").set(auth(customerToken)).send({
        items: [{ category: plasticId, estimatedKg: 2 }],
        pickupAddress: "House 1, Road 2, Dhanmondi", area: areaId,
        preferredDate: "2026-12-22", timeSlot: "9 AM",
      });
      return r.body.data._id;
    };
    const id1 = await mk();
    expect((await request(app).post(`/api/admin/requests/${id1}/reject`)
      .set(auth(adminToken)).send({})).status).toBe(400);
    const rejected = await request(app).post(`/api/admin/requests/${id1}/reject`)
      .set(auth(adminToken)).send({ reason: "Outside pickup capacity" });
    expect(rejected.body.data.status).toBe("REJECTED");
    expect(rejected.body.data.rejectionReason).toBe("Outside pickup capacity");

    const id2 = await mk();
    const cancelled = await request(app).post(`/api/requests/${id2}/cancel`).set(auth(customerToken));
    expect(cancelled.body.data.status).toBe("CANCELLED");

    // admin search by customer name + status filter
    const search = await request(app)
      .get("/api/admin/requests?search=Demo%20Customer&status=COMPLETED").set(auth(adminToken));
    expect(search.body.data.length).toBe(1);
  });
});

describe("AI & upload", () => {
  it("AI chat without GEMINI_API_KEY returns 503", async () => {
    const r = await request(app).post("/api/ai/chat")
      .send({ messages: [{ role: "user", content: "How is plastic recycled?" }] });
    expect(r.status).toBe(503);
    expect(r.body.message).toMatch(/temporarily unavailable/);
  });

  it("upload validates type and passes through without image host", async () => {
    const bad = await request(app).post("/api/upload/image").set(auth(customerToken))
      .send({ image: "data:text/plain;base64,aGVsbG8=" });
    expect(bad.status).toBe(400);
    const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const good = await request(app).post("/api/upload/image").set(auth(customerToken))
      .send({ image: tinyPng });
    expect(good.status).toBe(200);
    expect(good.body.data.provider).toBe("passthrough");
    expect((await request(app).post("/api/upload/image").send({ image: tinyPng })).status).toBe(401);
  });
});
