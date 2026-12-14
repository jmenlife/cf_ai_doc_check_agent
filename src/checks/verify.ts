// The hallucination guard. No AI in this file on purpose.
// The AI must copy a quote from the document for every value it reads.
// Code then confirms the quote really is in the document and the value
// really is in the quote. Anything that fails is shown to a person and
// never used by the rules.

import type { CheckedDoc, CheckedField, CheckedLineItem, Extraction, FieldName } from "./types";

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const alnum = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// A quote may skip text with "..." as long as every piece is in the document, in order.
export function quoteInDocument(quote: string, docText: string): boolean {
  const doc = squash(docText);
  const pieces = squash(quote)
    .split(/\s*(?:\.\.\.|…)\s*/)
    .filter((p) => p.length > 0);
  if (!pieces.length || pieces.join("").length < 2) return false;
  let from = 0;
  for (const piece of pieces) {
    const at = doc.indexOf(piece, from);
    if (at < 0) return false;
    from = at + piece.length;
  }
  return true;
}

// Whole numbers in a line, so "18" does not match "4500-1187".
const numbersIn = (s: string) =>
  (s.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => Number(n.replace(/,/g, "")));

export function valueInQuote(value: string, quote: string): boolean {
  const v = alnum(value);
  if (!v) return false;
  // Plain numbers like "41,200" or "$36,800.00" must match a whole number.
  if (/^[\s$]*\d[\d,]*(?:\.\d+)?\s*(lbs?|usd|pcs)?\s*$/i.test(value)) {
    const n = Number(value.replace(/[^0-9.]/g, ""));
    return numbersIn(quote).includes(n);
  }
  return alnum(quote).includes(v);
}

// When the AI's quote doesn't match (common with tables, where it glues the
// header onto a row), code looks for the value itself. If the value is on
// exactly one line of the document, that real line becomes the quote.
// Short numbers like "18" are skipped because they show up everywhere.
export function findLine(value: string, docText: string): string | undefined {
  const isNumber = /^[\s$]*\d[\d,]*(?:\.\d+)?\s*(lbs?|usd|pcs)?\s*$/i.test(value);
  const minLength = isNumber ? 4 : 3;
  if (alnum(value).length < minLength) return undefined;
  const lines = docText.split("\n").filter((l) => l.trim() && valueInQuote(value, l));
  return lines.length === 1 ? lines[0].trim() : undefined;
}

// Some values are easy to put in the wrong field: a Pro number taken as a PO,
// or the driver's name taken as the receiver's signature. When a label sits
// right before the value (like "Driver: L. Brooks"), code checks that the
// label fits the field.
const WRONG_LABEL: Partial<Record<FieldName, RegExp>> = {
  po_number: /\bpro\b|b\/l|\bbol\b|bill of lading|\bload\b|invoice|\bmc\b|scac/i,
  pro_number: /\bpo\b|purchase order|\bload\b|b\/l|\bbol\b/i,
  receiver_signature: /driver|shipper|carrier|\brep\b|dispatch|authorized/i,
  bol_number: /\bpro\b|\bpo\b|purchase order|\bload\b/i
};

export function labelBefore(value: string, quote: string): string | undefined {
  const at = quote.toLowerCase().indexOf(value.toLowerCase());
  if (at < 0) return undefined;
  const before = quote.slice(0, at).trimEnd();
  if (!before.endsWith(":")) return undefined;
  const parts = before.slice(0, -1).split(":");
  const label = parts[parts.length - 1].trim();
  // Keep only the words closest to the colon, e.g. "DH-70215 Pro No." becomes "Pro No."
  return label.split(/\s{2,}|(?<=\d)\s+(?=[A-Za-z])/).pop()?.trim();
}

export function labelFits(field: FieldName, value: string, quote: string): boolean {
  const rule = WRONG_LABEL[field];
  if (!rule) return true;
  const label = labelBefore(value, quote);
  return !label || !rule.test(label);
}

export function verifyExtraction(name: string, docText: string, ex: Extraction): CheckedDoc {
  const fields: CheckedField[] = ex.fields
    .filter((f) => f.value && f.value.trim() !== "")
    .map((f) => {
      if (quoteInDocument(f.quote, docText) && valueInQuote(f.value, f.quote)) {
        if (!labelFits(f.name, f.value, f.quote)) {
          return { ...f, verified: false, reason: `The label next to it ("${labelBefore(f.value, f.quote)}") does not fit this field.` };
        }
        return { ...f, verified: true };
      }
      const line = findLine(f.value, docText);
      if (line && labelFits(f.name, f.value, line)) return { ...f, quote: line, verified: true };
      return {
        ...f,
        verified: false,
        reason: quoteInDocument(f.quote, docText)
          ? "The value is not in the quoted text."
          : "That value is not in the document."
      };
    });

  const lineItems: CheckedLineItem[] = ex.lineItems.map((li) => ({
    ...li,
    verified:
      quoteInDocument(li.quote, docText) &&
      valueInQuote(li.hs_code, li.quote) &&
      numbersIn(li.quote).includes(li.value_usd)
  }));

  const hazmatItems = (ex.hazmatItems ?? []).map((h) => ({
    ...h,
    verified: quoteInDocument(h.quote, docText) && alnum(h.quote).includes(alnum(h.un_number))
  }));

  return { name, docType: ex.docType, fields, lineItems, hazmatItems, hazmatSignals: hazmatSignals(docText) };
}

// Code looks for hazmat words itself, so an undeclared battery shipment
// is caught even if the AI misses it.
// Form boilerplate like "Hazardous Materials" or an empty "HM" column is not a signal.
const SIGNALS = /\b(lithium|batter(?:y|ies)|UN\s?\d{4}|class 9|dangerous goods)\b/gi;
export function hazmatSignals(docText: string): string[] {
  return [...new Set((docText.match(SIGNALS) ?? []).map((m) => m.toLowerCase().replace(/\s+/g, "")))];
}

// Double keying for photos: a value counts only if the second, independent
// read of the photo also contains it. Values with no digits are left alone,
// since names and places are rarely the problem; numbers are.
export function crossCheckReads(doc: CheckedDoc, secondRead: string): CheckedDoc {
  const inSecond = (value: string) =>
    secondRead.split("\n").some((line) => valueInQuote(value, line)) || valueInQuote(value, secondRead);
  return {
    ...doc,
    fields: doc.fields.map((f) =>
      f.verified && /\d/.test(f.value) && !inSecond(f.value)
        ? { ...f, verified: false, reason: "The two reads of the photo disagree on this number." }
        : f
    ),
    lineItems: doc.lineItems.map((li) =>
      li.verified && !(inSecond(li.hs_code) && inSecond(String(li.value_usd))) ? { ...li, verified: false } : li
    ),
    hazmatItems: doc.hazmatItems?.map((h) => (h.verified && !inSecond(h.un_number) ? { ...h, verified: false } : h))
  };
}
