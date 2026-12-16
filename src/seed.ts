import "dotenv/config";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { User, WasteCategory, ServiceArea, RecyclingCenter } from "./models";

/** Idempotent seed: safe to run repeatedly (upserts by natural key). */

export const DEMO_USERS = [
  { name: "Demo Admin", email: "admin@smartwaste.com", password: "Admin123", phone: "01700000001", role: "admin" as const },
  { name: "Demo Operator", email: "operator@smartwaste.com", password: "Operator123", phone: "01700000002", role: "operator" as const },
  { name: "Demo Customer", email: "customer@smartwaste.com", password: "Customer123", phone: "01700000003", role: "customer" as const },
];

const CATEGORIES = [
  { name: "Plastic", pricePerKg: 30,
    description: "Plastic bottles, containers and packaging that can be sorted and recycled into new products.",
    image: "https://images.unsplash.com/photo-1611284446314-60a58ac0deb9?w=800&q=80",
    examples: ["PET bottles", "Plastic containers", "Polythene bags", "Plastic chairs"] },
  { name: "Paper", pricePerKg: 20,
    description: "Newspapers, cardboard, books and office paper collected for paper recycling.",
    image: "https://images.unsplash.com/photo-1604187351574-c75ca79f5807?w=800&q=80",
    examples: ["Newspaper", "Cardboard boxes", "Old books", "Office paper"] },
  { name: "Glass", pricePerKg: 15,
    description: "Glass bottles and jars, safely collected and sent for glass recycling.",
    image: "https://images.unsplash.com/photo-1605600659908-0ef719419d41?w=800&q=80",
    examples: ["Glass bottles", "Jam jars", "Broken glass (packed)", "Window glass"] },
  { name: "Metal", pricePerKg: 50,
    description: "Iron, aluminium, copper and other scrap metal with high recycling value.",
    image: "https://images.unsplash.com/photo-1531834685032-c34bf0d84c77?w=800&q=80",
    examples: ["Iron rods", "Aluminium cans", "Copper wire", "Old utensils"] },
  { name: "E-Waste", pricePerKg: 80,
    description: "Electronic waste such as old phones, computers and batteries, handled safely.",
    image: "https://images.unsplash.com/photo-1550009158-9ebf69173e03?w=800&q=80",
    examples: ["Old phones", "Computers", "Batteries", "Chargers and cables"] },
  { name: "Organic", pricePerKg: 10,
    description: "Food and garden waste collected for composting instead of landfill.",
    image: "https://images.unsplash.com/photo-1542601906990-b4d3fb778b09?w=800&q=80",
    examples: ["Food scraps", "Vegetable peels", "Garden leaves", "Tea leaves"] },
];

const AREAS = [
  { name: "Dhanmondi", city: "Dhaka", description: "Dhanmondi and nearby residential areas" },
  { name: "Mirpur", city: "Dhaka", description: "Mirpur sections 1-14 and Pallabi" },
  { name: "Uttara", city: "Dhaka", description: "Uttara sectors and Diabari" },
  { name: "Mohammadpur", city: "Dhaka", description: "Mohammadpur, Shyamoli and Adabor" },
];

const CENTERS = [
  { name: "Dhaka Central Recycling Center", address: "Tejgaon Industrial Area, Dhaka" },
  { name: "Mirpur Green Recycling Hub", address: "Mirpur 10, Dhaka" },
  { name: "Uttara Eco Processing Center", address: "Sector 7, Uttara, Dhaka" },
];

export async function seedData() {
  for (const c of CATEGORIES) {
    await WasteCategory.findOneAndUpdate(
      { name: c.name }, { ...c, isActive: true }, { upsert: true, new: true });
  }
  for (const a of AREAS) {
    await ServiceArea.findOneAndUpdate(
      { name: a.name, city: a.city }, { ...a, isActive: true }, { upsert: true, new: true });
  }
  for (const c of CENTERS) {
    await RecyclingCenter.findOneAndUpdate(
      { name: c.name }, { ...c, isActive: true }, { upsert: true, new: true });
  }
  for (const u of DEMO_USERS) {
    await User.findOneAndUpdate(
      { email: u.email },
      {
        name: u.name, phone: u.phone, role: u.role,
        isActive: true, isBlocked: false,
        passwordHash: await bcrypt.hash(u.password, 10),
      },
      { upsert: true, new: true });
  }
  return {
    categories: CATEGORIES.length, areas: AREAS.length,
    centers: CENTERS.length, users: DEMO_USERS.length,
  };
}

if (require.main === module) {
  (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) { console.error("MONGODB_URI is not set"); process.exit(1); }
    await mongoose.connect(uri);
    const result = await seedData();
    console.log("Seed complete:", result);
    console.log("Demo logins: admin@smartwaste.com/Admin123, operator@smartwaste.com/Operator123, customer@smartwaste.com/Customer123");
    await mongoose.disconnect();
  })().catch((err) => { console.error(err); process.exit(1); });
}
