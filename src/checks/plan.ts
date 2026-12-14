// The pickup list: what was booked. It is the source of truth that documents
// are checked against. No AI in this file: the list is parsed and matched by code.

import type { CheckedDoc, FieldName } from "./types";

export type Stage = "planned" | "picked_up" | "delivered";
export type Mode = "ground" | "air";

export type PlanRow = {
  shipment_id: string;
  mode: Mode;
  status: Stage;
  pickup_date: string;
  bol_number: string;
  po_number: string;
  load_number: string;
  awb_number: string;
  pro_number: string;
  carrier: string;
  shipper: string;
  consignee: string;
  pieces: string;
  weight_lbs: string;
  destination_country: string;
  hazmat: boolean;
};

export const PLAN_COLUMNS = [
  "shipment_id",
  "mode",
  "status",
  "pickup_date",
  "bol_number",
  "po_number",
  "load_number",
  "awb_number",
  "pro_number",
  "carrier",
  "shipper",
  "consignee",
  "pieces",
  "weight_lbs",
  "destination_country",
  "hazmat"
] as const;

// Header names people actually use, mapped to ours.
const HEADER_ALIASES: Record<string, (typeof PLAN_COLUMNS)[number]> = {
  shipment: "shipment_id", shipment_id: "shipment_id", id: "shipment_id", shipment_number: "shipment_id", reference: "shipment_id",
  mode: "mode", transport_mode: "mode",
  status: "status", stage: "status",
  pickup_date: "pickup_date", pickup: "pickup_date", ship_date: "pickup_date", date: "pickup_date",
  bol: "bol_number", bol_number: "bol_number", bol_no: "bol_number", bill_of_lading: "bol_number",
  po: "po_number", po_number: "po_number", po_no: "po_number", purchase_order: "po_number",
  load: "load_number", load_number: "load_number", load_id: "load_number",
  awb: "awb_number", awb_number: "awb_number", air_waybill: "awb_number", mawb: "awb_number",
  pro: "pro_number", pro_number: "pro_number", pro_no: "pro_number",
  carrier: "carrier", carrier_name: "carrier",
  shipper: "shipper", ship_from: "shipper", origin: "shipper",
  consignee: "consignee", ship_to: "consignee", destination: "consignee",
  pieces: "pieces", pallets: "pieces", handling_units: "pieces", packages: "pieces",
  weight: "weight_lbs", weight_lbs: "weight_lbs", lbs: "weight_lbs",
  destination_country: "destination_country", country: "destination_country",
  hazmat: "hazmat", hazardous: "hazmat", hm: "hazmat"
};

const slug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

