import mongoose from "mongoose";
import FoodItem, { FOOD_CATEGORIES } from "../models/FoodItem.js";
import FoodOrder from "../models/FoodOrder.js";
import FoodTemplate from "../models/FoodTemplate.js";
import { ensureDefaultTemplates, serializeTemplate } from "../services/food-templates.service.js";
import Seat from "../../movies/models/Seat.js";
import { actorOf } from "../../organizer/services/access.js";
import { audit } from "../../organizer/services/audit.js";
import {
  advanceFoodOrder,
  serializeFoodItem,
  serializeFoodOrder,
  toPaise,
  toRupees,
} from "../services/food-order.service.js";
import {
  buildOrderFilter,
  MAX_EXPORT_ROWS,
  ordersToCsv,
  parsePage,
  parseRange,
  todayRange,
} from "../services/food-query.service.js";

const fail = (res, error, fallback) => {
  if (!error.statusCode) console.error(fallback, error);
  return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : fallback });
};

const orgScope = (req) => ({ organizationId: req.org._id });

/** The theatre must be one this organization runs; otherwise it does not exist as far as they know. */
const ownTheatre = async (req, cinemaId) => {
  const cinema = await Seat.findOne({ cinemaId: String(cinemaId || ""), organizationId: req.org._id })
    .select("cinemaId name")
    .lean();
  if (!cinema) throw Object.assign(new Error("Theatre not found"), { statusCode: 404 });
  return cinema;
};

/** One or many theatres, all of which must belong to this organization. */
const ownTheatres = async (req, body) => {
  const wanted = [...new Set([...(Array.isArray(body?.theatreIds) ? body.theatreIds : []), ...(body?.theatreId ? [body.theatreId] : [])].map(String).filter(Boolean))];
  if (wanted.length === 0) throw Object.assign(new Error("Choose at least one theatre"), { statusCode: 400 });
  if (wanted.length > 50) throw Object.assign(new Error("Too many theatres selected"), { statusCode: 400 });
  const found = await Seat.find({ cinemaId: { $in: wanted }, organizationId: req.org._id }).select("cinemaId name").lean();
  if (found.length !== wanted.length) throw Object.assign(new Error("Theatre not found"), { statusCode: 404 });
  return found;
};

const ownItem = async (req, id) => {
  if (!mongoose.isValidObjectId(id)) throw Object.assign(new Error("Item not found"), { statusCode: 404 });
  const item = await FoodItem.findOne({ _id: id, ...orgScope(req), isDeleted: false });
  if (!item) throw Object.assign(new Error("Item not found"), { statusCode: 404 });
  return item;
};

/* ----------------------------- orders ----------------------------- */

// GET /organizer/food/theatres
export const listTheatres = async (req, res) => {
  try {
    const theatres = await Seat.find(orgScope(req)).select("cinemaId name foodEnabled").sort({ name: 1 }).lean();
    res.json({ theatres: theatres.map((t) => ({ id: t.cinemaId, name: t.name, foodEnabled: t.foodEnabled !== false })) });
  } catch (error) {
    return fail(res, error, "Failed to load theatres");
  }
};

// GET /organizer/food/orders?status&theatreId&showId&screen&q&from&to&page&limit
export const listOrders = async (req, res) => {
  try {
    const { page, limit, skip } = parsePage(req.query);
    const filter = buildOrderFilter(req.query, orgScope(req));
    // Kitchen view: oldest pending first. History views: newest first.
    const sort = req.query.status === "pending" || req.query.status === "ready" ? { createdAt: 1 } : { createdAt: -1 };

    // Tab badges ignore the status filter but respect every other one.
    const { status, ...countFilter } = filter;
    const [orders, total, counts] = await Promise.all([
      FoodOrder.find(filter).sort(sort).skip(skip).limit(limit).lean(),
      FoodOrder.countDocuments(filter),
      FoodOrder.aggregate([{ $match: countFilter }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    ]);

    res.json({
      orders: orders.map(serializeFoodOrder),
      counts: Object.fromEntries(["pending", "ready", "completed", "cancelled"].map((s) => [s, counts.find((c) => c._id === s)?.count || 0])),
      page,
      limit,
      total,
    });
  } catch (error) {
    return fail(res, error, "Failed to load food orders");
  }
};

// GET /organizer/food/orders/export?from&to
export const exportOrders = async (req, res) => {
  try {
    const range = parseRange(req.query);
    if (!range) return res.status(400).json({ message: "Choose a date range to export" });
    const orders = await FoodOrder.find(buildOrderFilter(req.query, orgScope(req)))
      .sort({ createdAt: 1 })
      .limit(MAX_EXPORT_ROWS)
      .lean();

    await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "food_orders", action: "food.export", meta: { rows: orders.length } });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="food-orders.csv"');
    res.send(ordersToCsv(orders));
  } catch (error) {
    return fail(res, error, "Failed to export food orders");
  }
};

