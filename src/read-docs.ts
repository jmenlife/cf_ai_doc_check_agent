// Reading documents, shared by the quick check and the batch upload.
// Each file is read in its own Workflow step, so a failed AI call only
// retries that one file.

import type { AgentWorkflowStep } from "agents/workflows";
import { extractFields, pdfToText, SECOND_VISION_MODEL, transcribeImage } from "./checks/extract";
import { runRules, type RuleContext, type Settings } from "./checks/rules";
import type { CheckedDoc, CheckResult, DocType, Status } from "./checks/types";
import { crossCheckReads, verifyExtraction } from "./checks/verify";

export type ReadDoc = CheckedDoc & {
  source: "text" | "pdf" | "photo";
  error?: string;
  notes?: string[];
};

export type FileSource = {
  getCheckFileNames(checkId: string): { idx: number; name: string }[] | Promise<{ idx: number; name: string }[]>;
  getCheckFile(
    checkId: string,
    idx: number
  ): { name: string; mediaType: string; data: string } | null | Promise<{ name: string; mediaType: string; data: string } | null>;
};

// Workers AI returns code 4006 when the account's daily free allowance is used up.
// Retrying won't help until it resets, so those files are skipped with a clear note.
export const QUOTA_NOTE =
  "Daily Workers AI limit reached. It resets at 00:00 UTC (6 PM Central). Drop this file again after that.";
export const isQuotaError = (e: unknown) => /\b4006\b|daily free allocation/i.test(e instanceof Error ? e.message : String(e));
const readable = (e: unknown) => (isQuotaError(e) ? QUOTA_NOTE : e instanceof Error ? e.message : String(e));

// Runs a step. If it still fails after its retries, the file is marked unreadable
// instead of stopping the whole batch.
async function safeStep<T>(run: () => Promise<T>, onFail: (message: string) => T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    return onFail(readable(e));
  }
}

// A text PDF yields at least this many characters. Less means it is a scan.
const MIN_PDF_TEXT = 40;

export const AI_RETRIES = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
  timeout: "3 minutes"
} as const;

// Pages of one scanned PDF arrive as "name page 1.jpg", "name page 2.jpg".
// They are grouped back into one document.
export function groupFiles(names: { idx: number; name: string }[]) {
  const groups: { name: string; idx: number[] }[] = [];
  for (const f of names) {
    const page = f.name.match(/^(.*) page \d+\.jpg$/);
    const docName = page ? `${page[1]}.pdf` : f.name;
    const last = groups[groups.length - 1];
    if (page && last?.name === docName) last.idx.push(f.idx);
    else groups.push({ name: docName, idx: [f.idx] });
  }
  return groups;
}

