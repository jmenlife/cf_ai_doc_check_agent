import { describe, expect, it } from "vitest";
import { cleanExtraction, typeFromTitle } from "../src/checks/extract";
import { awbCheck, runRules } from "../src/checks/rules";
import { formatSummary } from "../src/checks/summary";
import { SAMPLES } from "../src/checks/samples";
import type { DocType, Extraction, FieldName } from "../src/checks/types";
import { crossCheckReads, quoteInDocument, valueInQuote, verifyExtraction } from "../src/checks/verify";

// Builds a fake AI answer. For each field we give the value and the
// line of the document it came from, like the real model must.
function fake(text: string, docType: DocType, fields: [FieldName, string][], lines: Extraction["lineItems"] = []): Extraction {
  const rows = text.split("\n");
  return {
    docType,
    fields: fields.map(([name, value]) => ({
      name,
      value,
      quote: rows.find((r) => valueInQuote(value, r)) ?? "NOT FOUND"
    })),
    lineItems: lines
  };
}

const sample = (id: string) => SAMPLES.find((s) => s.id === id)!;
const status = (r: ReturnType<typeof runRules>, id: string) => r.checks.find((c) => c.id === id)?.status;

function domestic(id: string, rateWeight: string, podPieces: string, podWeight: string, exc: string) {
  const [bol, rc, pod] = sample(id).docs;
  const bolNo = id === "clean" ? "DH-55120" : "DH-55188";
  return [
    verifyExtraction(bol.name, bol.text, fake(bol.text, "bill_of_lading", [
      ["bol_number", bolNo], ["po_number", "4500-1187"], ["shipper", "Demo Hardware Co."],
      ["consignee", "Edge Site DFW-02 LLC"], ["carrier", "Lone Star Demo Freight"],
      ["pieces", "18"], ["weight_lbs", "9,840"], ["pickup_date", "12/01/2026"]
    ])),
    verifyExtraction(rc.name, rc.text, fake(rc.text, "rate_confirmation", [
      ["load_number", id === "clean" ? "L-77310" : "L-77344"], ["po_number", "4500-1187"],
      ["carrier", "Lone Star Demo Freight"], ["weight_lbs", rateWeight], ["pieces", "18"]
    ])),
    verifyExtraction(pod.name, pod.text, fake(pod.text, "proof_of_delivery", [
      ["bol_number", bolNo], ["consignee", "Edge Site DFW-02 LLC"], ["delivery_date", "12/04/2026"],
      ["pieces", podPieces], ["weight_lbs", podWeight], ["delivery_exceptions", exc], ["receiver_signature", "R. Alvarez"]
    ]))
  ];
}

describe("sample shipments", () => {
  it("clean domestic load passes", () => {
    const r = runRules(domestic("clean", "9,840", "18", "9,840", "None"));
    expect(r.checks.filter((c) => c.status !== "pass")).toEqual([]);
    expect(r.overall).toBe("pass");
  });

  it("short and damaged delivery fails on the right checks", () => {
    const r = runRules(domestic("problems", "10,450", "17", "9,310", "1 pallet short, 1 crate damaged (forks through side)"));
    expect(r.overall).toBe("fail");
    expect(status(r, "match-pieces")).toBe("fail");
    expect(status(r, "match-weight")).toBe("fail");
    expect(status(r, "pod-exceptions")).toBe("fail");
    expect(status(r, "match-bol_number")).toBe("pass");
  });

  it("export to Mexico fails without an ITN and flags the license for review", () => {
    const [bol, rc, ci, pl] = sample("export").docs;
    const line = (hs: string, v: number) => ({
      hs_code: hs, description: "", value_usd: v, quote: ci.text.split("\n").find((r) => r.startsWith(hs))!
    });
    const docs = [
      verifyExtraction(bol.name, bol.text, fake(bol.text, "bill_of_lading", [
        ["bol_number", "DH-60411"], ["po_number", "4500-1302"], ["shipper", "Demo Hardware Co."],
        ["consignee", "Demo Edge MX S. de R.L. de C.V."], ["pieces", "6"], ["weight_lbs", "1,480"]
      ])),
      verifyExtraction(rc.name, rc.text, fake(rc.text, "rate_confirmation", [
        ["load_number", "L-80022"], ["carrier", "Lone Star Demo Freight"], ["pieces", "6"], ["weight_lbs", "1,480"]
      ])),
      verifyExtraction(ci.name, ci.text, fake(ci.text, "commercial_invoice", [
        ["destination_country", "Mexico"], ["incoterm", "DAP"], ["total_value_usd", "$40,050.00"], ["po_number", "4500-1302"]
      ], [line("8471.50.0150", 36800), line("8544.42.9090", 1150), line("8504.40.9580", 2100)])),
      verifyExtraction(pl.name, pl.text, fake(pl.text, "packing_list", [["pieces", "6"], ["weight_lbs", "1,480"]]))
    ];
    const r = runRules(docs);
    expect(r.overall).toBe("fail");
    expect(status(r, "required-docs")).toBe("review"); // no POD yet: expected before delivery
    expect(status(r, "eei")).toBe("fail");
    expect(status(r, "ci-total")).toBe("pass");
    expect(status(r, "hs-format")).toBe("pass");
    expect(status(r, "license")).toBe("review");
    expect(r.checks.find((c) => c.id === "eei")!.detail).toContain("847150");
  });
});

