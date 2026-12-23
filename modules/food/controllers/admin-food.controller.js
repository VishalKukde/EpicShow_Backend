import mongoose from "mongoose";
import FoodItem from "../models/FoodItem.js";
import FoodOrder from "../models/FoodOrder.js";
import FoodTemplate from "../models/FoodTemplate.js";
import { FOOD_CATEGORIES } from "../models/FoodItem.js";
import { ensureDefaultTemplates, serializeTemplate } from "../services/food-templates.service.js";
import Seat from "../../movies/models/Seat.js";
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import Organization from "../../organizer/models/Organization.js";
import { audit } from "../../organizer/services/audit.js";
import { getFoodSettings, saveFoodSettings } from "../services/food-settings.service.js";
import {
  adminOverrideFoodOrder,
  serializeFoodItem,
  serializeFoodOrder,
  toRupees,
} from "../services/food-order.service.js";
import { buildOrderFilter, MAX_EXPORT_ROWS, ordersToCsv, parsePage, parseRange } from "../services/food-query.service.js";
import { readItemBody } from "./organizer-food.controller.js";

const fail = (res, error, fallback) => {
  if (!error.statusCode) console.error(fallback, error);
  return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : fallback });
};

const adminActor = (req) => ({ id: req.user._id, name: req.user.name || "", role: "admin" });

// GET /admin/food/orders
export const listOrders = async (req, res) => {
  try {
    const { page, limit, skip } = parsePage(req.query);
    const filter = buildOrderFilter(req.query);
    const settings = await getFoodSettings();

    const { status, ...kpiFilter } = filter;
    const [orders, total, kpi] = await Promise.all([
      FoodOrder.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      FoodOrder.countDocuments(filter),
      FoodOrder.aggregate([
        { $match: kpiFilter },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            amount: { $sum: "$totalAmount" },
          },
        },
      ]),
    ]);

    const by = (s) => kpi.find((row) => row._id === s);
    const revenuePaise = ["pending", "ready", "completed"].reduce((sum, s) => sum + (by(s)?.amount || 0), 0);
    const lateCutoff = Date.now() - settings.lateAfterMinutes * 60 * 1000;

    res.json({
      orders: orders.map((order) => ({
        ...serializeFoodOrder(order),
        organizationId: order.organizationId ? String(order.organizationId) : null,
        itemCount: (order.items || []).reduce((sum, line) => sum + line.qty, 0),
        isLate: order.status === "pending" && new Date(order.createdAt).getTime() < lateCutoff,
      })),
      kpis: {
        orders: kpi.reduce((sum, row) => sum + row.count, 0),
        pending: by("pending")?.count || 0,
        ready: by("ready")?.count || 0,
        completed: by("completed")?.count || 0,
        cancelled: by("cancelled")?.count || 0,
        foodRevenue: toRupees(revenuePaise),
      },
      page,
      limit,
      total,
    });
  } catch (error) {
    return fail(res, error, "Failed to load food orders");
  }
};

// GET /admin/food/orders/export
export const exportOrders = async (req, res) => {
  try {
    if (!parseRange(req.query)) return res.status(400).json({ message: "Choose a date range to export" });
    const orders = await FoodOrder.find(buildOrderFilter(req.query)).sort({ createdAt: 1 }).limit(MAX_EXPORT_ROWS).lean();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="food-orders.csv"');
    res.send(ordersToCsv(orders));
  } catch (error) {
    return fail(res, error, "Failed to export food orders");
  }
};

// GET /admin/food/orders/:id
export const getOrder = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Order not found" });
    const order = await FoodOrder.findById(req.params.id).lean();
    if (!order) return res.status(404).json({ message: "Order not found" });

    const [booking, payment, organization] = await Promise.all([
      Booking.findById(order.bookingId).select("status amount amounts seatIds date slot paymentId refundedAmount").lean(),
      Payment.findOne({ bookingId: order.bookingId }).select("status amount method paymentId createdAt").lean(),
      order.organizationId ? Organization.findById(order.organizationId).select("name").lean() : null,
    ]);

    res.json({
      order: serializeFoodOrder(order),
      organization: organization ? { id: String(organization._id), name: organization.name } : null,
      booking,
      payment,
      history: (order.statusHistory || []).map((h) => ({ status: h.status, at: h.at, byName: h.byName, note: h.note })),
    });
  } catch (error) {
    return fail(res, error, "Failed to load the order");
  }
};

