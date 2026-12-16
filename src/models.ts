import mongoose, { Schema, Document, Types } from "mongoose";

export type Role = "admin" | "operator" | "customer";
export type RequestStatus =
  | "REQUESTED" | "APPROVED" | "SCHEDULED" | "COLLECTED" | "AWAITING_PAYMENT"
  | "PAID" | "COMPLETED" | "REJECTED" | "CANCELLED";
export type PaymentStatus = "UNPAID" | "PENDING" | "PAID" | "FAILED";

export interface IUser extends Document {
  name: string; email: string; passwordHash?: string; phone: string;
  role: Role; isActive: boolean; isBlocked: boolean; image: string;
  authSubject?: string; provider: string;
  createdAt: Date; updatedAt: Date;
}
const userSchema = new Schema<IUser>(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    passwordHash: { type: String, select: false },
    phone: { type: String, default: "", trim: true },
    role: { type: String, enum: ["admin", "operator", "customer"], default: "customer", index: true },
    isActive: { type: Boolean, default: true },
    isBlocked: { type: Boolean, default: false },
    image: { type: String, default: "" },
    authSubject: { type: String, unique: true, sparse: true },
    provider: { type: String, default: "credential" },
  },
  { timestamps: true }
);
userSchema.set("toJSON", {
  transform: (_doc, ret: any) => { delete ret.passwordHash; return ret; },
});
export const User = mongoose.models.User || mongoose.model<IUser>("User", userSchema);

const categorySchema = new Schema(
  {
    name: { type: String, required: true, trim: true, unique: true },
    description: { type: String, default: "" },
    image: { type: String, default: "" },
    pricePerKg: { type: Number, required: true, min: 0 },
    examples: { type: [String], default: [] },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);
export const WasteCategory =
  mongoose.models.WasteCategory || mongoose.model("WasteCategory", categorySchema);

const areaSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true, default: "Dhaka" },
    description: { type: String, default: "" },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);
areaSchema.index({ name: 1, city: 1 }, { unique: true });
export const ServiceArea =
  mongoose.models.ServiceArea || mongoose.model("ServiceArea", areaSchema);

const centerSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, unique: true },
    address: { type: String, default: "" },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);
export const RecyclingCenter =
  mongoose.models.RecyclingCenter || mongoose.model("RecyclingCenter", centerSchema);

const itemSchema = new Schema(
  {
    category: { type: Schema.Types.ObjectId, ref: "WasteCategory", required: true },
    nameSnapshot: { type: String, required: true },
    pricePerKgSnapshot: { type: Number, required: true, min: 0 },
    estimatedKg: { type: Number, required: true, min: 0 },
    actualKg: { type: Number, default: null },
    description: { type: String, default: "" },
    image: { type: String, default: "" },
    recyclableKg: { type: Number, default: null },
    nonRecyclableKg: { type: Number, default: null },
    processingStatus: { type: String, enum: ["PENDING", "PROCESSED"], default: "PENDING" },
    recyclingCenter: { type: Schema.Types.ObjectId, ref: "RecyclingCenter", default: null },
    processingNotes: { type: String, default: "" },
  },
  { _id: true }
);

const historySchema = new Schema(
  {
    status: { type: String, required: true },
    at: { type: Date, default: Date.now },
    note: { type: String, default: "" },
  },
  { _id: false }
);

const requestSchema = new Schema(
  {
    requestNumber: { type: String, required: true, unique: true, index: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    items: { type: [itemSchema], required: true },
    pickupAddress: { type: String, required: true },
    area: { type: Schema.Types.ObjectId, ref: "ServiceArea", required: true },
    areaNameSnapshot: { type: String, default: "" },
    preferredDate: { type: Date, required: true },
    timeSlot: { type: String, required: true },
    instructions: { type: String, default: "" },
    status: {
      type: String,
      enum: ["REQUESTED", "APPROVED", "SCHEDULED", "COLLECTED", "AWAITING_PAYMENT",
        "PAID", "COMPLETED", "REJECTED", "CANCELLED"],
      default: "REQUESTED", index: true,
    },
    paymentStatus: {
      type: String, enum: ["UNPAID", "PENDING", "PAID", "FAILED"],
      default: "UNPAID", index: true,
    },
    estimatedFee: { type: Number, required: true, min: 0 },
    finalFee: { type: Number, default: null },
    assignedOperator: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    scheduledDate: { type: Date, default: null },
    scheduledTimeSlot: { type: String, default: "" },
    collectedAt: { type: Date, default: null },
    collectionNotes: { type: String, default: "" },
    proofImage: { type: String, default: "" },
    rejectionReason: { type: String, default: "" },
    statusHistory: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);
export const CollectionRequest =
  mongoose.models.CollectionRequest || mongoose.model("CollectionRequest", requestSchema);

const paymentSchema = new Schema(
  {
    request: { type: Schema.Types.ObjectId, ref: "CollectionRequest", required: true, index: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: "bdt" },
    method: { type: String, default: "stripe" },
    transactionId: { type: String, required: true, unique: true },
    stripeSessionId: { type: String, default: "", index: true },
    stripePaymentIntentId: { type: String, default: "" },
    status: { type: String, enum: ["PENDING", "PAID", "FAILED", "CANCELLED"], default: "PENDING", index: true },
    paidAt: { type: Date, default: null },
  },
  { timestamps: true }
);
export const Payment = mongoose.models.Payment || mongoose.model("Payment", paymentSchema);

const notificationSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    title: { type: String, required: true },
    message: { type: String, default: "" },
    type: { type: String, default: "info" },
    requestId: { type: Schema.Types.ObjectId, ref: "CollectionRequest", default: null },
    isRead: { type: Boolean, default: false },
  },
  { timestamps: true }
);
export const Notification =
  mongoose.models.Notification || mongoose.model("Notification", notificationSchema);

export type { Types };