describe("hallucination guard", () => {
  const bol = SAMPLES[0].docs[0];

  it("rejects a value the document does not contain", () => {
    const doc = verifyExtraction(bol.name, bol.text, {
      docType: "bill_of_lading",
      fields: [{ name: "weight_lbs", value: "12,000", quote: "Total Weight: 12,000 lbs" }],
      lineItems: []
    });
    expect(doc.fields[0].verified).toBe(false);
  });

  it("rejects a real quote paired with a made up value", () => {
    const doc = verifyExtraction(bol.name, bol.text, {
      docType: "bill_of_lading",
      fields: [{ name: "weight_lbs", value: "9,480", quote: "Total Weight: 9,840 lbs" }],
      lineItems: []
    });
    expect(doc.fields[0].verified).toBe(false);
  });

  it("accepts a correct value with different number formatting", () => {
    const doc = verifyExtraction(bol.name, bol.text, {
      docType: "bill_of_lading",
      fields: [{ name: "weight_lbs", value: "9840", quote: "Total  Weight:  9,840 lbs" }],
      lineItems: []
    });
    expect(doc.fields[0].verified).toBe(true);
  });

  it("keeps unverified values out of the rules and sends them to review", () => {
    const docs = domestic("clean", "9,840", "18", "9,840", "None");
    docs[2].fields.push({ name: "pieces", value: "20", quote: "Pieces received: 20", verified: false, reason: "The quoted text is not in the document." });
    const r = runRules(docs);
    expect(status(r, "match-pieces")).toBe("pass");
    expect(r.overall).toBe("review");
  });

  it("finds a table value when the AI glues the header onto the row", () => {
    const text = "| CUSTOMER ORDER NUMBER | # PKGS | WEIGHT |\n|---|---|---|\n| 3005395012 | 6 | 180 |\n| 9810214774 | 2 | 60 |";
    const doc = verifyExtraction("bol", text, {
      docType: "bill_of_lading",
      fields: [{ name: "po_number", value: "3005395012", quote: "CUSTOMER ORDER NUMBER # PKGS WEIGHT 3005395012 6 180" }],
      lineItems: []
    });
    expect(doc.fields[0].verified).toBe(true);
    expect(doc.fields[0].quote).toBe("| 3005395012 | 6 | 180 |");
  });

  it("still rejects a value that is nowhere in the document", () => {
    const doc = verifyExtraction("bol", "Weight: 2,900", {
      docType: "bill_of_lading",
      fields: [{ name: "weight_lbs", value: "2,980", quote: "GRAND TOTAL ... 2,980" }],
      lineItems: []
    });
    expect(doc.fields[0].verified).toBe(false);
  });

  it("does not match a number inside a longer number", () => {
    expect(valueInQuote("18", "Customer PO: 4500-1187")).toBe(false);
    expect(valueInQuote("18", "Pieces: 18")).toBe(true);
    expect(valueInQuote("$36,800.00", "8471.50.0150   Rack servers   2   $36,800.00")).toBe(true);
  });

  it("accepts fields keyed by name and common label names", () => {
    const ex = cleanExtraction(JSON.stringify({
      document_type: "x", type: "BOL",
      fields: { "BOL Number": { value: "DH-55120", quote: "BOL Number: DH-55120" }, weight: "9,840" }
    }));
    expect(ex.docType).toBe("bill_of_lading");
    expect(ex.fields).toEqual([
      { name: "bol_number", value: "DH-55120", quote: "BOL Number: DH-55120" },
      { name: "weight_lbs", value: "9,840", quote: "9,840" }
    ]);
  });

  it("accepts a quote shortened with ... only when every piece is in order", () => {
    const doc = "GRAND TOTAL 61 2,900\nCARRIER 2 PLT 20,000";
    expect(quoteInDocument("GRAND TOTAL ... 2,900", doc)).toBe(true);
    expect(quoteInDocument("GRAND TOTAL ... 2,980", doc)).toBe(false);
    expect(quoteInDocument("2,900 ... GRAND TOTAL", doc)).toBe(false);
  });

  it("fails a document that shows two different weights", () => {
    const text = "BOL 3411000\nGRAND TOTAL 61 2,900\n2 PLT 200 CTN 20,000";
    const doc = verifyExtraction("bol.png", text, {
      docType: "bill_of_lading",
      fields: [
        { name: "weight_lbs", value: "2,900", quote: "GRAND TOTAL 61 2,900" },
        { name: "weight_lbs", value: "20,000", quote: "2 PLT 200 CTN 20,000" }
      ],
      lineItems: []
    });
    const r = runRules([doc]);
    expect(r.checks.find((c) => c.id === "self-bol.png-weight_lbs")?.status).toBe("fail");
  });

  it("double keying rejects a number only one photo read saw", () => {
    const firstRead = "GRAND TOTAL 61 2,980\n2 PLT 200 CTN 20,000\nBill of Lading Number: 3411000";
    const secondRead = "GRAND TOTAL 61 2,900\n2 PLT 200 CTN 20,000\nBill of Lading Number: 3411000";
    const doc = crossCheckReads(
      verifyExtraction("bol.png", firstRead, {
        docType: "bill_of_lading",
        fields: [
          { name: "weight_lbs", value: "2,980", quote: "GRAND TOTAL 61 2,980" },
          { name: "weight_lbs", value: "20,000", quote: "2 PLT 200 CTN 20,000" },
          { name: "bol_number", value: "3411000", quote: "Bill of Lading Number: 3411000" }
        ],
        lineItems: []
      }),
      secondRead
    );
    expect(doc.fields.map((f) => f.verified)).toEqual([false, true, true]);
    expect(doc.fields[0].reason).toContain("two reads");
  });

  it("rejects the driver's name as the receiver signature", () => {
    const text = "Received by (print):\nReceiver signature:\nDriver: L. Brooks";
    const doc = verifyExtraction("pod.pdf", text, {
      docType: "proof_of_delivery",
      fields: [{ name: "receiver_signature", value: "L. Brooks", quote: "Received by (print): Receiver signature:Driver: L. Brooks" }],
      lineItems: []
    });
    expect(doc.fields[0].verified).toBe(false);
    expect(runRules([doc]).checks.find((c) => c.id === "pod-signed")?.status).toBe("fail");
  });

  it("rejects a Pro number taken as a PO, keeps real PO and receiver", () => {
    const text = "B/L No.: DH-70215    Pro No.: 77120044\nCustomer PO: 4500-2210\nReceived by: R. Alvarez";
    const doc = verifyExtraction("doc", text, {
      docType: "proof_of_delivery",
      fields: [
        { name: "po_number", value: "77120044", quote: "B/L No.: DH-70215    Pro No.: 77120044" },
        { name: "po_number", value: "4500-2210", quote: "Customer PO: 4500-2210" },
        { name: "receiver_signature", value: "R. Alvarez", quote: "Received by: R. Alvarez" }
      ],
      lineItems: []
    });
    expect(doc.fields.map((f) => f.verified)).toEqual([false, true, true]);
  });

  it("splits a hazard class written as '9, II' into class and packing group", () => {
    const ex = cleanExtraction({ docType: "bill_of_lading", fields: [], hazmatItems: [{ un_number: "UN3481", shipping_name: "x", hazard_class: "9, II", packing_group: "", quote: "q" }] });
    expect(ex.hazmatItems![0]).toMatchObject({ hazard_class: "9", packing_group: "II" });
  });

  it("drops placeholder values but keeps real ones", () => {
    const ex = cleanExtraction({ docType: "commercial_invoice", fields: [
      { name: "weight_lbs", value: "No value available", quote: "No quote available for total weight" },
      { name: "pieces", value: "N/A", quote: "x" },
      { name: "delivery_exceptions", value: "None", quote: "Exceptions: None" }
    ] });
    expect(ex.fields.map((f) => f.value)).toEqual(["None"]);
  });

  it("cleans a malformed AI answer", () => {
    const ex = cleanExtraction({ docType: "made_up", fields: [{ name: "bogus", value: 1 }, { name: "pieces", value: 18, quote: "x" }] });
    expect(ex.docType).toBe("other");
    expect(ex.fields).toEqual([{ name: "pieces", value: "18", quote: "x" }]);
  });
});