// PATCH /admin/food/orders/:id { status: ready|completed|cancelled, reason }
export const overrideOrder = async (req, res) => {
  try {
    const actor = adminActor(req);
    const { order, before } = await adminOverrideFoodOrder({
      orderId: req.params.id,
      to: String(req.body?.status || ""),
      reason: req.body?.reason,
      actor,
    });
    await audit({
      actor,
      organizationId: order.organizationId,
      resourceType: "food_order",
      resourceId: order._id,
      resourceLabel: order.orderNo,
      action: "food.order.override",
      before: { status: before },
      after: { status: order.status },
      meta: { reason: String(req.body.reason).trim() },
    });
    res.json({
      order: serializeFoodOrder(order),
      note: order.status === "cancelled" ? "Order cancelled. Refund the food amount through the booking refund flow." : undefined,
    });
  } catch (error) {
    return fail(res, error, "Failed to update the order");
  }
};

// GET /admin/food/reports?from&to
export const reports = async (req, res) => {
  try {
    const range = parseRange(req.query);
    const match = range ? { createdAt: range } : {};
    const live = { ...match, status: { $ne: "cancelled" } };

    const [byTheatre, byDay, byCategory, topItems, statusCounts] = await Promise.all([
      FoodOrder.aggregate([
        { $match: live },
        { $group: { _id: "$theatreId", orders: { $sum: 1 }, revenue: { $sum: "$totalAmount" } } },
        { $sort: { revenue: -1 } },
      ]),
      FoodOrder.aggregate([
        { $match: live },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "+05:30" } }, orders: { $sum: 1 }, revenue: { $sum: "$totalAmount" } } },
        { $sort: { _id: 1 } },
      ]),
      FoodOrder.aggregate([
        { $match: live },
        { $unwind: "$items" },
        { $lookup: { from: "food_items", localField: "items.foodItemId", foreignField: "_id", as: "item" } },
        {
          $group: {
            _id: { $ifNull: [{ $arrayElemAt: ["$item.category", 0] }, "other"] },
            qty: { $sum: "$items.qty" },
            revenue: { $sum: { $multiply: ["$items.price", "$items.qty"] } },
          },
        },
        { $sort: { revenue: -1 } },
      ]),
      FoodOrder.aggregate([
        { $match: live },
        { $unwind: "$items" },
        { $group: { _id: "$items.name", qty: { $sum: "$items.qty" }, revenue: { $sum: { $multiply: ["$items.price", "$items.qty"] } } } },
        { $sort: { qty: -1 } },
        { $limit: 10 },
      ]),
      FoodOrder.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    ]);

    const total = statusCounts.reduce((sum, row) => sum + row.count, 0);
    const cancelled = statusCounts.find((row) => row._id === "cancelled")?.count || 0;

    res.json({
      byTheatre: byTheatre.map((r) => ({ theatreId: r._id, orders: r.orders, revenue: toRupees(r.revenue) })),
      byDay: byDay.map((r) => ({ date: r._id, orders: r.orders, revenue: toRupees(r.revenue) })),
      byCategory: byCategory.map((r) => ({ category: r._id, qty: r.qty, revenue: toRupees(r.revenue) })),
      topItems: topItems.map((r) => ({ name: r._id, qty: r.qty, revenue: toRupees(r.revenue) })),
      cancellationRate: total ? Number(((cancelled / total) * 100).toFixed(2)) : 0,
      totalOrders: total,
    });
  } catch (error) {
    return fail(res, error, "Failed to build the food report");
  }
};

// GET /admin/food/items?theatreId=
export const listItems = async (req, res) => {
  try {
    const filter = { isDeleted: false };
    if (req.query.theatreId) filter.theatreId = String(req.query.theatreId);
    const items = await FoodItem.find(filter).sort({ theatreId: 1, category: 1, name: 1 }).limit(500).lean();
    res.json({ items: items.map(serializeFoodItem) });
  } catch (error) {
    return fail(res, error, "Failed to load the menu");
  }
};