// GET /organizer/food/orders/:id
export const getOrder = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Order not found" });
    const order = await FoodOrder.findOne({ _id: req.params.id, ...orgScope(req) }).lean();
    if (!order) return res.status(404).json({ message: "Order not found" });
    res.json({
      order: serializeFoodOrder(order),
      history: (order.statusHistory || []).map((h) => ({ status: h.status, at: h.at, byName: h.byName, note: h.note })),
    });
  } catch (error) {
    return fail(res, error, "Failed to load the order");
  }
};

// PATCH /organizer/food/orders/:id/status { status: "ready" | "completed" }
export const updateOrderStatus = async (req, res) => {
  try {
    const actor = actorOf(req);
    const order = await advanceFoodOrder({
      orderId: req.params.id,
      to: String(req.body?.status || ""),
      actor,
      scope: orgScope(req),
    });
    res.json({ order: serializeFoodOrder(order) });
  } catch (error) {
    return fail(res, error, "Failed to update the order");
  }
};

// GET /organizer/food/summary  (today)
export const summary = async (req, res) => {
  try {
    const match = { ...orgScope(req), createdAt: todayRange() };
    const [totals, pendingNow, top] = await Promise.all([
      FoodOrder.aggregate([
        { $match: { ...match, status: { $ne: "cancelled" } } },
        { $group: { _id: null, orders: { $sum: 1 }, revenue: { $sum: "$totalAmount" } } },
      ]),
      FoodOrder.countDocuments({ ...orgScope(req), status: "pending" }),
      FoodOrder.aggregate([
        { $match: { ...match, status: { $ne: "cancelled" } } },
        { $unwind: "$items" },
        { $group: { _id: "$items.name", qty: { $sum: "$items.qty" }, revenue: { $sum: { $multiply: ["$items.price", "$items.qty"] } } } },
        { $sort: { qty: -1 } },
        { $limit: 5 },
      ]),
    ]);
    res.json({
      orders: totals[0]?.orders || 0,
      pendingNow,
      revenue: toRupees(totals[0]?.revenue || 0),
      topItems: top.map((row) => ({ name: row._id, qty: row.qty, revenue: toRupees(row.revenue) })),
    });
  } catch (error) {
    return fail(res, error, "Failed to load the food summary");
  }
};

/* ------------------------------ menu ------------------------------ */

export const readItemBody = (body, { partial }) => {
  const out = {};
  const has = (key) => body[key] !== undefined;

  if (!partial || has("name")) {
    const name = String(body.name || "").trim();
    if (!name) throw Object.assign(new Error("Name is required"), { statusCode: 400 });
    out.name = name.slice(0, 120);
  }
  if (has("description")) out.description = String(body.description || "").trim().slice(0, 500);
  if (has("category")) {
    if (!FOOD_CATEGORIES.includes(body.category)) throw Object.assign(new Error("Invalid category"), { statusCode: 400 });
    out.category = body.category;
  }
  if (!partial || has("price")) {
    // Rupees in, paise stored.
    const rupees = Number(body.price);
    if (!Number.isFinite(rupees) || rupees < 0 || rupees > 100000) {
      throw Object.assign(new Error("Enter a valid price"), { statusCode: 400 });
    }
    out.price = toPaise(rupees);
  }
  if (has("image")) {
    const image = String(body.image || "").trim();
    if (image && !/^https?:\/\//i.test(image)) throw Object.assign(new Error("Image must be a http(s) URL"), { statusCode: 400 });
    out.image = image;
  }
  if (has("stock")) out.stock = parseStock(body.stock);
  if (has("isAvailable")) out.isAvailable = body.isAvailable === true;
  return out;
};

/** Blank / null means unlimited. */
export const parseStock = (value) => {
  if (value === null || value === "" || value === undefined) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100000) {
    throw Object.assign(new Error("Stock must be a whole number, or blank for unlimited"), { statusCode: 400 });
  }
  return n;
};

