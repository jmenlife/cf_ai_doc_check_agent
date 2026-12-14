import { describe, expect, it } from "vitest";
import { matchShipment, parsePickupList, planToDoc, SAMPLE_PICKUP_LIST, splitCsv } from "../src/checks/plan";
import { runRules } from "../src/checks/rules";
import type { CheckedDoc, DocType, FieldName } from "../src/checks/types";

const doc = (name: string, docType: DocType, fields: [FieldName, string][]): CheckedDoc => ({
  name,
  docType,
  lineItems: [],
  fields: fields.map(([n, v]) => ({ name: n, value: v, quote: `${n}: ${v}`, verified: true }))
});

describe("pickup list CSV", () => {
  it("parses the sample list", () => {
    const r = parsePickupList(SAMPLE_PICKUP_LIST);
    expect(r.problems).toEqual([]);
    expect(r.rows).toHaveLength(6);
    const d = r.rows.find((x) => x.shipment_id === "SHP-1004")!;
    expect(d.hazmat).toBe(true);
    expect(d.status).toBe("planned");
    expect(r.rows.find((x) => x.shipment_id === "SHP-1005")!.mode).toBe("air");
  });

  it("handles quoted commas, other header names, and messy rows", () => {
    const csv = 'Shipment ID,BOL,Weight,Status,Consignee\nA1,DH-1,"7,420",In transit,"Edge Site, LLC"\n,DH-2,100,planned,x\nA1,DH-3,1,planned,y\n';
    const r = parsePickupList(csv);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ shipment_id: "A1", bol_number: "DH-1", weight_lbs: "7,420", status: "picked_up", consignee: "Edge Site, LLC" });
    expect(r.problems.join(" ")).toContain("Row 3 has no shipment_id");
    expect(r.problems.join(" ")).toContain("appears twice");
  });

  it("refuses a file with no shipment_id column", () => {
    expect(parsePickupList("bol,po\nDH-1,45\n").problems[0]).toContain("shipment_id");
  });

  it("splits CSV with escaped quotes and Windows line endings", () => {
    expect(splitCsv('a,"b ""x""",c\r\n1,2,3\r\n')).toEqual([["a", 'b "x"', "c"], ["1", "2", "3"]]);
  });
});

describe("matching documents to shipments", () => {
  const plans = parsePickupList(SAMPLE_PICKUP_LIST).rows;

  it("matches by BOL number, ignoring dashes and case", () => {
    expect(matchShipment(doc("bol", "bill_of_lading", [["bol_number", "dh70215"]]), plans).shipmentId).toBe("SHP-1001");
  });

  it("matches a rate con by load number and an AWB by its number", () => {
    expect(matchShipment(doc("rc", "rate_confirmation", [["load_number", "L-81077"]]), plans).shipmentId).toBe("SHP-1002");
    expect(matchShipment(doc("awb", "air_waybill", [["awb_number", "176-12345678"]]), plans).shipmentId).toBe("SHP-1005");
  });

  it("matches a packing list by PO only", () => {
    expect(matchShipment(doc("pl", "packing_list", [["po_number", "4500-2588"]]), plans).shipmentId).toBe("SHP-1004");
  });

  it("leaves a document with no matching numbers unassigned", () => {
    const m = matchShipment(doc("x", "bill_of_lading", [["bol_number", "ZZ-999"]]), plans);
    expect(m.shipmentId).toBeNull();
    expect(m.reason).toContain("No BOL");
  });

  it("never matches on an unverified value", () => {
    const d = doc("bol", "bill_of_lading", [["bol_number", "DH-70215"]]);
    d.fields[0].verified = false;
    expect(matchShipment(d, plans).shipmentId).toBeNull();
  });

  it("asks a person when two shipments tie", () => {
    const tie = parsePickupList("shipment_id,po_number\nA,4500-1\nB,4500-1\n").rows;
    const m = matchShipment(doc("pl", "packing_list", [["po_number", "4500-1"]]), tie);
    expect(m.shipmentId).toBeNull();
    expect(m.reason).toContain("A and B");
  });
});

describe("rules with the pickup list", () => {
  const plans = parsePickupList(SAMPLE_PICKUP_LIST).rows;
  const plan = (id: string) => planToDoc(plans.find((p) => p.shipment_id === id)!);
  const status = (r: ReturnType<typeof runRules>, id: string) => r.checks.find((c) => c.id === id)?.status;

  it("compares paperwork to the plan, plan first", () => {
    const r = runRules([plan("SHP-1001"), doc("bol", "bill_of_lading", [["po_number", "4500-2201"], ["bol_number", "DH-70215"]])]);
    const po = r.checks.find((c) => c.id === "match-po_number")!;
    expect(po.status).toBe("fail");
    expect(po.values[0]).toEqual({ source: "Plan", value: "4500-2210" });
  });

  it("does not ask for a POD before delivery", () => {
    const r = runRules(
      [plan("SHP-1003"), doc("bol", "bill_of_lading", [["bol_number", "DH-70488"]]), doc("rc", "rate_confirmation", [["load_number", "L-81190"]])],
      undefined,
      { stage: "planned", mode: "ground" }
    );
    expect(r.missing).not.toContain("proof_of_delivery");
  });

  it("fails a missing POD once the plan says delivered", () => {
    const r = runRules(
      [plan("SHP-1001"), doc("bol", "bill_of_lading", [["bol_number", "DH-70215"]]), doc("rc", "rate_confirmation", [["load_number", "L-80931"]])],
      undefined,
      { stage: "delivered", mode: "ground" }
    );
    expect(status(r, "required-docs")).toBe("fail");
    expect(r.missing).toEqual(["proof_of_delivery"]);
  });

  it("fails when the plan says hazmat but the paperwork has none", () => {
    const r = runRules([plan("SHP-1004"), doc("bol", "bill_of_lading", [["bol_number", "DH-70555"]])], undefined, { hazmat: true, stage: "planned" });
    expect(status(r, "plan-hazmat-missing")).toBe("fail");
  });

  it("flags a pickup a day late vs the plan", () => {
    const r = runRules([plan("SHP-1004"), doc("bol", "bill_of_lading", [["pickup_date", "12/18/2026"]])], undefined, { stage: "planned" });
    const c = r.checks.find((x) => x.id === "plan-pickup")!;
    expect(c.status).toBe("review");
    expect(c.headline).toContain("1 day late");
  });

  it("uses the air document set from the plan", () => {
    const r = runRules([plan("SHP-1005"), doc("awb", "air_waybill", [["awb_number", "176-12345675"]])], undefined, { stage: "planned", mode: "air" });
    expect(r.missing).toEqual([]);
  });
});
