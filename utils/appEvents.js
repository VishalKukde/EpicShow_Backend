import { EventEmitter } from "events";

/**
 * In-process signals so features can react to bookings without editing payment code.
 *   "booking:confirmed" { userId, bookingId, category }  category: movie|event|sport|gaming|train
 *   "booking:cancelled" { userId, bookingId, category }
 *   "wallet:refunded"   { userId, amount, bookingId }
 * Emit only AFTER the database transaction has committed.
 */
const bus = new EventEmitter();
bus.setMaxListeners(30);

export const emitAppEvent = (name, payload) => {
  for (const listener of bus.listeners(name)) {
    // A failing email or reward must never break the payment that triggered it.
    Promise.resolve()
      .then(() => listener(payload))
      .catch((error) => console.error(`app event "${name}" listener failed:`, error));
  }
};

export const onAppEvent = (name, listener) => bus.on(name, listener);