// GET /organizer/food/items?theatreId=
export const listItems = async (req, res) => {
  try {
    const filter = { ...orgScope(req), isDeleted: false };
    if (req.query.theatreId) filter.theatreId = String(req.query.theatreId);
    const items = await FoodItem.find(filter).sort({ category: 1, name: 1 }).lean();
    res.json({ items: items.map(serializeFoodItem) });
  } catch (error) {
    return fail(res, error, "Failed to load the menu");
  }
};

// POST /organizer/food/items { theatreId | theatreIds, ...item }  (one copy per theatre)
export const createItem = async (req, res) => {
  try {
    const theatres = await ownTheatres(req, req.body);
    const data = readItemBody(req.body || {}, { partial: false });
    const items = await FoodItem.insertMany(theatres.map((t) => ({ ...data, theatreId: t.cinemaId, organizationId: req.org._id })));
    await audit({
      actor: actorOf(req),
      organizationId: req.org._id,
      resourceType: "food_item",
      resourceId: items[0]._id,
      resourceLabel: data.name,
      action: "food.item.create",
      after: { price: data.price, stock: data.stock ?? null },
      meta: { theatres: theatres.map((t) => t.cinemaId) },
    });
    res.status(201).json({ item: serializeFoodItem(items[0]), items: items.map(serializeFoodItem) });
  } catch (error) {
    return fail(res, error, "Failed to create the item");
  }
};

// PATCH /organizer/food/items/:id
export const updateItem = async (req, res) => {
  try {
    const item = await ownItem(req, req.params.id);
    const data = readItemBody(req.body || {}, { partial: true });
    if (data.isAvailable === true && item.disabledByAdmin) {
      return res.status(403).json({ message: `This item was disabled by EpicShow${item.disabledReason ? `: ${item.disabledReason}` : ""}` });
    }
    const before = { price: item.price, stock: item.stock, isAvailable: item.isAvailable };
    item.set(data);
    await item.save();

    if (before.price !== item.price || before.stock !== item.stock || before.isAvailable !== item.isAvailable) {
      await audit({
        actor: actorOf(req),
        organizationId: req.org._id,
        resourceType: "food_item",
        resourceId: item._id,
        resourceLabel: item.name,
        action: "food.item.update",
        before,
        after: { price: item.price, stock: item.stock, isAvailable: item.isAvailable },
      });
    }
    res.json({ item: serializeFoodItem(item) });
  } catch (error) {
    return fail(res, error, "Failed to update the item");
  }
};

// DELETE /organizer/food/items/:id  (soft: old orders keep their snapshot)
export const deleteItem = async (req, res) => {
  try {
    const item = await ownItem(req, req.params.id);
    item.isDeleted = true;
    item.isAvailable = false;
    await item.save();
    await audit({
      actor: actorOf(req),
      organizationId: req.org._id,
      resourceType: "food_item",
      resourceId: item._id,
      resourceLabel: item.name,
      action: "food.item.delete",
    });
    res.json({ success: true });
  } catch (error) {
    return fail(res, error, "Failed to delete the item");
  }
};

// GET /organizer/food/templates?theatreId=  (added = already on that theatre menu, matched by name)
export const listTemplates = async (req, res) => {
  try {
    await ensureDefaultTemplates();
    const [templates, existing] = await Promise.all([
      FoodTemplate.find({ isActive: true }).sort({ category: 1, name: 1 }).lean(),
      req.query.theatreId
        ? FoodItem.find({ ...orgScope(req), theatreId: String(req.query.theatreId), isDeleted: false }).select("name").lean()
        : [],
    ]);
    const names = new Set(existing.map((i) => i.name.trim().toLowerCase()));
    res.json({ templates: templates.map((t) => serializeTemplate(t, names.has(t.name.trim().toLowerCase()))) });
  } catch (error) {
    return fail(res, error, "Failed to load templates");
  }
};