describe("dates and document types", () => {
  const doc = (name: string, docType: DocType, fields: [FieldName, string][]) => {
    const text = fields.map(([f, v]) => `${f}: ${v}`).join("\n");
    return verifyExtraction(name, text, { docType, fields: fields.map(([f, v]) => ({ name: f, value: v, quote: `${f}: ${v}` })), lineItems: [] });
  };

  it("uses the POD's actual delivery date, not the rate con's planned one", () => {
    const r = runRules([
      doc("rc", "rate_confirmation", [["pickup_date", "12/16/2026"], ["delivery_date", "12/18/2026"]]),
      doc("bol", "bill_of_lading", [["pickup_date", "12/16/2026"]]),
      doc("pod", "proof_of_delivery", [["delivery_date", "12/14/2026"]])
    ]);
    expect(r.checks.find((c) => c.id === "dates")?.status).toBe("fail");
  });

  it("flags a late delivery for review", () => {
    const r = runRules([
      doc("rc", "rate_confirmation", [["delivery_date", "12/18/2026"]]),
      doc("bol", "bill_of_lading", [["pickup_date", "12/16/2026"]]),
      doc("pod", "proof_of_delivery", [["delivery_date", "12/20/2026"]])
    ]);
    expect(r.checks.find((c) => c.id === "dates")?.status).toBe("pass");
    expect(r.checks.find((c) => c.id === "on-time")?.status).toBe("review");
  });

  it("reads the document type from the title", () => {
    expect(typeFromTitle("LOAD CONFIRMATION\nLone Star Demo Freight | Dispatch")).toBe("rate_confirmation");
    expect(typeFromTitle("# Delivery Receipt\nProof of Delivery")).toBe("proof_of_delivery");
    expect(typeFromTitle("Date: 2/25/2016\nBILL OF LADING\nBill of Lading Number: 3411000")).toBe("bill_of_lading");
    expect(typeFromTitle("COMMERCIAL INVOICE  (page 2 of 2)")).toBe("commercial_invoice");
    expect(typeFromTitle("Some memo\nhello")).toBeUndefined();
  });
});

