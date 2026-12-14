// Turns a finished check into the chat message a person reads.
// Written by code, not AI, so it always matches the saved result.

import type { CheckResult, Status } from "./types";

const VERDICT: Record<Status, string> = {
  fail: "🔴 HOLD",
  review: "🟡 CHECK BEFORE RELEASE",
  pass: "🟢 READY"
};
const DOC_SHORT: Record<string, string> = {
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
  other: "Other"
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const bold = (s: string) => `**${s.replace(/\*/g, "")}**`;

export function formatSummary(ref: string, overall: Status, checks: CheckResult[], docs: { name: string; docType: string }[]) {
  const fails = checks.filter((c) => c.status === "fail");
  const reviews = checks.filter((c) => c.status === "review");
  // A name that also has a problem is left out of Passed, so nothing shows up twice.
  const problemLabels = new Set(checks.filter((c) => c.status !== "pass").map((c) => c.label));
  const passed = [...new Set(checks.filter((c) => c.status === "pass").map((c) => c.label))].filter(
    (l) => !problemLabels.has(l)
  );

  const counts = [fails.length ? plural(fails.length, "problem") : "", reviews.length ? `${reviews.length} to check` : ""]
    .filter(Boolean)
    .join(", ");
  const lines = [
    `### ${ref} · ${VERDICT[overall]}${counts ? `: ${counts}` : ""}`,
    `${plural(docs.length, "document")}: ${docs.map((d) => DOC_SHORT[d.docType] ?? d.name).join(", ")}`
  ];

  let n = 0;
  const item = (c: CheckResult) => {
    n += 1;
    const out = [`${n}. ${bold(c.headline)}  `];
    if (c.values.length) out.push(`   ${c.values.map((v) => `${v.source} ${bold(v.value)}`).join(" · ")}  `);
    if (c.action) out.push(`   👉 ${c.action}`);
    return out.join("\n");
  };

  if (fails.length) lines.push("", "**🔴 Fix before this moves**", "", ...fails.map(item));
  if (reviews.length) lines.push("", "**🟡 Check by hand**", "", ...reviews.map(item));
  if (passed.length) lines.push("", `**🟢 Passed (${passed.length}):** ${passed.join(", ")}`);
  if (!fails.length && !reviews.length) lines.push("", "Every check passed. A person still makes the final call before release.");
  const example = [...fails, ...reviews].find((c) => c.evidence.length)?.label.toLowerCase();
  if (example) lines.push("", `_Ask "where did you find the ${example}?" to see the exact lines from each document._`);
  return lines.join("\n");
}

