import mongoose from "mongoose";
import Coupon from "../../offers/model/Coupon.js";
import Event from "../../event/models/Event.js";
import { actorOf, fail } from "../services/access.js";
import { audit } from "../services/audit.js";
import { handle, idOf } from "./organizer.controller.js";

const CODE = /^[A-Z0-9]{4,20}$/;

const view = (c) => ({
  _id: c._id,
  code: c.code,
  title: c.title,
  description: c.description,
  discountType: c.discountType,
  value: c.value,
  maxDiscount: c.maxDiscount,
  minAmount: c.minAmount,
  startDate: c.startDate,
  validTill: c.validTill,
  usageLimit: c.usageLimit,
  usedCount: c.usedCount,
  status: c.status,
  discountLabel: c.discountLabel,
  listingIds: c.listingIds,
});

/** Validates the shared fields of a create or update. Returns only what was supplied. */
const parseFields = async (body, org, { partial }) => {
  const out = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has("title")) {
    const title = String(body.title || "").trim();
    if (title.length < 3 || title.length > 80) throw fail("Give the offer a title of 3 to 80 characters");
    out.title = title;
  }
  if (has("description")) out.description = String(body.description || "").trim().slice(0, 300);

  if (!partial || has("discountType")) {
    if (!["PERCENT", "FLAT"].includes(body.discountType)) throw fail("Choose a percentage or a flat discount");
    out.discountType = body.discountType;
  }
  if (!partial || has("value")) {
    const value = Number(body.value);
    const type = out.discountType || body.discountType;
    if (!Number.isFinite(value) || value <= 0) throw fail("Enter a discount greater than zero");
    if (type === "PERCENT" && value > 90) throw fail("A percentage discount cannot be more than 90%");
    out.value = value;
  }
  if (has("maxDiscount")) {
    const cap = body.maxDiscount === "" || body.maxDiscount === null ? null : Number(body.maxDiscount);
    if (cap !== null && (!Number.isFinite(cap) || cap <= 0)) throw fail("The maximum discount must be greater than zero");
    out.maxDiscount = cap;
  }
  if (has("minAmount")) {
    const min = Number(body.minAmount || 0);
    if (!Number.isFinite(min) || min < 0) throw fail("The minimum order cannot be negative");
    out.minAmount = min;
  }
  if (!partial || has("validTill")) {
    const till = new Date(body.validTill);
    if (Number.isNaN(till.getTime())) throw fail("Choose an expiry date");
    if (!partial && till.getTime() <= Date.now()) throw fail("The expiry must be in the future");
    out.validTill = till;
  }
  if (has("startDate")) {
    const start = new Date(body.startDate);
    if (Number.isNaN(start.getTime())) throw fail("Choose a valid start date");
    out.startDate = start;
  }
  if (has("usageLimit")) {
    const limit = Number.parseInt(body.usageLimit, 10);
    if (!Number.isFinite(limit) || limit < 1 || limit > 100000) throw fail("Usage limit must be between 1 and 100000");
    out.usageLimit = limit;
  }
  if (has("listingIds")) {
    const ids = [...new Set((Array.isArray(body.listingIds) ? body.listingIds : []).map(idOf).filter(Boolean))];
    if (ids.length) {
      const owned = await Event.countDocuments({ _id: { $in: ids }, organizationId: org._id });
      if (owned !== ids.length) throw fail("Some selected listings do not belong to your organization", 403);
    }
    out.listingIds = ids.map((id) => new mongoose.Types.ObjectId(id));
  }
  return out;
};

export const listCoupons = handle(async (req, res) => {
  const coupons = await Coupon.find({ organizationId: req.org._id }).sort({ createdAt: -1 }).limit(200).lean();
  res.json({ coupons: coupons.map(view) });
});

export const createCoupon = handle(async (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  if (!CODE.test(code)) throw fail("The code must be 4 to 20 letters or numbers");
  if (await Coupon.exists({ code })) throw fail("That code is already taken. Try another.", 409);

  const fields = await parseFields(req.body, req.org, { partial: false });
  const coupon = await Coupon.create({
    ...fields,
    code,
    organizationId: req.org._id,
    applicableBookingTypes: ["event"],
    categoryId: "organizer",
    categoryTitle: req.org.name,
    status: fields.startDate && fields.startDate.getTime() > Date.now() ? "scheduled" : "active",
    createdBy: req.user._id,
  });
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "coupon", resourceId: coupon._id, resourceLabel: code, action: "coupon.created", after: { discountType: coupon.discountType, value: coupon.value } });
  res.status(201).json({ coupon: view(coupon) });
});

/** PATCH /organizer/coupons/:id. The code and discount type are fixed once people may have collected it. */
export const updateCoupon = handle(async (req, res) => {
  const coupon = idOf(req.params.id) ? await Coupon.findOne({ _id: req.params.id, organizationId: req.org._id }) : null;
  if (!coupon) throw fail("Coupon not found", 404);

  const body = { ...req.body };
  delete body.code;
  delete body.discountType;
  const fields = await parseFields({ ...body, discountType: coupon.discountType }, req.org, { partial: true });
  delete fields.discountType;
  if (typeof body.active === "boolean") fields.status = body.active ? "active" : "expired";
  if (fields.status === "active" && coupon.validTill.getTime() <= Date.now() && !fields.validTill) {
    throw fail("Extend the expiry date before turning this coupon back on");
  }
  if (fields.usageLimit !== undefined && fields.usageLimit < coupon.usedCount) throw fail("The limit cannot be below the number already used");

  const before = { status: coupon.status, value: coupon.value, validTill: coupon.validTill };
  Object.assign(coupon, fields);
  await coupon.save();
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "coupon", resourceId: coupon._id, resourceLabel: coupon.code, action: "coupon.updated", before, after: { status: coupon.status, value: coupon.value, validTill: coupon.validTill } });
  res.json({ coupon: view(coupon) });
});
