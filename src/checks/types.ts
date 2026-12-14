// Shared shapes. No AI and no logic in this file.

export const DOC_TYPES = [
  "bill_of_lading",
  "rate_confirmation",
  "proof_of_delivery",
  "commercial_invoice",
  "packing_list",
  "aes_confirmation",
  "air_waybill",
  "hazmat_shipping_paper",
  "dg_declaration",
  "pickup_list",
  "other"
] as const;
export type DocType = (typeof DOC_TYPES)[number];

export const DOC_LABELS: Record<DocType, string> = {
  bill_of_lading: "Bill of lading",
  rate_confirmation: "Rate confirmation",
  proof_of_delivery: "Proof of delivery",
  commercial_invoice: "Commercial invoice",
  packing_list: "Packing list",
  aes_confirmation: "AES filing confirmation",
  air_waybill: "Air waybill",
  hazmat_shipping_paper: "Hazmat shipping paper",
  dg_declaration: "Shipper's Declaration for Dangerous Goods",
  pickup_list: "Pickup list",
  other: "Other"
};

export const FIELD_NAMES = [
  "bol_number",
  "pro_number",
  "po_number",
  "load_number",
  "shipper",
  "consignee",
  "carrier",
  "origin",
  "destination",
  "destination_country",
  "pickup_date",
  "delivery_date",
  "pieces",
  "weight_lbs",
  "receiver_signature",
  "delivery_exceptions",
  "incoterm",
  "itn",
  "total_value_usd",
  "awb_number",
  "emergency_phone"
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

export const FIELD_LABELS: Record<FieldName, string> = {
  bol_number: "BOL number",
  pro_number: "Pro number",
  po_number: "PO number",
  load_number: "Load number",
  shipper: "Shipper",
  consignee: "Consignee",
  carrier: "Carrier",
  origin: "Origin",
  destination: "Destination",
  destination_country: "Destination country",
  pickup_date: "Pickup date",
  delivery_date: "Delivery date",
  pieces: "Pieces",
  weight_lbs: "Weight (lbs)",
  receiver_signature: "Receiver signature",
  delivery_exceptions: "Delivery exceptions",
  incoterm: "Incoterm",
  itn: "ITN",
  total_value_usd: "Total value (USD)",
  awb_number: "Air waybill number",
  emergency_phone: "Emergency response phone"
};

// One hazardous material line, like "UN3481, Lithium ion batteries contained in equipment, 9, II".
export type HazmatItem = {
  un_number: string;
  shipping_name: string;
  hazard_class: string;
  packing_group: string;
  quote: string;
};

// What the AI returns for one document.
export type Extraction = {
  docType: DocType;
  fields: { name: FieldName; value: string; quote: string }[];
  lineItems: { hs_code: string; description: string; value_usd: number; quote: string }[];
  hazmatItems?: HazmatItem[];
};

// After code checks the AI's answer against the document text.
export type CheckedField = {
  name: FieldName;
  value: string;
  quote: string;
  verified: boolean;
  reason?: string;
};

export type CheckedLineItem = {
  hs_code: string;
  description: string;
  value_usd: number;
  quote: string;
  verified: boolean;
};

export type CheckedHazmatItem = HazmatItem & { verified: boolean };

export type CheckedDoc = {
  name: string;
  docType: DocType;
  fields: CheckedField[];
  lineItems: CheckedLineItem[];
  hazmatItems?: CheckedHazmatItem[];
  // Words found by code (not AI) that suggest hazmat, like "lithium" or "UN3481".
  hazmatSignals?: string[];
};

export type Status = "pass" | "fail" | "review";

export type Evidence = { doc: string; field?: string; quote: string };

// One value shown side by side with the others, like "BOL: 4500-2210".
export type ShownValue = { source: string; value: string };

export type CheckResult = {
  id: string;
  // Short name, used in the "Passed" list. Example: "PO number".
  label: string;
  status: Status;
  // Plain headline when something is wrong. Example: "PO number doesn't match".
  headline: string;
  // The values to compare, side by side.
  values: ShownValue[];
  // What the person should do next.
  action?: string;
  // Longer explanation, used when someone asks about the check in chat.
  detail: string;
  // The exact lines from each document, shown when someone asks where it came from.
  evidence: Evidence[];
};
