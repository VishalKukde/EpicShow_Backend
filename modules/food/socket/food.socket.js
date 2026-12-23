import { loadMemberships, permissionsOf } from "../../organizer/services/access.js";

let ioRef = null;

const FOOD_PERMISSIONS = ["food.view", "food.fulfil", "food.manage"];

/**
 * Live updates for food orders. Relies on the auth middleware registered by the
 * chat socket (socket.data.user) and on its `user:{id}` / `admins` rooms; this only
 * adds `org:{id}` rooms for people who work a food counter.
 */
export const initializeFoodSocket = (io) => {
  ioRef = io;

  io.on("connection", async (socket) => {
    const userId = socket.data?.user?.id;
    if (!userId) return;

    try {
      const memberships = await loadMemberships(userId);
      for (const membership of memberships) {
        const allowed = permissionsOf(membership.role);
        if (FOOD_PERMISSIONS.some((permission) => allowed.includes(permission))) {
          socket.join(`org:${membership.organizationId._id}`);
        }
      }
    } catch (error) {
      console.error("Food socket room join failed:", error);
    }
  });
};

const view = (order) => ({
  id: String(order._id),
  orderNo: order.orderNo,
  bookingId: String(order.bookingId),
  status: order.status,
  totalAmount: Number((order.totalAmount / 100).toFixed(2)),
  itemCount: (order.items || []).reduce((sum, line) => sum + line.qty, 0),
  at: new Date().toISOString(),
});

/** A new order, to the organization that runs the counter. */
export const emitFoodNew = (order) => {
  if (!ioRef || !order?.organizationId) return;
  ioRef.to(`org:${order.organizationId}`).emit("org:food:new", view(order));
};

/** A status change, to the customer and to the counter's screens. */
export const emitFoodStatus = (order) => {
  if (!ioRef || !order) return;
  const payload = view(order);
  ioRef.to(`user:${order.userId}`).emit("food:status", payload);
  if (order.organizationId) ioRef.to(`org:${order.organizationId}`).emit("org:food:status", payload);
};

/** Optional: a pending order has waited too long. */
export const emitFoodLate = (payload) => {
  if (!ioRef) return;
  ioRef.to("admins").emit("admin:food:late", payload);
};
