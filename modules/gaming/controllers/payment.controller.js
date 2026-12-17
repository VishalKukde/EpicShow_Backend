import Gaming from "../models/Gaming.js";
import { createShowPaymentHandlers } from "../../sports/services/show-payment.service.js";
import { assertGamingCapacity } from "../services/capacity.service.js";

const loadGamingPrice = async (gamingId, session) => {
  const gaming = await Gaming.findById(gamingId).select("price").session(session);
  return gaming ? Number(gaming.price) : null;
};

export const { preparePayment, createOrder, verifyPayment, markPaymentFailed, payWithWallet } =
  createShowPaymentHandlers({
    showType: "gaming",
    label: "Gaming",
    idField: "gamingId",
    loadPrice: loadGamingPrice,
    assertCapacity: assertGamingCapacity,
  });