/** Theatres named by the request: every theatre (`allTheatres`) or the listed `theatreIds`. */
const pickTheatres = async (body, { required }) => {
  const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
  if (body?.allTheatres === true) {
    const all = await Seat.find().select("cinemaId name organizationId").lean();
    if (required && all.length === 0) throw bad("No theatres found", 404);
    return all;
  }
  const wanted = [...new Set((Array.isArray(body?.theatreIds) ? body.theatreIds : []).map(String).filter(Boolean))];
  if (wanted.length === 0) {
    if (required) throw bad("Choose All theatres or at least one theatre");
    return [];
  }
  if (wanted.length > 200) throw bad("Too many theatres selected");
  const found = await Seat.find({ cinemaId: { $in: wanted } }).select("cinemaId name organizationId").lean();
  if (found.length !== wanted.length) throw bad("Theatre not found", 404);
  return found;
};

/**
 * Put one copy of an item on each theatre. A theatre is skipped when it has no organizer linked
 * (items must belong to one) or already has an item with the same name. Copies are independent,
 * so each theatre can later change its own price, stock and availability.
 */
const copyToTheatres = async (data, theatres) => {
  const existing = await FoodItem.find({ theatreId: { $in: theatres.map((t) => t.cinemaId) }, isDeleted: false }).select("name theatreId").lean();
  const taken = new Set(existing.map((i) => `${i.theatreId}|${i.name.trim().toLowerCase()}`));
  const docs = [];
  const skipped = [];
  for (const theatre of theatres) {
    if (!theatre.organizationId) {
      skipped.push({ theatre: theatre.name, reason: "No organizer linked (see the Theatres tab)" });
      continue;
    }
    if (taken.has(`${theatre.cinemaId}|${data.name.trim().toLowerCase()}`)) {
      skipped.push({ theatre: theatre.name, reason: "Already on this menu" });
      continue;
    }
    docs.push({ ...data, theatreId: theatre.cinemaId, organizationId: theatre.organizationId });
  }
  const created = docs.length ? await FoodItem.insertMany(docs) : [];
  return { created, skipped };
};

// POST /admin/food/items { allTheatres?: true, theatreIds?: string[], ...item }  (one copy per theatre)
export const createItem = async (req, res) => {
  try {
    const theatres = await pickTheatres(req.body, { required: true });
    const data = readItemBody(req.body || {}, { partial: false });
    const { created, skipped } = await copyToTheatres(data, theatres);
    if (created.length === 0) {
      return res.status(409).json({ message: `Nothing was added. ${skipped.map((s) => `${s.theatre}: ${s.reason}`).join("; ")}`, skipped });
    }
    await audit({
      actor: adminActor(req),
      resourceType: "food_item",
      resourceId: created[0]._id,
      resourceLabel: data.name,
      action: "food.item.admin_create",
      after: { price: data.price, stock: data.stock ?? null },
      meta: { theatres: created.map((i) => i.theatreId), skipped },
    });
    res.status(201).json({ added: created.length, skipped, items: created.map(serializeFoodItem) });
  } catch (error) {
    return fail(res, error, "Failed to create the item");
  }
};

// PATCH /admin/food/items/:id { ...fields, addToAllTheatres?: true, addToTheatreIds?: string[] }
// Edits this theatre's item and can also copy it onto more theatres.
export const updateItem = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Item not found" });
    const item = await FoodItem.findOne({ _id: req.params.id, isDeleted: false });
    if (!item) return res.status(404).json({ message: "Item not found" });

    const body = req.body || {};
    const data = readItemBody(body, { partial: true });
    delete data.isAvailable; // availability is the theatre's call; admins use Disable / Re-enable
    const targets = (await pickTheatres({ allTheatres: body.addToAllTheatres, theatreIds: body.addToTheatreIds }, { required: false }))
      .filter((t) => t.cinemaId !== item.theatreId);

    const before = { name: item.name, price: item.price, stock: item.stock };
    item.set(data);
    await item.save();

    const { created, skipped } = targets.length
      ? await copyToTheatres(
          { name: item.name, description: item.description, category: item.category, price: item.price, image: item.image, stock: item.stock },
          targets
        )
      : { created: [], skipped: [] };

    await audit({
      actor: adminActor(req),
      organizationId: item.organizationId,
      resourceType: "food_item",
      resourceId: item._id,
      resourceLabel: item.name,
      action: "food.item.admin_update",
      before,
      after: { name: item.name, price: item.price, stock: item.stock },
      meta: { copiedTo: created.map((i) => i.theatreId), skipped },
    });
    res.json({ item: serializeFoodItem(item), added: created.length, skipped });
  } catch (error) {
    return fail(res, error, "Failed to update the item");
  }
};

