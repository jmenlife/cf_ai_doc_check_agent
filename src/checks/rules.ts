// The document rules. There is no AI in this file on purpose:
// the AI reads the documents, but plain code decides pass or fail.
// Only values that passed the guard in verify.ts are used here.

import {
  DOC_LABELS,
  FIELD_LABELS,
  type CheckResult,
  type CheckedDoc,
  type ShownValue,
  type DocType,
  type Evidence,
  type FieldName,
  type Status
} from "./types";

// Settings a team would tune. Kept in one place on purpose.
export type Settings = {
  weightReviewPct: number;
  eeiThresholdUsd: number;
  totalToleranceUsd: number;
};

export const SETTINGS: Settings = {
  // Weight differences up to this percent go to review instead of fail.
  weightReviewPct: 2,
  // 15 CFR 30.37(a): EEI is required when one Schedule B number is over this value.
  eeiThresholdUsd: 2500,
  // Commercial invoice lines may be off from the stated total by this much.
  totalToleranceUsd: 1
};

const DOMESTIC_SET: DocType[] = ["bill_of_lading", "rate_confirmation", "proof_of_delivery"];
// By air, the air waybill takes the place of the BOL and rate con.
const AIR_SET: DocType[] = ["air_waybill", "proof_of_delivery"];
const EXPORT_SET: DocType[] = ["commercial_invoice", "packing_list"];

const REQUIRED_FIELDS: Partial<Record<DocType, FieldName[]>> = {
  bill_of_lading: ["bol_number", "shipper", "consignee", "pieces", "weight_lbs"],
  rate_confirmation: ["load_number", "carrier"],
  proof_of_delivery: ["receiver_signature", "delivery_date"],
  commercial_invoice: ["destination_country", "total_value_usd", "incoterm"],
  packing_list: ["pieces", "weight_lbs"],
  air_waybill: ["awb_number", "shipper", "consignee", "pieces", "weight_lbs"]
};

// Lithium battery entries: what the shipping name must say for each UN number.
// Source: the four UN numbers as listed in FedEx's lithium battery guide and 49 CFR 173.185.
const LITHIUM: Record<string, { name: RegExp; text: string; equipment: boolean }> = {
  UN3480: { name: /lithium ion batter/i, text: "Lithium ion batteries", equipment: false },
  UN3481: { name: /lithium ion batter.*(contained in|packed with) equipment/i, text: "Lithium ion batteries contained in (or packed with) equipment", equipment: true },
  UN3090: { name: /lithium metal batter/i, text: "Lithium metal batteries", equipment: false },
  UN3091: { name: /lithium metal batter.*(contained in|packed with) equipment/i, text: "Lithium metal batteries contained in (or packed with) equipment", equipment: true }
};

// An air waybill number is 11 digits: a 3 digit airline prefix, a 7 digit
// serial, and a check digit equal to the serial divided by 7's remainder (IATA).
export function awbCheck(value: string): { ok: boolean; reason?: string } {
  const d = value.replace(/[^0-9]/g, "");
  if (d.length !== 11) return { ok: false, reason: `has ${d.length} digits, should be 11` };
  const serial = Number(d.slice(3, 10));
  const check = Number(d[10]);
  return serial % 7 === check ? { ok: true } : { ok: false, reason: `check digit should be ${serial % 7}, not ${check}` };
}

const US_NAMES = ["us", "usa", "unitedstates", "unitedstatesofamerica"];
const COMPANY_SUFFIXES = /\b(inc|llc|ltd|co|corp|corporation|company|sa de cv|s de rl de cv)\b/g;