describe("units, pieces, and missing POD", () => {
  const mk = (name: string, docType: DocType, fields: [FieldName, string, string][]) =>
    verifyExtraction(name, fields.map(([, , q]) => q).join("\n"), {
      docType, fields: fields.map(([f, v, q]) => ({ name: f, value: v, quote: q })), lineItems: []
    });

  it("converts kg to lbs and passes a close match", () => {
    const r = runRules([
      mk("bol", "bill_of_lading", [["weight_lbs", "2,640", "Gross Weight: 2,640 lbs"]]),
      mk("pl", "packing_list", [["weight_lbs", "1,200", "Total Gross Weight: 1,200 kg"]])
    ]);
    const w = r.checks.find((c) => c.id === "match-weight")!;
    expect(w.status).toBe("pass");
    expect(w.detail).toContain("2,646 lbs");
  });

  it("still fails a real gap after converting kg", () => {
    const r = runRules([
      mk("bol", "bill_of_lading", [["weight_lbs", "2,640 lbs", "Gross Weight: 2,640 lbs"]]),
      mk("pl", "packing_list", [["weight_lbs", "900 kg", "Total Gross Weight: 900 kg"]])
    ]);
    expect(r.checks.find((c) => c.id === "match-weight")?.status).toBe("fail");
  });

  it("leaves invoice line quantities out of the piece count", () => {
    const r = runRules([
      mk("bol", "bill_of_lading", [["pieces", "10", "Packages: 10 crates"]]),
      mk("ci", "commercial_invoice", [["pieces", "2", "8471.50.0150 Rack servers 2 $24,600.00"]]),
      mk("pl", "packing_list", [["pieces", "10", "Total Packages: 10"]])
    ]);
    expect(r.checks.find((c) => c.id === "match-pieces")?.status).toBe("pass");
  });

  it("treats a missing POD alone as review, other missing docs as fail", () => {
    const only = runRules([mk("bol", "bill_of_lading", [["bol_number", "DH-1", "BOL: DH-1"]]), mk("rc", "rate_confirmation", [["load_number", "L-1", "Load: L-1"]])]);
    expect(only.checks.find((c) => c.id === "required-docs")?.status).toBe("review");
    const more = runRules([mk("bol", "bill_of_lading", [["bol_number", "DH-1", "BOL: DH-1"]])]);
    expect(more.checks.find((c) => c.id === "required-docs")?.status).toBe("fail");
  });
});

