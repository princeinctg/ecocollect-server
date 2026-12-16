import { Router, Request, Response, NextFunction } from "express";
import Stripe from "stripe";
import { CollectionRequest, Payment } from "../models";
import { requireAuth, requireRole } from "../auth";
import { asyncHandler, ok, HttpError, requireObjectId, round2, notify, transition } from "../utils";

/**
 * Stripe payment. The signature-verified webhook is the ONLY path that can
 * mark a payment/request PAID (same rule as SalonBook). Frontend success
 * redirects are never trusted.
 */

const currency = () => (process.env.STRIPE_CURRENCY || "bdt").toLowerCase();
const clientUrl = () => (process.env.CLIENT_URL || "http://localhost:3000").split(",")[0].replace(/\/$/, "");

function stripeClient(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  return key ? new Stripe(key) : null;
}

export const paymentsRouter = Router();

paymentsRouter.post(
  "/payments/checkout/:requestId",
  requireAuth, requireRole("customer"),
  asyncHandler(async (req, res) => {
    requireObjectId(req.params.requestId, "Request");
    const request: any = await CollectionRequest.findOne({
      _id: req.params.requestId, customer: req.user!._id,
    });
    if (!request) throw new HttpError(404, "Request not found");

    const existingPaid = await Payment.findOne({ request: request._id, status: "PAID" });
    if (existingPaid || request.paymentStatus === "PAID")
      throw new HttpError(409, "This request has already been paid");
    if (request.status !== "AWAITING_PAYMENT")
      throw new HttpError(400, `Payment is only available when the request is AWAITING_PAYMENT (current: ${request.status})`);
    if (!request.finalFee || request.finalFee <= 0)
      throw new HttpError(400, "Final fee has not been calculated yet");

    const stripe = stripeClient();
    if (!stripe)
      throw new HttpError(503, "Payment gateway is not configured. Set STRIPE_SECRET_KEY on the server.");

    const amount = round2(request.finalFee);
    const payment: any = await Payment.create({
      request: request._id,
      customer: req.user!._id,
      amount,
      currency: currency(),
      method: "stripe",
      transactionId: `SWC-PAY-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
      status: "PENDING",
    });

    try {
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer_email: req.user!.email,
        line_items: [{
          quantity: 1,
          price_data: {
            currency: currency(),
            unit_amount: Math.round(amount * 100),
            product_data: {
              name: `Waste collection ${request.requestNumber}`,
              description: "Smart Waste Collection & Recycling Platform collection fee",
            },
          },
        }],
        metadata: {
          requestId: String(request._id),
          paymentId: String(payment._id),
          customerId: String(req.user!._id),
          requestNumber: request.requestNumber,
        },
        success_url: `${clientUrl()}/dashboard/payments?payment=success&request=${request._id}`,
        cancel_url: `${clientUrl()}/dashboard/requests/${request._id}?payment=cancelled`,
      });
      payment.stripeSessionId = session.id;
      await payment.save();
      request.paymentStatus = "PENDING";
      await request.save();
      return ok(res, { url: session.url, sessionId: session.id, payment });
    } catch (err: any) {
      payment.status = "FAILED";
      await payment.save().catch(() => {});
      throw new HttpError(502, `Could not create payment session: ${err?.message || "Stripe error"}`);
    }
  })
);

/** Raw-body webhook handler; mounted before express.json() in app.ts. */
export async function stripeWebhook(req: Request, res: Response, next: NextFunction) {
  try {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new HttpError(503, "Stripe webhook secret is not configured");
    const signature = req.headers["stripe-signature"];
    if (!signature) throw new HttpError(400, "Missing Stripe signature");

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "sk_test_webhook_verify_only");
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body as Buffer, signature as string, secret);
    } catch {
      throw new HttpError(400, "Invalid Stripe webhook signature");
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.payment_status === "paid") await markPaid(session);
    } else if (
      event.type === "checkout.session.expired" ||
      event.type === "checkout.session.async_payment_failed"
    ) {
      const session = event.data.object as Stripe.Checkout.Session;
      await markFailed(session);
    }
    return res.json({ received: true });
  } catch (err) { next(err); }
}

async function findPayment(session: Stripe.Checkout.Session) {
  const paymentId = session.metadata?.paymentId;
  let payment: any = null;
  if (paymentId) payment = await Payment.findById(paymentId).catch(() => null);
  if (!payment && session.id) payment = await Payment.findOne({ stripeSessionId: session.id });
  return payment;
}

async function markPaid(session: Stripe.Checkout.Session) {
  const payment = await findPayment(session);
  if (!payment) return; // unknown session: acknowledge, nothing to mark
  if (payment.status === "PAID") return; // idempotent replay

  const request: any = await CollectionRequest.findById(payment.request);
  if (!request) return;

  // Verify amount / currency / metadata against our own records.
  const expectedMinor = Math.round(payment.amount * 100);
  const metaRequest = session.metadata?.requestId;
  if (
    session.amount_total !== expectedMinor ||
    (session.currency || "").toLowerCase() !== payment.currency.toLowerCase() ||
    (metaRequest && metaRequest !== String(request._id))
  ) {
    payment.status = "FAILED";
    await payment.save();
    return;
  }

  // Never create a second successful payment for the same request.
  const otherPaid = await Payment.findOne({
    request: request._id, status: "PAID", _id: { $ne: payment._id },
  });
  if (otherPaid) {
    payment.status = "FAILED";
    await payment.save();
    return;
  }

  payment.status = "PAID";
  payment.paidAt = new Date();
  payment.stripeSessionId = session.id;
  if (typeof session.payment_intent === "string")
    payment.stripePaymentIntentId = session.payment_intent;
  await payment.save();

  request.paymentStatus = "PAID";
  transition(request, "PAID", "Payment verified via Stripe webhook");
  await request.save();

  await notify(request.customer, "Payment completed",
    `Payment for request ${request.requestNumber} was successful`, "payment", request._id);
  if (request.assignedOperator)
    await notify(request.assignedOperator, "Payment received",
      `Request ${request.requestNumber} is paid and ready for recycling`, "payment", request._id);
}

async function markFailed(session: Stripe.Checkout.Session) {
  const payment = await findPayment(session);
  if (!payment || payment.status === "PAID") return;
  payment.status = "FAILED";
  await payment.save();
  const request: any = await CollectionRequest.findById(payment.request);
  if (request && request.paymentStatus !== "PAID") {
    request.paymentStatus = "FAILED"; // customer may retry checkout
    await request.save();
  }
}