// PATCH /admin/food/items/:id/disable { disabled?: boolean (default true), reason }
export const disableItem = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Item not found" });
    const disabled = req.body?.disabled !== false;
    const reason = String(req.body?.reason || "").trim();
    if (disabled && !reason) return res.status(400).json({ message: "A reason is required" });

    const item = await FoodItem.findOne({ _id: req.params.id, isDeleted: false });
    if (!item) return res.status(404).json({ message: "Item not found" });

    const before = { isAvailable: item.isAvailable, disabledByAdmin: item.disabledByAdmin };
    item.disabledByAdmin = disabled;
    item.disabledReason = disabled ? reason : "";
    if (disabled) item.isAvailable = false;
    await item.save();

    await audit({
      actor: adminActor(req),
      organizationId: item.organizationId,
      resourceType: "food_item",
      resourceId: item._id,
      resourceLabel: item.name,
      action: disabled ? "food.item.admin_disable" : "food.item.admin_enable",
      before,
      after: { isAvailable: item.isAvailable, disabledByAdmin: item.disabledByAdmin },
      meta: { reason },
    });
    // Existing orders are untouched; only new orders are blocked.
    res.json({ item: serializeFoodItem(item) });
  } catch (error) {
    return fail(res, error, "Failed to update the item");
  }
};

// GET /admin/food/theatres
export const listTheatres = async (req, res) => {
  try {
    const theatres = await Seat.find().select("cinemaId name organizationId foodEnabled foodDisabledReason").sort({ name: 1 }).lean();
    const orgIds = [...new Set(theatres.map((t) => t.organizationId).filter(Boolean).map(String))];
    const orgs = await Organization.find({ _id: { $in: orgIds } }).select("name").lean();
    const names = new Map(orgs.map((o) => [String(o._id), o.name]));
    res.json({
      theatres: theatres.map((t) => ({
        id: t.cinemaId,
        name: t.name,
        organizationId: t.organizationId ? String(t.organizationId) : null,
        organizationName: t.organizationId ? names.get(String(t.organizationId)) || "" : "",
        foodEnabled: t.foodEnabled !== false,
        foodDisabledReason: t.foodDisabledReason || "",
      })),
    });
  } catch (error) {
    return fail(res, error, "Failed to load theatres");
  }
};

// PATCH /admin/food/theatres/:cinemaId { organizationId?: id|null, foodEnabled?: boolean, reason? }
export const updateTheatre = async (req, res) => {
  try {
    const cinema = await Seat.findOne({ cinemaId: String(req.params.cinemaId) }).select("cinemaId name organizationId foodEnabled foodDisabledReason");
    if (!cinema) return res.status(404).json({ message: "Theatre not found" });

    const before = { organizationId: cinema.organizationId, foodEnabled: cinema.foodEnabled };
    const body = req.body || {};

    if (body.organizationId !== undefined) {
      if (body.organizationId === null) {
        cinema.organizationId = null;
      } else {
        if (!mongoose.isValidObjectId(body.organizationId)) return res.status(400).json({ message: "Invalid organization" });
        const org = await Organization.findOne({ _id: body.organizationId, status: "active" }).select("_id").lean();
        if (!org) return res.status(404).json({ message: "Organization not found or not active" });
        cinema.organizationId = org._id;
      }
    }
    if (typeof body.foodEnabled === "boolean") {
      const reason = String(body.reason || "").trim();
      if (!body.foodEnabled && !reason) return res.status(400).json({ message: "A reason is required to turn food off" });
      cinema.foodEnabled = body.foodEnabled;
      cinema.foodDisabledReason = body.foodEnabled ? "" : reason;
    }
    await cinema.save();

    // The menu and open orders follow the theatre's organization.
    if (body.organizationId !== undefined && String(before.organizationId || "") !== String(cinema.organizationId || "")) {
      await FoodItem.updateMany({ theatreId: cinema.cinemaId }, { $set: { organizationId: cinema.organizationId } });
      await FoodOrder.updateMany(
        { theatreId: cinema.cinemaId, status: { $in: ["pending", "ready"] } },
        { $set: { organizationId: cinema.organizationId } }
      );
    }

    await audit({
      actor: adminActor(req),
      organizationId: cinema.organizationId,
      resourceType: "food_theatre",
      resourceId: cinema.cinemaId,
      resourceLabel: cinema.name,
      action: "food.theatre.update",
      before,
      after: { organizationId: cinema.organizationId, foodEnabled: cinema.foodEnabled },
      meta: { reason: String(body.reason || "") },
    });
    res.json({ success: true });
  } catch (error) {
    return fail(res, error, "Failed to update the theatre");
  }
};