const num = (s: string) => {
  const n = Number(s.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};
const company = (s: string) =>
  s.toLowerCase().replace(/[.,]/g, " ").replace(COMPANY_SUFFIXES, " ").replace(/[^a-z0-9]/g, "");
const ident = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

type Found = { doc: CheckedDoc; value: string; quote: string };

const KG_TO_LBS = 2.20462;

// Reads the unit printed with a weight. The AI only copies the text;
// code decides the unit and does the conversion.
export function weightInLbs(value: string, quote: string): { lbs: number; fromKg: boolean } {
  const n = num(value);
  if (/\bkgs?\b|kilo/i.test(value)) return { lbs: n * KG_TO_LBS, fromKg: true };
  if (/\blbs?\b|pound/i.test(value)) return { lbs: n, fromKg: false };
  // No unit in the value: look right after the number in the quote, then at the label.
  const digits = value.replace(/[^0-9.]/g, "");
  const flat = quote.replace(/,/g, "");
  const at = flat.indexOf(digits);
  const after = at >= 0 ? flat.slice(at + digits.length, at + digits.length + 12) : "";
  if (/^\s*(kgs?|kilo)/i.test(after)) return { lbs: n * KG_TO_LBS, fromKg: true };
  if (/^\s*(lbs?|pounds?)/i.test(after)) return { lbs: n, fromKg: false };
  if (/\bkgs?\b/i.test(quote) && !/\blbs?\b/i.test(quote)) return { lbs: n * KG_TO_LBS, fromKg: true };
  return { lbs: n, fromKg: false };
}

function verifiedValues(docs: CheckedDoc[], field: FieldName): Found[] {
  const out: Found[] = [];
  for (const doc of docs) {
    const f = doc.fields.find((x) => x.name === field && x.verified);
    if (f) out.push({ doc, value: f.value, quote: f.quote });
  }
  return out;
}

const ev = (found: Found[], field?: FieldName): Evidence[] =>
  found.map((f) => ({ doc: f.doc.name, field: field ? FIELD_LABELS[field] : undefined, quote: f.quote }));

function parseDate(s: string): number {
  const iso = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Date.UTC(+iso[1], +iso[2] - 1, +iso[3]);
  const us = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (us) {
    const y = +us[3] < 100 ? 2000 + +us[3] : +us[3];
    return Date.UTC(y, +us[1] - 1, +us[2]);
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : NaN;
}

const SHORT: Record<DocType, string> = {
  bill_of_lading: "BOL",
  rate_confirmation: "Rate con",
  proof_of_delivery: "POD",
  commercial_invoice: "Commercial invoice",
  packing_list: "Packing list",
  aes_confirmation: "AES filing",
  air_waybill: "Air waybill",
  hazmat_shipping_paper: "Hazmat paper",
  dg_declaration: "DG declaration",
  pickup_list: "Plan",
  other: "Other document"
};

// What to do when a field doesn't match, in plain words.
const MISMATCH_ACTION: Partial<Record<FieldName, string>> = {
  bol_number: "One document may belong to another load. Confirm the BOL number with the shipper.",
  awb_number: "One document may belong to another shipment. Confirm the air waybill number with the forwarder or airline.",
  pro_number: "One document may belong to another load. Confirm the Pro number with the carrier.",
  po_number: "Find out which PO is right and get the wrong document corrected.",
  load_number: "Confirm the load number with the carrier.",
  shipper: "Confirm the shipper with the pickup location.",
  consignee: "Confirm the delivery address before the truck goes. A wrong consignee means a wrong delivery.",
  carrier:
    "The carrier on the paperwork isn't the one on the rate con. Confirm who actually hauled it before paying. This can mean the load was double brokered."
};

// What the pickup list says about the shipment, when there is one.
export type RuleContext = {
  stage?: "planned" | "picked_up" | "delivered";
  mode?: "ground" | "air";
  hazmat?: boolean;
};

export function runRules(
  docs: CheckedDoc[],
  settings: Settings = SETTINGS,
  ctx: RuleContext = {}
): { overall: Status; checks: CheckResult[]; missing: DocType[] } {
  const checks: CheckResult[] = [];
  const paper = docs.filter((d) => d.docType !== "pickup_list");
  const add = (c: Omit<CheckResult, "values" | "headline"> & { values?: ShownValue[]; headline?: string }) =>
    checks.push({ values: [], headline: c.label, ...c });
  const typesPresent = new Set(paper.map((d) => d.docType));
  // Short document names: "BOL", "Rate con", or the file name when two are the same type.
  const src = (doc: CheckedDoc) =>
    docs.filter((d) => d.docType === doc.docType).length > 1 ? `${SHORT[doc.docType]} (${doc.name})` : SHORT[doc.docType];
  const shown = (found: Found[], fmt: (v: string) => string = (v) => v): ShownValue[] =>
    found.map((f) => ({ source: src(f.doc), value: fmt(f.value) }));

  // Rule 1: anything the AI read but could not prove goes to a person.
  // One row per document, so the list stays readable.
  for (const doc of docs) {
    const bad = doc.fields.filter((x) => !x.verified);
    const badLines = doc.lineItems.filter((x) => !x.verified);
    if (!bad.length && !badLines.length) continue;
    const items = [
      ...bad.map((f) => `${FIELD_LABELS[f.name]} "${f.value}"${f.reason?.includes("two reads") ? " (the two photo reads disagree)" : f.reason?.includes("label") ? ` (${f.reason.replace(/\.$/, "").toLowerCase()})` : ""}`),
      ...badLines.map((l) => `HS ${l.hs_code} at ${money(l.value_usd)}`)
    ];
    const why = (f: (typeof bad)[number]) =>
      f.reason?.includes("two reads")
        ? "the two reads of the photo disagree"
        : f.reason?.includes("label")
          ? "it sits next to the wrong label"
          : "it isn't printed on the document";
    add({
      id: `unverified-${doc.name}`,
      label: "AI reading confirmed",
      headline: `Couldn't confirm ${items.length} value${items.length > 1 ? "s" : ""} the AI read on the ${src(doc)}`,
      values: [
        ...bad.map((f) => ({ source: FIELD_LABELS[f.name], value: `${f.value} (${why(f)})` })),
        ...badLines.map((l) => ({ source: `HS ${l.hs_code}`, value: `${money(l.value_usd)} (not confirmed)` }))
      ],
      action: "These were left out of every check. Look at the original and confirm them by hand.",
      status: "review",
      detail: `The AI read ${items.join(", ")} from ${doc.name}, but code could not confirm ${items.length > 1 ? "them" : "it"} against the document. Not used in any check. Check by hand.`,
      evidence: []
    });
  }

  // Rule 2: is this an export?
  const countries = verifiedValues(docs, "destination_country");
  const foreign = countries.filter((c) => !US_NAMES.includes(ident(c.value)));
  const isExport = foreign.length > 0 || typesPresent.has("commercial_invoice");

  // Rule 3: every required document is there.
  const isAir = ctx.mode ? ctx.mode === "air" : typesPresent.has("air_waybill");
  const baseSet = isAir ? AIR_SET : DOMESTIC_SET;
  // Before delivery, nobody has a POD yet, so it is not required.
  const notDelivered = ctx.stage === "planned" || ctx.stage === "picked_up";
  const required = (isExport ? [...baseSet, ...EXPORT_SET] : baseSet).filter(
    (t) => !(notDelivered && t === "proof_of_delivery")
  );
  const missing = required.filter((t) => !typesPresent.has(t));
  // With no stage known, a missing POD alone is a review: expected before
  // delivery and required after. Once the plan says delivered, it fails.
  const onlyPod = missing.length === 1 && missing[0] === "proof_of_delivery" && ctx.stage !== "delivered";
  add({
    id: "required-docs",
    label: "All documents present",
    headline: onlyPod ? "No POD yet" : `Missing ${missing.map((t) => SHORT[t]).join(", ")}`,
    values: missing.length ? [{ source: "Received", value: paper.map((d) => SHORT[d.docType]).join(", ") || "Nothing yet" }] : [],
    action: onlyPod
      ? "Normal before delivery. Get the signed POD once the load delivers."
      : `Request the ${missing.map((t) => SHORT[t]).join(" and ")} before this moves.`,
    status: missing.length === 0 ? "pass" : onlyPod ? "review" : "fail",
    detail: missing.length === 0
      ? `All ${required.length} required documents are present.`
      : onlyPod
        ? "No proof of delivery yet. Fine before delivery; required once the load delivers."
        : `Missing: ${missing.map((t) => DOC_LABELS[t]).join(", ")}.`,
    evidence: docs.map((d) => ({ doc: d.name, quote: DOC_LABELS[d.docType] }))
  });

  // Rule 4: no document type appears twice.
  for (const t of new Set(docs.map((d) => d.docType))) {
    const same = docs.filter((d) => d.docType === t);
    if (same.length > 1 && t !== "other" && t !== "pickup_list") {
      add({
        id: `duplicate-${t}`,
        label: "No duplicate documents",
        headline: `${same.length} ${SHORT[t]}s were uploaded`,
        values: same.map((d) => ({ source: SHORT[t], value: d.name })),
        action: "Keep the current one and remove the other, then check again.",
        status: "review",
        detail: `${same.map((d) => d.name).join(" and ")} look like the same type of document. Confirm which one is current.`,
        evidence: same.map((d) => ({ doc: d.name, quote: DOC_LABELS[t] }))
      });
    }
  }

  // Rule 5: key fields are present on each document.
  for (const doc of docs) {
    const need = REQUIRED_FIELDS[doc.docType] ?? [];
    // The POD signature has its own rule, so it is not repeated here.
    const gaps = need
      .filter((f) => !(doc.docType === "proof_of_delivery" && f === "receiver_signature"))
      .filter((f) => !doc.fields.some((x) => x.name === f && x.verified))
      // A field the AI read but couldn't confirm is already listed once above.
      .filter((f) => !doc.fields.some((x) => x.name === f && !x.verified));
    if (gaps.length) {
      add({
        id: `fields-${doc.name}`,
        label: "Key fields present",
        headline: `${src(doc)} is missing ${gaps.map((g) => FIELD_LABELS[g]).join(", ")}`,
        action: "Check the original. If it's really blank, ask whoever issued it for a complete copy.",
        status: "review",
        detail: `${doc.name} has no verified ${gaps.map((g) => FIELD_LABELS[g]).join(", ")}.`,
        evidence: []
      });
    }
  }

  // Rule 5b: one document must not disagree with itself,
  // for example an order total of 2,900 lbs and a carrier total of 20,000 lbs.
  for (const doc of docs) {
    // Pieces are left out: 2 pallets and 200 cartons can both be right.
    for (const field of ["weight_lbs", "total_value_usd"] as FieldName[]) {
      const own = doc.fields.filter((f) => f.name === field && f.verified);
      const asNumber = (f: (typeof own)[number]) =>
        field === "weight_lbs" ? Math.round(weightInLbs(f.value, f.quote).lbs) : num(f.value);
      const values = [...new Set(own.map(asNumber).filter((n) => Number.isFinite(n)))];
      if (values.length > 1) {
        add({
          id: `self-${doc.name}-${field}`,
          label: "Documents agree with themselves",
          headline: `The ${src(doc)} shows ${values.length} different ${FIELD_LABELS[field].toLowerCase()}s`,
          values: own.map((f) => ({ source: src(doc), value: f.value })),
          action: "Ask whoever issued it which one is right and get a corrected copy.",
          status: "fail",
          detail: `${doc.name} shows ${values.length} different ${FIELD_LABELS[field].toLowerCase()} values: ${values.map((v) => v.toLocaleString()).join(", ")}. Confirm which is right before the shipment moves.`,
          evidence: own.map((f) => ({ doc: doc.name, field: FIELD_LABELS[field], quote: f.quote }))
        });
      }
    }
  }

  // Rule 6: the same value must match on every document that shows it.
  const matchText = (field: FieldName, norm: (s: string) => string) => {
    const found = verifiedValues(docs, field);
    if (found.length < 2) return;
    const base = norm(found[0].value);
    const off = found.filter((f) => {
      const v = norm(f.value);
      return !(v === base || (v.length > 3 && base.length > 3 && (v.includes(base) || base.includes(v))));
    });
    add({
      id: `match-${field}`,
      label: FIELD_LABELS[field],
      headline: `${FIELD_LABELS[field]} doesn't match`,
      values: shown(found),
      action: MISMATCH_ACTION[field],
      status: off.length ? "fail" : "pass",
      detail: off.length
        ? `${found[0].doc.name} shows "${found[0].value}" but ${off.map((o) => `${o.doc.name} shows "${o.value}"`).join("; ")}.`
        : `"${found[0].value}" on all ${found.length} documents.`,
      evidence: ev(found, field)
    });
  };
  matchText("bol_number", ident);
  matchText("awb_number", (v) => v.replace(/[^0-9]/g, ""));
  matchText("pro_number", ident);
  matchText("po_number", ident);
  matchText("load_number", ident);
  matchText("shipper", company);
  matchText("consignee", company);
  matchText("carrier", company);

  // Rule 7: piece counts must match exactly.
  // Commercial invoice quantities are units sold, not packages, so they are left out.
  const pieces = verifiedValues(docs.filter((d) => d.docType !== "commercial_invoice"), "pieces");
  if (pieces.length >= 2) {
    const counts = pieces.map((p) => num(p.value));
    const same = counts.every((c) => c === counts[0]);
    add({
      id: "match-pieces",
      label: "Pieces",
      headline: "Piece count doesn't match",
      values: shown(pieces),
      action: "Confirm the count with the receiver. If freight is short, open an OS&D claim with the carrier.",
      status: same ? "pass" : "fail",
      detail: same
        ? `${counts[0]} pieces on all ${pieces.length} documents.`
        : pieces.map((p, i) => `${p.doc.name}: ${counts[i]}`).join(", ") + ".",
      evidence: ev(pieces, "pieces")
    });
  }

  // Rule 8: weights must match. Small gaps go to review, big gaps fail.
  // kg is converted to lbs by code, and a gap under 0.5% after converting passes.
  const weights = verifiedValues(docs, "weight_lbs");
  if (weights.length >= 2) {
    const w = weights.map((x) => weightInLbs(x.value, x.quote));
    const lbs = w.map((x) => x.lbs);
    const max = Math.max(...lbs);
    const min = Math.min(...lbs);
    const pct = max > 0 ? ((max - min) / max) * 100 : 0;
    const converted = w.some((x) => x.fromKg);
    const show = (i: number) =>
      w[i].fromKg
        ? `${weights[i].doc.name} ${weights[i].value.replace(/\s*kgs?\b/i, "")} kg (${Math.round(lbs[i]).toLocaleString()} lbs)`
        : `${weights[i].doc.name} ${Math.round(lbs[i]).toLocaleString()} lbs`;
    const status: Status =
      pct === 0 || (converted && pct < 0.5) ? "pass" : pct <= settings.weightReviewPct ? "review" : "fail";
    add({
      id: "match-weight",
      label: converted ? "Weight (after kg to lbs)" : "Weight",
      headline:
        status === "review"
          ? `Weight is slightly off (${pct.toFixed(1)}%)`
          : `Weight doesn't match (off by ${Math.round(max - min).toLocaleString()} lbs, ${pct.toFixed(1)}%)`,
      values: weights.map((x, i) => ({
        source: src(x.doc),
        value: w[i].fromKg
          ? `${x.value.replace(/\s*kgs?\b/i, "")} kg (${Math.round(lbs[i]).toLocaleString()} lbs)`
          : `${Math.round(lbs[i]).toLocaleString()} lbs`
      })),
      action:
        status === "review"
          ? "Usually fine. Confirm with the carrier if they rated the load on the higher weight."
          : "Find out which weight is right. A wrong weight can mean a reweigh charge, an overweight fine, or missing freight.",
      status,
      detail:
        status === "pass"
          ? converted
            ? `Matches after converting kg to lbs: ${weights.map((_, i) => show(i)).join(", ")}.`
            : `${Math.round(min).toLocaleString()} lbs on all ${weights.length} documents.`
          : `Weights differ by ${Math.round(max - min).toLocaleString()} lbs (${pct.toFixed(1)}%): ` +
            weights.map((_, i) => show(i)).join(", ") + ".",
      evidence: ev(weights, "weight_lbs")
    });
  }

  // Rule 9: dates. The actual ship date comes from the BOL, the actual
  // delivery date from the POD. The rate con's dates are only the plan.
  const firstOf = (type: DocType, field: FieldName) =>
    verifiedValues(docs.filter((d) => d.docType === type), field)[0];
  const pickup = firstOf("bill_of_lading", "pickup_date") ?? firstOf("rate_confirmation", "pickup_date");
  const delivered = firstOf("proof_of_delivery", "delivery_date");
  const planned = firstOf("rate_confirmation", "delivery_date");
  if (pickup && delivered) {
    const p = parseDate(pickup.value);
    const d = parseDate(delivered.value);
    if (Number.isFinite(p) && Number.isFinite(d)) {
      add({
        id: "dates",
        label: "Dates",
        headline: "POD date is before the pickup date",
        values: [
          { source: `Picked up (${src(pickup.doc)})`, value: pickup.value },
          { source: "Delivered (POD)", value: delivered.value }
        ],
        action: "Confirm this POD belongs to this load. If it does, one of the dates is wrong.",
        status: d >= p ? "pass" : "fail",
        detail:
          d >= p
            ? `Picked up ${pickup.value}, delivered ${delivered.value}.`
            : `The POD says delivered ${delivered.value}, before the pickup on ${pickup.value}. One of the dates is wrong, or the POD belongs to another load.`,
        evidence: [...ev([pickup], "pickup_date"), ...ev([delivered], "delivery_date")]
      });
    }
  }
  // Rule 9b: on time against the rate con's delivery date (a carrier KPI).
  if (planned && delivered) {
    const plan = parseDate(planned.value);
    const d = parseDate(delivered.value);
    if (Number.isFinite(plan) && Number.isFinite(d) && d > plan) {
      const late = Math.round((d - plan) / 86_400_000);
      add({
        id: "on-time",
        label: "On time",
        headline: `Delivered ${late} day${late > 1 ? "s" : ""} late`,
        values: [
          { source: "Due (Rate con)", value: planned.value },
          { source: "Delivered (POD)", value: delivered.value }
        ],
        action: "Log it on the carrier scorecard. Check whether the receiver charged a late fee.",
        status: "review",
        detail: `Delivered ${delivered.value}, ${late} day${late > 1 ? "s" : ""} after the rate con date of ${planned.value}. Log it on the carrier scorecard.`,
        evidence: [...ev([planned], "delivery_date"), ...ev([delivered], "delivery_date")]
      });
    }
  }

  // Rule 10: the POD is signed and clean.
  const pod = docs.find((d) => d.docType === "proof_of_delivery");
  if (pod) {
    const sig = verifiedValues([pod], "receiver_signature")[0];
    add({
      id: "pod-signed",
      label: "POD signed",
      headline: "POD isn't signed",
      values: [{ source: "POD", value: "No receiver name or signature" }],
      action: "Get a signed POD from the carrier before closing the load or paying the invoice.",
      status: sig ? "pass" : "fail",
      detail: sig ? `Signed by ${sig.value}.` : `No verified receiver signature on ${pod.name}.`,
      evidence: sig ? ev([sig], "receiver_signature") : []
    });
    const exc = verifiedValues([pod], "delivery_exceptions")[0];
    const clean = !exc || /^(none|no|n\/a|na|clean|no exceptions?)\.?$/i.test(exc.value.trim());
    add({
      id: "pod-exceptions",
      label: "No damage or shortage",
      headline: "Damage or shortage noted at delivery",
      values: exc ? [{ source: "POD", value: exc.value }] : [],
      action: "Open an OS&D claim with the carrier now. Claims have deadlines. Save photos from the receiver.",
      status: clean ? "pass" : "fail",
      detail: clean ? "No shortage, damage, or overage noted." : `Exception noted: "${exc!.value}". Open an OS&D claim.`,
      evidence: exc ? ev([exc], "delivery_exceptions") : []
    });
  }

  // Air waybill rules.
  for (const doc of docs.filter((d) => d.docType === "air_waybill")) {
    const awb = verifiedValues([doc], "awb_number")[0];
    if (!awb) continue;
    const res = awbCheck(awb.value);
    add({
      id: `awb-number-${doc.name}`,
      label: "Air waybill number",
      headline: "Air waybill number isn't valid",
      values: [{ source: "Air waybill", value: `${awb.value} (${res.reason})` }],
      action: "Usually a typo. Get the right AWB number from the forwarder or airline, or tracking and customs filings will fail.",
      status: res.ok ? "pass" : "fail",
      detail: res.ok ? `${awb.value} passes the IATA check digit test.` : `${awb.value} ${res.reason}.`,
      evidence: ev([awb], "awb_number")
    });
  }

  // Hazmat rules. Every hazmat line must follow the ISHP order in 49 CFR 172.202:
  // ID number, proper shipping name, hazard class, packing group.
  const haz = docs.flatMap((d) => (d.hazmatItems ?? []).map((h) => ({ ...h, doc: d })));
  const hazOk = haz.filter((h) => h.verified);
  const signals = docs.flatMap((d) => (d.hazmatSignals ?? []).map((s) => ({ doc: d, word: s })));

  // H1: hazmat words on the paperwork, but no hazmat description anywhere.
  if (signals.length && !hazOk.length) {
    const words = [...new Set(signals.map((x) => x.word))];
    add({
      id: "hazmat-undeclared",
      label: "Hazmat declared",
      headline: "Batteries or hazmat mentioned, but no hazmat description",
      values: [...new Set(signals.map((x) => src(x.doc)))].map((source) => ({
        source,
        value: signals.filter((x) => src(x.doc) === source).map((x) => `"${x.word}"`).join(", ")
      })),
      action:
        `Ask the shipper if this is excepted (small lithium batteries can be, under 49 CFR 173.185(c)). If it's not excepted, it needs the full hazmat description ${isAir ? "and a dangerous goods declaration before it's tendered to the airline" : "on the shipping paper before pickup"}.`,
      status: "review",
      detail: `Found ${words.join(", ")} on the documents, but no UN number line.`,
      evidence: []
    });
  }

  for (const h of hazOk) {
    const un = h.un_number.replace(/\s/g, "").toUpperCase();
    const problems: string[] = [];
    if (!/^(UN|NA)\d{4}$/.test(un)) problems.push(`ID number "${h.un_number}" should be UN or NA plus 4 digits`);
    if (!h.shipping_name) problems.push("proper shipping name is missing");
    if (!h.hazard_class) problems.push("hazard class is missing");
    // Order check: ID number, then shipping name, then class, as printed on the line.
    const q = h.quote.toLowerCase();
    const at = (s: string) => (s ? q.indexOf(s.toLowerCase().slice(0, 12)) : -1);
    const iUn = q.search(/\b(un|na)\s?\d{4}/);
    const iName = at(h.shipping_name);
    const iClass = h.hazard_class ? q.indexOf(h.hazard_class.toLowerCase(), Math.max(iName, 0)) : -1;
    if (iUn >= 0 && iName >= 0 && iUn > iName) problems.push("shipping name comes before the UN number");
    if (iName >= 0 && iClass >= 0 && iClass < iName) problems.push("hazard class comes before the shipping name");
    const lith = LITHIUM[un];
    if (lith && !lith.name.test(h.shipping_name)) problems.push(`${un} must be described as "${lith.text}"`);
    if (lith && h.hazard_class && !/^9\b/.test(h.hazard_class.replace(/class\s*/i, "").trim()))
      problems.push(`${un} is Class 9, not "${h.hazard_class}"`);
    add({
      id: `hazmat-line-${h.doc.name}-${un}`,
      label: "Hazmat description",
      headline:
        problems.length === 1
          ? `${un} line: ${problems[0]}`
          : `${un} line has ${problems.length} problems: ${problems.join("; ")}`,
      values: [{ source: `${src(h.doc)} prints`, value: h.quote.replace(/\s{2,}/g, "  ") }],
      action: "Have the shipper correct the shipping paper before pickup. Shipping description errors are one of the most cited hazmat violations.",
      status: problems.length ? "fail" : "pass",
      detail: problems.length ? problems.join("; ") + "." : `${h.quote} is complete and in order.`,
      evidence: [{ doc: h.doc.name, field: "Hazmat line", quote: h.quote }]
    });
    if (!h.packing_group && !lith) {
      add({
        id: `hazmat-pg-${h.doc.name}-${un}`,
        label: "Packing group",
        headline: `No packing group on ${un}`,
        values: [{ source: src(h.doc), value: h.quote }],
        action: "Check the Hazardous Materials Table (49 CFR 172.101). If it assigns a packing group to this entry, it has to be on the shipping paper.",
        status: "review",
        detail: "Packing group is required when the table assigns one.",
        evidence: []
      });
    }
  }

  // H2: an emergency response phone number must be on the shipping paper.
  if (hazOk.length) {
    const phone = verifiedValues(docs, "emergency_phone")[0];
    add({
      id: "hazmat-phone",
      label: "Emergency response phone",
      headline: "No emergency response phone number",
      values: [{ source: "Checked", value: docs.map((d) => src(d)).join(", ") }],
      action: "The shipper must add a 24 hour emergency response number (49 CFR 172.201) before the driver leaves.",
      status: phone ? "pass" : "fail",
      detail: phone ? `Emergency phone ${phone.value}.` : "Hazmat is on board but no emergency response number was found.",
      evidence: phone ? ev([phone], "emergency_phone") : []
    });
  }

  // H3: the same UN numbers on every document that lists hazmat.
  const unsByDoc = docs
    .filter((d) => d.hazmatItems?.some((h) => h.verified))
    .map((d) => ({ doc: d, uns: [...new Set(d.hazmatItems!.filter((h) => h.verified).map((h) => h.un_number.replace(/\s/g, "").toUpperCase()))].sort() }));
  if (unsByDoc.length >= 2) {
    const same = unsByDoc.every((x) => x.uns.join() === unsByDoc[0].uns.join());
    add({
      id: "hazmat-match",
      label: "Hazmat matches across documents",
      headline: "Hazmat lines don't match between documents",
      values: unsByDoc.map((x) => ({ source: src(x.doc), value: x.uns.join(", ") })),
      action: "Find out what's really on the truck or plane. The documents must describe the same hazmat.",
      status: same ? "pass" : "fail",
      detail: unsByDoc.map((x) => `${x.doc.name}: ${x.uns.join(", ")}`).join("; "),
      evidence: []
    });
  }

  // H4: hazmat by air.
  if (isAir && hazOk.length) {
    if (!typesPresent.has("dg_declaration")) {
      add({
        id: "air-dgd",
        label: "DG declaration",
        headline: "No Shipper's Declaration for Dangerous Goods",
        values: [{ source: "Hazmat on board", value: [...new Set(hazOk.map((h) => h.un_number))].join(", ") }],
        action: "Confirm with the forwarder whether a declaration is required. Most hazmat by air needs one; some small lithium batteries in equipment are excepted.",
        status: "review",
        detail: "Hazmat by air without a DG declaration uploaded.",
        evidence: []
      });
    }
    if (hazOk.some((h) => h.un_number.replace(/\s/g, "").toUpperCase() === "UN3480")) {
      add({
        id: "air-3480",
        label: "Aircraft type",
        headline: "Lithium ion batteries by themselves (UN3480) can't fly on passenger aircraft",
        values: [{ source: "Hazmat", value: "UN3480" }],
        action: "Confirm it's booked cargo aircraft only and labeled that way.",
        status: "review",
        detail: "Per the 2022 PHMSA rule, lithium ion cells and batteries shipped by themselves are banned as cargo on passenger aircraft.",
        evidence: []
      });
    }
  }

  // Plan checks: hazmat flag and pickup date on the pickup list.
  if (ctx.hazmat === true && !hazOk.length && paper.length) {
    add({
      id: "plan-hazmat-missing",
      label: "Hazmat on paperwork",
      headline: "Pickup list says hazmat, but the paperwork has no hazmat description",
      values: [{ source: "Plan", value: "Hazmat: Yes" }, { source: "Paperwork", value: "No UN line found" }],
      action: "Get the shipper to add the hazmat description to the BOL before pickup, or correct the pickup list if it isn't hazmat.",
      status: "fail",
      detail: "The plan marks this shipment hazmat but no hazmat line was found on any document.",
      evidence: []
    });
  }
  if (ctx.hazmat === false && hazOk.length) {
    add({
      id: "plan-hazmat-extra",
      label: "Hazmat on plan",
      headline: "Paperwork has hazmat the pickup list doesn't",
      values: [{ source: "Plan", value: "Hazmat: No" }, { source: "Paperwork", value: [...new Set(hazOk.map((h) => h.un_number))].join(", ") }],
      action: "Confirm the carrier knows this is hazmat (driver endorsement, placards) and fix the pickup list.",
      status: "review",
      detail: "Hazmat lines found on a shipment the plan marks as not hazmat.",
      evidence: []
    });
  }
  const planPickup = verifiedValues(docs.filter((d) => d.docType === "pickup_list"), "pickup_date")[0];
  const bolPickup = firstOf("bill_of_lading", "pickup_date");
  if (planPickup && bolPickup) {
    const a = parseDate(planPickup.value);
    const b = parseDate(bolPickup.value);
    if (Number.isFinite(a) && Number.isFinite(b) && a !== b) {
      const days = Math.round((b - a) / 86_400_000);
      add({
        id: "plan-pickup",
        label: "Pickup date",
        headline: `Picked up ${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} ${days > 0 ? "late" : "early"} vs the plan`,
        values: [{ source: "Plan", value: planPickup.value }, { source: "BOL", value: bolPickup.value }],
        action: days > 0 ? "Log it on the carrier scorecard and check that the delivery appointment still works." : "Confirm the early pickup was approved.",
        status: "review",
        detail: `Planned ${planPickup.value}, BOL dated ${bolPickup.value}.`,
        evidence: []
      });
    }
  }

  // Export rules.
  if (isExport) {
    const ci = docs.find((d) => d.docType === "commercial_invoice");
    const lines = ci?.lineItems.filter((l) => l.verified) ?? [];

    // Rule 11: HS codes are 6, 8, or 10 digits.
    const badHs = lines.filter((l) => ![6, 8, 10].includes(l.hs_code.replace(/[^0-9]/g, "").length));
    if (lines.length) {
      add({
        id: "hs-format",
        label: "HS codes",
        headline: `HS code has the wrong number of digits`,
        values: badHs.map((l) => ({
          source: l.description || "Line item",
          value: `${l.hs_code} (${l.hs_code.replace(/[^0-9]/g, "").length} digits)`
        })),
        action: "Get the full 10 digit Schedule B or HTS code from the shipper before anything is filed.",
        status: badHs.length ? "fail" : "pass",
        detail: badHs.length
          ? `Not 6, 8, or 10 digits: ${badHs.map((l) => l.hs_code).join(", ")}.`
          : `${lines.length} line items have valid HS code lengths. Classification itself is not checked.`,
        evidence: lines.map((l) => ({ doc: ci!.name, quote: l.quote }))
      });
    }

    // Rule 12: line items add up to the invoice total.
    const total = ci ? verifiedValues([ci], "total_value_usd")[0] : undefined;
    if (total && lines.length) {
      const sum = Math.round(lines.reduce((s, l) => s + l.value_usd, 0) * 100) / 100;
      const stated = num(total.value);
      const ok = Math.abs(sum - stated) <= settings.totalToleranceUsd;
      add({
        id: "ci-total",
        label: "Invoice total",
        headline: `Invoice total doesn't add up (off by ${money(Math.abs(sum - stated))})`,
        values: [
          { source: "Lines add up to", value: money(sum) },
          { source: "Invoice says", value: money(stated) }
        ],
        action: "Get a corrected commercial invoice. The value declared to customs has to be right.",
        status: ok ? "pass" : "fail",
        detail: ok ? `Lines total ${money(sum)}.` : `Lines total ${money(sum)} but the invoice says ${money(stated)}.`,
        evidence: ev([total], "total_value_usd")
      });
    }

    // Rule 13: EEI is needed when one Schedule B number is over $2,500.
    // Values are added up per HS code, as the regulation counts them.
    const byCode = new Map<string, number>();
    for (const l of lines) {
      const code = l.hs_code.replace(/[^0-9]/g, "");
      byCode.set(code, (byCode.get(code) ?? 0) + l.value_usd);
    }
    const over = [...byCode.entries()].filter(([, v]) => v > settings.eeiThresholdUsd);
    const itn = verifiedValues(docs, "itn")[0];
    const itnOk = itn && /^X\d{14}$/i.test(itn.value.replace(/\s/g, ""));
    const toCanada = foreign.some((c) => ident(c.value) === "canada" || ident(c.value) === "ca");

    if (!lines.length) {
      add({
        id: "eei",
        label: "EEI filing",
        headline: "Couldn't check whether an ITN is needed",
        action: "No line items could be confirmed. Check the invoice values by hand against the $2,500 per HS code rule.",
        status: "review",
        detail: "No verified line items, so the $2,500 per Schedule B test could not run.",
        evidence: []
      });
    } else if (over.length === 0) {
      add({
        id: "eei",
        label: "EEI filing (not needed under $2,500 per code)",
        status: "pass",
        detail: `No HS code is over ${money(settings.eeiThresholdUsd)}, so the low value exemption may apply if no license is needed. Expect "NOEEI 30.37(a)" on the BOL.`,
        evidence: []
      });
    } else if (itnOk) {
      add({
        id: "eei",
        label: "EEI filing (ITN on file)",
        status: "pass",
        detail: `Filing required (${over.map(([c, v]) => `${c} at ${money(v)}`).join(", ")}) and ITN ${itn!.value} is on file.`,
        evidence: ev([itn!], "itn")
      });
    } else {
      add({
        id: "eei",
        label: "EEI filing",
        headline: toCanada
          ? "ITN may be needed (Canada)"
          : itn
            ? "ITN looks wrong"
            : "ITN missing: export filing needed",
        values: [
          ...over.map(([c, v]) => ({ source: `HS ${c}`, value: `${money(v)} (over ${money(settings.eeiThresholdUsd)})` })),
          { source: "ITN", value: itn ? `${itn.value} (should be X plus 14 digits)` : "Not on any document" }
        ],
        action: toCanada
          ? "Ask trade compliance whether the Canada exemption (15 CFR 30.36) applies. If a license is needed, it doesn't."
          : "File the EEI in AES and put the ITN on the BOL before the truck leaves.",
        status: toCanada ? "review" : "fail",
        detail:
          `Filing required: ${over.map(([c, v]) => `HS ${c} at ${money(v)}`).join(", ")} ${over.length > 1 ? "are each" : "is"} over ${money(settings.eeiThresholdUsd)}. ` +
          (itn ? `ITN "${itn.value}" is not in the X plus 14 digits format.` : "No ITN found.") +
          (toCanada ? " Shipments to Canada may be exempt under 30.36 if no license is needed. Confirm with trade compliance." : " Hold until the ITN is on file."),
        evidence: itn ? ev([itn], "itn") : []
      });
    }

    // Rule 14: licenses are a human call. Always say so.
    add({
      id: "license",
      label: "Export license",
      headline: "Export license: confirm with trade compliance",
      action: "This tool doesn't decide licenses. Trade compliance confirms the ECCN and license before release.",
      status: "review",
      detail: "Not checked by this tool. Licenses can change while freight is moving, so trade compliance confirms before release.",
      evidence: []
    });
  }

  const overall: Status = checks.some((c) => c.status === "fail")
    ? "fail"
    : checks.some((c) => c.status === "review")
      ? "review"
      : "pass";
  return { overall, checks, missing };
}