export async function readDocuments(
  step: AgentWorkflowStep,
  files: FileSource,
  ai: Ai,
  checkId: string
): Promise<ReadDoc[]> {
  const names = await step.do("list-files", async () => files.getCheckFileNames(checkId));
  const docs: ReadDoc[] = [];

  for (const group of groupFiles(names)) {
    // Step 1 for each file: turn it into text.
    // Photos go to the vision model, PDFs to toMarkdown, text is used as is.
    const pages: { source: ReadDoc["source"]; text: string; error?: string }[] = [];
    for (const i of group.idx) {
      pages.push(
        await safeStep(
          () =>
        step.do(`read-file-${i}`, AI_RETRIES, async () => {
          const file = await files.getCheckFile(checkId, i);
          if (!file) return { source: "text" as const, text: "", error: "File not found." };
          const base64 = file.data.slice(file.data.indexOf(",") + 1);
          if (file.mediaType.startsWith("image/")) {
            try {
              return { source: "photo" as const, text: await transcribeImage(ai, file.data) };
            } catch (e) {
              // Out of daily AI: no point retrying, so stop here with a clear note.
              if (isQuotaError(e)) return { source: "photo" as const, text: "", error: QUOTA_NOTE };
              throw e;
            }
          }
          if (file.mediaType === "application/pdf") {
            const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
            const text = await pdfToText(ai, file.name, bytes);
            if (text.replace(/\s/g, "").length < MIN_PDF_TEXT) {
              return { source: "pdf" as const, text, error: "This looks like a scanned PDF with no text layer. Upload it as a photo or screenshot." };
            }
            return { source: "pdf" as const, text };
          }
          const text = new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
          return { source: "text" as const, text };
        }),
          (message) => ({ source: "photo" as const, text: "", error: message })
        )
      );
    }

    // Double keying: a second vision model reads each photo on its own.
    // If it fails, the check goes on and the document is flagged for a person.
    const secondReads: (string | null)[] = [];
    if (pages.every((p) => p.source === "photo" && !p.error)) {
      for (const i of group.idx) {
        secondReads.push(
          await safeStep(() => step.do(`second-read-${i}`, AI_RETRIES, async () => {
            const file = await files.getCheckFile(checkId, i);
            if (!file) return null;
            try {
              return await transcribeImage(ai, file.data, SECOND_VISION_MODEL);
            } catch (e) {
              console.warn(`[doc-check] Second read failed for page ${i}:`, e instanceof Error ? e.message : e);
              return null;
            }
          }), () => null)
        );
      }
    }
    const secondText =
      secondReads.length && secondReads.every((t) => typeof t === "string")
        ? secondReads.join("\n\n--- next page ---\n\n")
        : null;
    if (secondText) console.log(`[doc-check] Second read of ${group.name}:\n${secondText.slice(0, 4000)}`);

    const source = pages[0]?.source ?? "text";
    const text = pages.map((p) => p.text).join("\n\n--- next page ---\n\n");
    const error = pages.find((p) => p.error)?.error;
    if (error || !text.trim()) {
      docs.push({ name: group.name, docType: "other", fields: [], lineItems: [], source, error: error ?? "No text found." });
      continue;
    }

    // Step 2 for each document: the AI pulls out fields, then code checks every quote.
    // If the AI keeps failing, the document goes to review instead of stopping the check.
    const checked = await safeStep(() => step.do(`extract-${group.idx[0]}`, AI_RETRIES, async (): Promise<ReadDoc> => {
      try {
        console.log(`[doc-check] Text read from ${group.name}:\n${text.slice(0, 4000)}`);
        const extraction = await extractFields(ai, text);
        console.log(`[doc-check] Fields the AI returned for ${group.name}:`, JSON.stringify(extraction.fields));
        if (extraction.hazmatItems?.length) console.log(`[doc-check] Hazmat lines on ${group.name}:`, JSON.stringify(extraction.hazmatItems));
        const checkedDoc = verifyExtraction(group.name, text, extraction);
        if (source !== "photo") return { ...checkedDoc, source };
        if (secondText) return { ...crossCheckReads(checkedDoc, secondText), source };
        return { ...checkedDoc, source, notes: ["The second read of this photo failed, so its numbers were only read once."] };
      } catch (e) {
        return { name: group.name, docType: "other", fields: [], lineItems: [], source, error: readable(e) };
      }
    }), (message): ReadDoc => ({ name: group.name, docType: "other", fields: [], lineItems: [], source, error: message }));
    docs.push(checked);
  }
  return docs;
}

// Runs the rules and adds rows for documents that couldn't be read or were read once.
export function checkDocuments(
  docs: ReadDoc[],
  settings: Settings,
  ctx: RuleContext = {},
  plan?: CheckedDoc
): { overall: Status; checks: CheckResult[]; missing: DocType[] } {
  const readable = docs.filter((d) => !d.error);
  const { overall, checks, missing } = runRules(plan ? [plan, ...readable] : readable, settings, ctx);
  for (const d of docs.filter((x) => x.notes?.length)) {
    checks.unshift({
      id: `notes-${d.name}`,
      label: "Photos read twice",
      headline: `${d.name} was only read once`,
      values: [],
      action: "The second read failed, so check the numbers on it by hand.",
      status: "review",
      detail: d.notes!.join(" ") + " Check the numbers by hand.",
      evidence: []
    });
  }
  for (const d of docs.filter((x) => x.error)) {
    checks.unshift({
      id: `read-error-${d.name}`,
      label: "All files readable",
      headline: `Couldn't read ${d.name}`,
      values: [{ source: "Reason", value: d.error ?? "Unknown" }],
      action: "Check it by hand, or upload a clearer copy.",
      status: "review",
      detail: `${d.error} Check this document by hand.`,
      evidence: []
    });
  }
  // A document that could not be read is not proof it is missing, so send that to a person.
  if (docs.some((d) => d.error)) {
    const req = checks.find((c) => c.id === "required-docs");
    if (req && req.status === "fail") {
      req.status = "review";
      req.detail += " Some documents could not be read, so a person should confirm this.";
    }
  }
  const finalOverall: Status = checks.some((c) => c.status === "fail")
    ? "fail"
    : checks.some((c) => c.status === "review")
      ? "review"
      : overall;
  return { overall: finalOverall, checks, missing };
}
