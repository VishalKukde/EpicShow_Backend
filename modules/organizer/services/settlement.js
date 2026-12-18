import Organization from "../models/Organization.js";
import OrganizerPayout from "../models/OrganizerPayout.js";
import Counter from "../models/Counter.js";
import { commissionRateFor, getMarketplaceSettings } from "./settings.js";
import { audit } from "./audit.js";
import { notifyOrganization } from "./notify.js";
import { computePayout, orgListingIds, refundAdjustments, salesSummary } from "./finance.js";

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

/** INV-202612-000123. The counter is atomic, so two settlements never share a number. */
export const nextInvoiceNumber = async (when = new Date()) => {
  const row = await Counter.findOneAndUpdate({ _id: "invoice" }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const ym = `${when.getUTCFullYear()}${String(when.getUTCMonth() + 1).padStart(2, "0")}`;
  return `INV-${ym}-${String(row.seq).padStart(6, "0")}`;
};

/**
 * Reconcile one organization for [from, to) and record a pending settlement.
 * Never moves money: marking it paid stays an admin action.
 */
export async function createSettlement({ org, from, to, deductions = 0, deductionNote = "", actor, auto = false }) {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw fail("Choose a valid settlement period");
  if (to.getTime() > Date.now()) throw fail("A settlement period cannot end in the future");
  if (!Number.isFinite(deductions) || deductions < 0) throw fail("Deductions must be zero or more");

  const overlap = await OrganizerPayout.exists({ organizationId: org._id, status: { $ne: "cancelled" }, periodStart: { $lt: to }, periodEnd: { $gt: from } });
  if (overlap) throw fail("Part of this period is already in another settlement", 409);

  const ids = await orgListingIds(org._id);
  const sales = await salesSummary(ids, { from, to });
  const refunds = await refundAdjustments(ids, { from, to });
  if (!sales.bookings && !refunds) throw fail("There are no sales in this period to settle", 409);
  const rate = await commissionRateFor(org);
  const { commission, netPayable } = computePayout({ grossSales: sales.grossSales, refundAdjustments: refunds, rate, deductions });

  const payout = await OrganizerPayout.create({
    organizationId: org._id,
    periodStart: from,
    periodEnd: to,
    bookingCount: sales.bookings,
    ticketCount: sales.tickets,
    grossSales: sales.grossSales,
    refundAdjustments: refunds,
    commissionRate: rate,
    commission,
    deductions,
    deductionNote,
    netPayable,
    auto,
    invoiceNumber: await nextInvoiceNumber(),
    createdBy: actor?.id || null,
    history: [{ status: "pending", at: new Date(), by: actor?.id || undefined, note: auto ? "Created automatically" : "Created" }],
  });
  await audit({ actor, organizationId: org._id, resourceType: "payout", resourceId: payout._id, resourceLabel: org.name, action: auto ? "payout.auto_created" : "payout.created", after: { gross: sales.grossSales, commission, netPayable, rate } });
  if (auto) {
    await notifyOrganization(org._id, { title: "New settlement ready", message: `A settlement of ₹${netPayable} for ${from.toISOString().slice(0, 10)} to ${to.toISOString().slice(0, 10)} was created. It will be paid after admin review.`, key: `payout:${payout._id}:created`, path: "/organizer/earnings" }, ["owner", "finance_manager"]).catch(() => {});
  }
  return payout;
}

const DAY = 86400000;
const startOfUtcDay = (t) => new Date(Math.floor(t / DAY) * DAY);

/** Creates due settlements for every active organizer. Safe to run repeatedly. */
export async function runAutoSettlement(now = new Date()) {
  const { autoSettle } = await getMarketplaceSettings();
  if (!autoSettle.enabled) return { created: 0 };
  const length = autoSettle.frequency === "monthly" ? 30 : 7;
  const to = startOfUtcDay(now.getTime() - autoSettle.graceDays * DAY);
  const orgs = await Organization.find({ status: "active" }).select("_id name commissionRate createdAt").limit(1000);
  let created = 0;
  for (const org of orgs) {
    try {
      const last = await OrganizerPayout.findOne({ organizationId: org._id, status: { $ne: "cancelled" } }).sort({ periodEnd: -1 }).select("periodEnd").lean();
      const from = last ? new Date(last.periodEnd) : startOfUtcDay((org.createdAt || new Date(now.getTime() - length * DAY)).getTime());
      if (to.getTime() - from.getTime() < length * DAY) continue;
      await createSettlement({ org, from, to, actor: { id: null, name: "System", role: "system" }, auto: true });
      created += 1;
    } catch (error) {
      if (error.statusCode !== 409 || process.env.DEBUG_SETTLE) console.error("Auto settlement skipped:", org._id, error.message);
    }
  }
  return { created };
}