// Splits CSV text into rows, handling quoted values with commas.
export function splitCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const t = text.replace(/^﻿/, "");
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && t[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

export type ParseResult = { rows: PlanRow[]; problems: string[]; ignoredColumns: string[] };

export function parsePickupList(text: string): ParseResult {
  const table = splitCsv(text);
  const problems: string[] = [];
  if (table.length < 2) return { rows: [], problems: ["The file has no shipment rows."], ignoredColumns: [] };

  const headers = table[0].map((h) => HEADER_ALIASES[slug(h)]);
  const ignoredColumns = table[0].filter((_, i) => !headers[i]).map((h) => h.trim()).filter(Boolean);
  if (!headers.includes("shipment_id")) {
    return { rows: [], problems: ["Add a shipment_id column. Every row needs its own ID."], ignoredColumns };
  }

  const seen = new Set<string>();
  const rows: PlanRow[] = [];
  table.slice(1).forEach((cells, n) => {
    const get = (col: (typeof PLAN_COLUMNS)[number]) => {
      const i = headers.indexOf(col);
      return i >= 0 ? (cells[i] ?? "").trim() : "";
    };
    const id = get("shipment_id");
    const line = n + 2;
    if (!id) {
      problems.push(`Row ${line} has no shipment_id, so it was skipped.`);
      return;
    }
    if (seen.has(id)) {
      problems.push(`Row ${line}: shipment_id ${id} appears twice. Only the first row was kept.`);
      return;
    }
    seen.add(id);
    const mode = /air/i.test(get("mode")) ? "air" : "ground";
    const s = slug(get("status"));
    const status: Stage = s.startsWith("deliver") ? "delivered" : s.startsWith("pick") || s.includes("transit") ? "picked_up" : "planned";
    rows.push({
      shipment_id: id,
      mode,
      status,
      pickup_date: get("pickup_date"),
      bol_number: get("bol_number"),
      po_number: get("po_number"),
      load_number: get("load_number"),
      awb_number: get("awb_number"),
      pro_number: get("pro_number"),
      carrier: get("carrier"),
      shipper: get("shipper"),
      consignee: get("consignee"),
      pieces: get("pieces"),
      weight_lbs: get("weight_lbs"),
      destination_country: get("destination_country"),
      hazmat: /^(y|yes|true|1|x)$/i.test(get("hazmat"))
    });
  });
  return { rows, problems, ignoredColumns };
}

// The plan row becomes a "document" whose values are all trusted,
// so every existing cross-match rule compares paperwork against the plan.
const PLAN_FIELDS: FieldName[] = [
  "bol_number", "po_number", "load_number", "awb_number", "pro_number", "carrier", "shipper",
  "consignee", "pieces", "weight_lbs", "destination_country", "pickup_date"
];

export function planToDoc(row: PlanRow): CheckedDoc {
  return {
    name: "Pickup list",
    docType: "pickup_list",
    fields: PLAN_FIELDS.filter((f) => (row as Record<string, unknown>)[f]).map((f) => {
      const value = String((row as Record<string, unknown>)[f]);
      const shown = f === "weight_lbs" && !/lb|kg/i.test(value) ? `${value} lbs` : value;
      return { name: f, value: shown, quote: `Pickup list, ${row.shipment_id}: ${shown}`, verified: true };
    }),
    lineItems: []
  };
}

// Which shipment does a document belong to? Code compares the document's
// verified reference numbers to the pickup list. The strongest match wins.
const ident = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const MATCH_WEIGHTS: [FieldName, keyof PlanRow, number][] = [
  ["bol_number", "bol_number", 3],
  ["awb_number", "awb_number", 3],
  ["load_number", "load_number", 2],
  ["pro_number", "pro_number", 2],
  ["po_number", "po_number", 2]
];

export type Match = { shipmentId: string | null; matchedOn: string[]; reason?: string };

export function matchShipment(doc: CheckedDoc, plans: PlanRow[]): Match {
  const scores = plans.map((p) => {
    const on: string[] = [];
    let score = 0;
    for (const [field, col, weight] of MATCH_WEIGHTS) {
      const planVal = ident(String(p[col] ?? ""));
      if (!planVal) continue;
      const hit = doc.fields.some((f) => f.name === field && f.verified && ident(f.value) === planVal);
      if (hit) {
        score += weight;
        on.push(`${field.replace("_number", "").toUpperCase()} ${p[col]}`);
      }
    }
    return { id: p.shipment_id, score, on };
  });
  const best = Math.max(0, ...scores.map((s) => s.score));
  if (best === 0) return { shipmentId: null, matchedOn: [], reason: "No BOL, AWB, load, Pro, or PO number on it matches the pickup list." };
  const top = scores.filter((s) => s.score === best);
  if (top.length > 1) {
    return { shipmentId: null, matchedOn: [], reason: `It matches ${top.map((t) => t.id).join(" and ")} equally. Pick the right one.` };
  }
  return { shipmentId: top[0].id, matchedOn: top[0].on };
}

// The reference numbers a document carries, for the Unassigned list.
export function refsOf(doc: CheckedDoc): string {
  const refs = doc.fields
    .filter((f) => f.verified && ["bol_number", "awb_number", "load_number", "pro_number", "po_number"].includes(f.name))
    .map((f) => `${f.name.replace("_number", "").toUpperCase()} ${f.value}`);
  return [...new Set(refs)].join(", ") || "No reference numbers found";
}

export const SAMPLE_PICKUP_LIST = `shipment_id,mode,status,pickup_date,bol_number,po_number,load_number,awb_number,carrier,shipper,consignee,pieces,weight_lbs,destination_country,hazmat
SHP-1001,ground,delivered,12/15/2026,DH-70215,4500-2210,L-80931,,Lone Star Demo Freight,Demo Hardware Co.,Edge Site PHX-01 LLC,12,7420,USA,N
SHP-1002,ground,delivered,12/16/2026,DH-70340,4500-2305,L-81077,,Lone Star Demo Freight,Demo Hardware Co.,Edge Site ATL-03 LLC,6,3150,USA,N
SHP-1003,ground,planned,12/17/2026,DH-70488,4500-2412,L-81190,,Lone Star Demo Freight,Demo Hardware Co.,Demo Edge CA Ltd.,10,2640,Canada,N
SHP-1004,ground,planned,12/17/2026,DH-70555,4500-2588,L-81302,,Lone Star Demo Freight,Demo Hardware Co.,Edge Site DEN-02 LLC,11,6350,USA,Y
SHP-1005,air,delivered,12/19/2026,,,,176-12345678,Demo Air Cargo,Demo Hardware Co.,Edge Site SEA-01 LLC,3,640,USA,N
SHP-1006,ground,planned,12/18/2026,DH-70601,4500-2650,L-81355,,Lone Star Demo Freight,Demo Hardware Co.,Edge Site DFW-04 LLC,8,5100,USA,N
`;

export const TEMPLATE_PICKUP_LIST = `${PLAN_COLUMNS.join(",")}\n`;