// ---- Template library -------------------------------------------------
const readTemplate = (body, { partial }) => {
  const out = {};
  const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
  if (!partial || body.name !== undefined) {
    const name = String(body.name || "").trim();
    if (!name) throw bad("Name is required");
    out.name = name.slice(0, 120);
  }
  if (body.description !== undefined) out.description = String(body.description || "").trim().slice(0, 500);
  if (body.category !== undefined) {
    if (!FOOD_CATEGORIES.includes(body.category)) throw bad("Invalid category");
    out.category = body.category;
  }
  if (!partial || body.suggestedPrice !== undefined) {
    const rupees = Number(body.suggestedPrice);
    if (!Number.isFinite(rupees) || rupees < 0 || rupees > 100000) throw bad("Enter a valid price");
    out.suggestedPrice = Math.round(rupees * 100);
  }
  if (body.image !== undefined) {
    const image = String(body.image || "").trim();
    if (image && !/^https?:\/\//i.test(image)) throw bad("Image must be a http(s) URL");
    out.image = image;
  }
  if (typeof body.isActive === "boolean") out.isActive = body.isActive;
  return out;
};

// GET /admin/food/templates
export const listTemplates = async (req, res) => {
  try {
    await ensureDefaultTemplates();
    const templates = await FoodTemplate.find().sort({ category: 1, name: 1 }).lean();
    res.json({ templates: templates.map((t) => serializeTemplate(t)) });
  } catch (error) {
    return fail(res, error, "Failed to load templates");
  }
};

// POST /admin/food/templates
export const createTemplate = async (req, res) => {
  try {
    const template = await FoodTemplate.create(readTemplate(req.body || {}, { partial: false }));
    await audit({ actor: adminActor(req), resourceType: "food_template", resourceId: template._id, resourceLabel: template.name, action: "food.template.create" });
    res.status(201).json({ template: serializeTemplate(template) });
  } catch (error) {
    return fail(res, error, "Failed to create the template");
  }
};

// PATCH /admin/food/templates/:id  (items already added to theatres are not changed)
export const updateTemplate = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Template not found" });
    const template = await FoodTemplate.findById(req.params.id);
    if (!template) return res.status(404).json({ message: "Template not found" });
    template.set(readTemplate(req.body || {}, { partial: true }));
    await template.save();
    await audit({ actor: adminActor(req), resourceType: "food_template", resourceId: template._id, resourceLabel: template.name, action: "food.template.update" });
    res.json({ template: serializeTemplate(template) });
  } catch (error) {
    return fail(res, error, "Failed to update the template");
  }
};

// DELETE /admin/food/templates/:id
export const deleteTemplate = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Template not found" });
    const template = await FoodTemplate.findByIdAndDelete(req.params.id);
    if (!template) return res.status(404).json({ message: "Template not found" });
    await audit({ actor: adminActor(req), resourceType: "food_template", resourceId: template._id, resourceLabel: template.name, action: "food.template.delete" });
    res.json({ success: true });
  } catch (error) {
    return fail(res, error, "Failed to delete the template");
  }
};

// GET /admin/food/settings, PUT /admin/food/settings
export const getSettings = async (req, res) => {
  try {
    res.json({ settings: await getFoodSettings({ fresh: true }) });
  } catch (error) {
    return fail(res, error, "Failed to load food settings");
  }
};

export const updateSettings = async (req, res) => {
  try {
    const before = await getFoodSettings({ fresh: true });
    const settings = await saveFoodSettings(req.body, req.user._id);
    await audit({
      actor: adminActor(req),
      resourceType: "food_settings",
      resourceId: "food",
      action: "food.settings.update",
      before,
      after: settings,
    });
    res.json({ settings });
  } catch (error) {
    return fail(res, error, "Failed to save food settings");
  }
};
