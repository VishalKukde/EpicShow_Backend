import { createShowPaymentHandlers } from "../../sports/services/show-payment.service.js";
import { assertEventCapacity, resolveEventOrder } from "../services/event.service.js";

export const { preparePayment, createOrder, verifyPayment, markPaymentFailed, payWithWallet } =
  createShowPaymentHandlers({
    showType: "event",
    label: "Event",
    idField: "eventId",
    resolveOrder: resolveEventOrder,
    assertCapacity: assertEventCapacity,
  });