describe("EEI threshold", () => {
  const ciText = `COMMERCIAL INVOICE
Country of Destination: Canada
8471.50   Servers   $2,600.00
Total: $2,600.00`;
  const mk = (value: number, quoteLine: string, country = "Canada") =>
    runRules([verifyExtraction("ci", ciText.replace("$2,600.00", `$${value.toLocaleString()}.00`).replace("Canada", country), {
      docType: "commercial_invoice",
      fields: [{ name: "destination_country", value: country, quote: `Country of Destination: ${country}` }],
      lineItems: [{ hs_code: "8471.50", description: "", value_usd: value, quote: quoteLine }]
    })]);

  it("$2,500 exactly needs no filing", () => {
    expect(mk(2500, "8471.50   Servers   $2,500.00").checks.find((c) => c.id === "eei")!.status).toBe("pass");
  });
  it("over $2,500 to Mexico with no ITN fails", () => {
    expect(mk(2600, "8471.50   Servers   $2,600.00", "Mexico").checks.find((c) => c.id === "eei")!.status).toBe("fail");
  });
  it("over $2,500 to Canada goes to review, not fail", () => {
    expect(mk(2600, "8471.50   Servers   $2,600.00").checks.find((c) => c.id === "eei")!.status).toBe("review");
  });
});

describe("summary message", () => {
  it("puts problems first with values side by side and a next step", () => {
    const r = runRules(domestic("problems", "10,450", "17", "9,310", "1 pallet short, 1 crate damaged (forks through side)"));
    const docs = SAMPLES[1].docs.map((d, i) => ({ name: d.name, docType: ["bill_of_lading", "rate_confirmation", "proof_of_delivery"][i] }));
    const msg = formatSummary("DH-55188", r.overall, r.checks, docs);
    expect(msg).toContain("🔴 HOLD");
    expect(msg).toContain("**Piece count doesn't match**");
    expect(msg).toMatch(/BOL \*\*18\*\*.*POD \*\*17\*\*/);
    expect(msg).toContain("👉 Open an OS&D claim");
    expect(msg.indexOf("Fix before this moves")).toBeLessThan(msg.indexOf("Passed"));
  });
});

