import mongoose from "mongoose";
import FoodItem from "../models/FoodItem.js";
import FoodOrder from "../models/FoodOrder.js";
import Booking from "../../movies/models/Booking.js";
import { getFoodSettings } from "../services/food-settings.service.js";
import {
  loadFoodTheatre,
  priceFoodSelection,
  serializeFoodItem,
  serializeFoodOrder,
  toRupees,
} from "../services/food-order.service.js";

const fail = (res, error, fallback) => {
  if (!error.statusCode) console.error(fallback, error);
  return res.status(error.statusCode || 500).json({
    message: error.statusCode ? error.message : fallback,
    ...(error.soldOutItemId ? { soldOutItemId: error.soldOutItemId } : {}),
  });
};

// GET /food/menu/:theatreId
export const getMenu = async (req, res) => {
  try {
    await loadFoodTheatre(req.params.theatreId);
    const [items, settings] = await Promise.all([
      FoodItem.find({ theatreId: String(req.params.theatreId), isDeleted: false, isAvailable: true })
        .sort({ category: 1, name: 1 })
        .lean(),
      getFoodSettings(),
    ]);
    res.json({
      enabled: true,
      limits: { maxQtyPerItem: settings.maxQtyPerItem, maxItemsPerOrder: settings.maxItemsPerOrder },
      items: items.map(serializeFoodItem),
    });
  } catch (error) {
    // A theatre without food is not an error for the booking page: it just hides the step.
    if (error.statusCode === 409) return res.json({ enabled: false, items: [], message: error.message });
    return fail(res, error, "Failed to load the food menu");
  }
};

// POST /food/price { cinemaId, food: [{ itemId, qty }] }
export const priceFood = async (req, res) => {
  try {
    const priced = await priceFoodSelection({ cinemaId: req.body?.cinemaId, food: req.body?.food });
    res.json({
      items: (priced?.lines || []).map((line) => ({
        itemId: String(line.foodItemId),
        name: line.name,
        price: toRupees(line.price),
        qty: line.qty,
      })),
      foodAmount: priced?.totalRupees || 0,
    });
  } catch (error) {
    return fail(res, error, "Failed to price the food order");
  }
};

// GET /food/orders
export const listMyOrders = async (req, res) => {
  try {
    const orders = await FoodOrder.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(50).lean();
    res.json({ orders: orders.map(serializeFoodOrder) });
  } catch (error) {
    return fail(res, error, "Failed to load your food orders");
  }
};

// GET /food/orders/:orderId  (the id may also be a booking id)
export const getMyOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.isValidObjectId(orderId)) return res.status(404).json({ message: "Order not found" });

    // Another customer's order is a 404, the same as one that does not exist.
    const order = await FoodOrder.findOne({
      userId: req.user._id,
      $or: [{ _id: orderId }, { bookingId: orderId }],
    }).lean();
    if (!order) return res.status(404).json({ message: "Order not found" });

    const booking = await Booking.findById(order.bookingId).select("status").lean();
    res.json({ order: serializeFoodOrder(order), bookingStatus: booking?.status || null });
  } catch (error) {
    return fail(res, error, "Failed to load the food order");
  }
};