// POST /organizer/food/items/from-templates { theatreId | theatreIds, items: [{ templateId, price?, stock? }] }
// Copies each template onto every chosen theatre. The copies are normal items the organizer can edit freely.
export const addFromTemplates = async (req, res) => {
  try {
    const theatres = await ownTheatres(req, req.body);
    const picks = Array.isArray(req.body?.items) ? req.body.items.slice(0, 100) : [];
    if (picks.length === 0) return res.status(400).json({ message: "Choose at least one item" });

    const ids = picks.map((p) => String(p?.templateId || "")).filter((id) => mongoose.isValidObjectId(id));
    const templates = await FoodTemplate.find({ _id: { $in: ids }, isActive: true }).lean();
    const byId = new Map(templates.map((t) => [String(t._id), t]));

    const existing = await FoodItem.find({ ...orgScope(req), theatreId: { $in: theatres.map((t) => t.cinemaId) }, isDeleted: false }).select("name theatreId").lean();
    const taken = new Set(existing.map((i) => `${i.theatreId}|${i.name.trim().toLowerCase()}`));

    const docs = [];
    const skipped = [];
    for (const pick of picks) {
      const template = byId.get(String(pick?.templateId));
      if (!template) continue;
      const overrides = {};
      if (pick.price !== undefined && pick.price !== "") overrides.price = readItemBody({ name: template.name, price: pick.price }, { partial: false }).price;
      if (pick.stock !== undefined) overrides.stock = parseStock(pick.stock);

      for (const theatre of theatres) {
        const key = `${theatre.cinemaId}|${template.name.trim().toLowerCase()}`;
        if (taken.has(key)) {
          skipped.push(`${template.name} (${theatre.name})`);
          continue;
        }
        taken.add(key);
        docs.push({
          organizationId: req.org._id,
          theatreId: theatre.cinemaId,
          name: template.name,
          description: template.description,
          category: template.category,
          price: template.suggestedPrice,
          image: template.image,
          stock: null,
          ...overrides,
        });
      }
    }
    if (docs.length === 0) {
      return res.status(409).json({ message: skipped.length ? "Those items are already on the selected menus" : "Nothing to add", skipped });
    }

    const created = await FoodItem.insertMany(docs);
    await audit({
      actor: actorOf(req),
      organizationId: req.org._id,
      resourceType: "food_item",
      action: "food.item.from_templates",
      meta: { theatres: theatres.map((t) => t.cinemaId), added: created.length, skipped },
    });
    res.status(201).json({ added: created.length, skipped });
  } catch (error) {
    return fail(res, error, "Failed to add items from templates");
  }
};

// PATCH /organizer/food/items/:id/stock { stock?, isAvailable?, outOfStock? }
export const updateStock = async (req, res) => {
  try {
    const item = await ownItem(req, req.params.id);
    const before = { stock: item.stock, isAvailable: item.isAvailable };
    const body = req.body || {};

    if (body.outOfStock === true) item.stock = 0;
    else if (body.stock !== undefined) item.stock = parseStock(body.stock);
    if (body.isAvailable !== undefined) {
      if (body.isAvailable === true && item.disabledByAdmin) {
        return res.status(403).json({ message: "This item was disabled by EpicShow and cannot be turned on" });
      }
      item.isAvailable = body.isAvailable === true;
    }
    await item.save();

    await audit({
      actor: actorOf(req),
      organizationId: req.org._id,
      resourceType: "food_item",
      resourceId: item._id,
      resourceLabel: item.name,
      action: "food.item.stock",
      before,
      after: { stock: item.stock, isAvailable: item.isAvailable },
    });
    res.json({ item: serializeFoodItem(item) });
  } catch (error) {
    return fail(res, error, "Failed to update the stock");
  }
};

// PATCH /organizer/food/items-stock { updates: [{ id, stock }] }  (bulk)
export const bulkUpdateStock = async (req, res) => {
  try {
    const updates = Array.isArray(req.body?.updates) ? req.body.updates.slice(0, 200) : [];
    if (updates.length === 0) return res.status(400).json({ message: "Nothing to update" });

    const parsed = updates.map((row) => ({ id: String(row?.id || ""), stock: parseStock(row?.stock) }));
    const results = [];
    for (const row of parsed) {
      if (!mongoose.isValidObjectId(row.id)) continue;
      const item = await FoodItem.findOneAndUpdate(
        { _id: row.id, ...orgScope(req), isDeleted: false },
        { $set: { stock: row.stock } },
        { new: false }
      );
      if (item) results.push({ id: row.id, before: item.stock, after: row.stock });
    }
    await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "food_item", action: "food.item.bulk_stock", meta: { results } });
    res.json({ updated: results.length });
  } catch (error) {
    return fail(res, error, "Failed to update the stock");
  }
};