describe("hazmat and air", () => {
  const bolText = [
    "BILL OF LADING",
    "BOL No.: DH-1",
    "HM  Description",
    "X   UN3481, Lithium ion batteries contained in equipment, 9, II   4 PLT   1,850 lbs",
    "X   Lithium ion batteries, UN3480, 9, II   1 PLT   300 lbs",
    "    Rack servers   6 PLT   4,200 lbs"
  ].join("\n");
  const hazDoc = (extra: Partial<Extraction> = {}) =>
    verifyExtraction("bol", bolText, {
      docType: "bill_of_lading",
      fields: [{ name: "bol_number", value: "DH-1", quote: "BOL No.: DH-1" }],
      lineItems: [],
      hazmatItems: [
        { un_number: "UN3481", shipping_name: "Lithium ion batteries contained in equipment", hazard_class: "9", packing_group: "II", quote: "X   UN3481, Lithium ion batteries contained in equipment, 9, II   4 PLT   1,850 lbs" },
        { un_number: "UN3480", shipping_name: "Lithium ion batteries", hazard_class: "9", packing_group: "II", quote: "X   Lithium ion batteries, UN3480, 9, II   1 PLT   300 lbs" }
      ],
      ...extra
    });

  it("passes a correct line and fails one out of ISHP order", () => {
    const r = runRules([hazDoc()]);
    expect(r.checks.find((c) => c.id === "hazmat-line-bol-UN3481")?.status).toBe("pass");
    const bad = r.checks.find((c) => c.id === "hazmat-line-bol-UN3480")!;
    expect(bad.status).toBe("fail");
    expect(bad.detail).toContain("shipping name comes before the UN number");
  });

  it("fails a missing emergency phone", () => {
    expect(runRules([hazDoc()]).checks.find((c) => c.id === "hazmat-phone")?.status).toBe("fail");
  });

  it("fails UN3481 described without 'contained in equipment'", () => {
    const text = "X UN3481, Lithium ion batteries, 9, II";
    const doc = verifyExtraction("bol", text, {
      docType: "bill_of_lading", fields: [], lineItems: [],
      hazmatItems: [{ un_number: "UN3481", shipping_name: "Lithium ion batteries", hazard_class: "9", packing_group: "II", quote: text }]
    });
    const c = runRules([doc]).checks.find((x) => x.id === "hazmat-line-bol-UN3481")!;
    expect(c.status).toBe("fail");
    expect(c.detail).toContain("contained in (or packed with) equipment");
  });

  it("flags batteries mentioned with no hazmat description", () => {
    const text = "AIR WAYBILL\nDescription: Network switches with lithium backup batteries";
    const doc = verifyExtraction("awb", text, { docType: "air_waybill", fields: [], lineItems: [] });
    const c = runRules([doc]).checks.find((x) => x.id === "hazmat-undeclared")!;
    expect(c.status).toBe("review");
    expect(c.values[0].value).toContain("lithium");
  });

  it("does not flag form boilerplate", () => {
    const doc = verifyExtraction("bol", "BILL OF LADING\nHM   Hazardous Materials column\nRack servers", { docType: "bill_of_lading", fields: [{ name: "bol_number", value: "X1", quote: "x" }], lineItems: [] });
    expect(runRules([doc]).checks.find((x) => x.id === "hazmat-undeclared")).toBeUndefined();
  });

  it("validates air waybill check digits (IATA mod 7)", () => {
    expect(awbCheck("176-12345675").ok).toBe(true);
    expect(awbCheck("020-81140743").ok).toBe(true);
    expect(awbCheck("176-12345678").ok).toBe(false);
    expect(awbCheck("176-1234567").reason).toContain("10 digits");
  });

  it("uses the air document set when an air waybill is present", () => {
    const awb = verifyExtraction("awb", "AIR WAYBILL\nAWB: 176-12345675", { docType: "air_waybill", fields: [{ name: "awb_number", value: "176-12345675", quote: "AWB: 176-12345675" }], lineItems: [] });
    const r = runRules([awb]);
    expect(r.checks.find((c) => c.id === "required-docs")?.status).toBe("review"); // only the POD is missing
    expect(r.checks.find((c) => c.id === "awb-number-awb")?.status).toBe("pass");
  });
});
