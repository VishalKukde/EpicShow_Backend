import Organization from "../models/Organization.js";
import OrganizerPayout from "../models/OrganizerPayout.js";
import { nextInvoiceNumber } from "./settlement.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d) => new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/** Settlements created before invoices existed get a number the first time one is opened. */
export async function ensureInvoiceNumber(payout) {
  if (payout.invoiceNumber) return payout;
  const number = await nextInvoiceNumber(payout.createdAt);
  const updated = await OrganizerPayout.findOneAndUpdate({ _id: payout._id, invoiceNumber: { $exists: false } }, { $set: { invoiceNumber: number } }, { new: true });
  return updated || (await OrganizerPayout.findById(payout._id));
}

/** A printable settlement statement and commission invoice as a standalone HTML page. */
export async function renderInvoice(payout) {
  const p = await ensureInvoiceNumber(payout);
  const org = await Organization.findById(p.organizationId).select("name legalName taxId address city state country").lean();
  const company = org?.legalName || org?.name || "Organizer";
  const row = (label, value, strong) => `<tr${strong ? ' class="total"' : ""}><td>${esc(label)}</td><td class="r">${value}</td></tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.invoiceNumber)} · Settlement statement</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:32px;background:#f1f5f9;font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a}
.sheet{max-width:760px;margin:0 auto;background:#fff;border-radius:14px;padding:40px;box-shadow:0 10px 40px rgba(15,23,42,.08)}
header{display:flex;justify-content:space-between;gap:20px;border-bottom:2px solid #4f46e5;padding-bottom:18px;margin-bottom:22px}
h1{margin:0;font-size:22px;color:#4f46e5}.muted{color:#64748b;font-size:12.5px}.badge{display:inline-block;padding:3px 10px;border-radius:99px;background:#eef2ff;color:#4338ca;font-weight:700;font-size:11.5px;text-transform:uppercase}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-bottom:22px}h3{margin:0 0 4px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#64748b}
table{width:100%;border-collapse:collapse}td{padding:9px 0;border-bottom:1px solid #e2e8f0}.r{text-align:right;font-variant-numeric:tabular-nums}
.total td{border-top:2px solid #0f172a;border-bottom:0;font-weight:800;font-size:15px;padding-top:12px}
.note{margin-top:22px;padding:12px 14px;background:#f8fafc;border-radius:10px;font-size:12px;color:#475569}
.print{position:fixed;right:20px;bottom:20px;background:#4f46e5;color:#fff;border:0;border-radius:10px;padding:10px 18px;font-weight:700;cursor:pointer}
@media print{body{background:#fff;padding:0}.sheet{box-shadow:none;border-radius:0}.print{display:none}}
</style></head><body><div class="sheet">
<header><div><h1>EpicShow</h1><div class="muted">Settlement statement &amp; commission invoice</div></div>
<div style="text-align:right"><div style="font-weight:800;font-size:16px">${esc(p.invoiceNumber)}</div><div class="muted">Issued ${esc(day(p.createdAt))}</div><div style="margin-top:6px"><span class="badge">${esc(p.status)}</span></div></div></header>
<div class="grid"><div><h3>Organizer</h3><div style="font-weight:700">${esc(company)}</div>${org?.taxId ? `<div class="muted">Tax ID: ${esc(org.taxId)}</div>` : ""}<div class="muted">${esc([org?.address, org?.city, org?.state].filter(Boolean).join(", "))}</div></div>
<div><h3>Period</h3><div style="font-weight:700">${esc(day(p.periodStart))} – ${esc(day(new Date(new Date(p.periodEnd).getTime() - 1)))}</div><div class="muted">${p.bookingCount} bookings · ${p.ticketCount} tickets</div>${p.reference ? `<div class="muted">Payment reference: ${esc(p.reference)}</div>` : ""}</div></div>
<table>
${row("Gross ticket sales", inr(p.grossSales))}
${row("Refund adjustments", `− ${inr(p.refundAdjustments)}`)}
${row(`Platform commission (${p.commissionRate}%)`, `− ${inr(p.commission)}`)}
${p.deductions ? row(`Other deductions${p.deductionNote ? ` (${p.deductionNote})` : ""}`, `− ${inr(p.deductions)}`) : ""}
${row("Net payable to organizer", inr(p.netPayable), true)}
</table>
<div class="note">Commission is charged on gross sales less refunds. This statement is computer generated and shows the amounts settled for the period above.${p.status === "paid" ? "" : " It is not a payment confirmation until the status reads Paid."}</div>
</div><button class="print" onclick="window.print()">Print / Save PDF</button></body></html>`;
}
