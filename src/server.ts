import { createWorkersAI } from "workers-ai-provider";
import { callable, routeAgentRequest } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  pruneMessages,
  stepCountIs,
  streamText,
  tool,
  type UIMessage
} from "ai";
import { z } from "zod";
import { SETTINGS, type Settings } from "./checks/rules";
import { DOC_LABELS, type CheckResult, type DocType, type Status } from "./checks/types";
import type { ReadDoc } from "./workflow";
import { formatSummary } from "./checks/summary";
import { matchShipment, parsePickupList, planToDoc, refsOf, type PlanRow } from "./checks/plan";
import { checkDocuments, QUOTA_NOTE } from "./read-docs";

// Cloudflare needs the Workflows exported from this main file.
export { DocCheckWorkflow, BatchWorkflow } from "./workflow";

// ---- Board: what the Board tab shows. Pushed to the page live through agent state.
export type Verdict = Status | "waiting";
export type BoardRow = {
  id: string;
  pickupDate: string;
  mode: string;
  stage: string;
  carrier: string;
  consignee: string;
  verdict: Verdict;
  fails: number;
  reviews: number;
  topIssue: string;
  docs: string[];
  missing: string[];
};
export type UnassignedDoc = { id: string; name: string; type: string; refs: string; reason: string };
export type BoardState = {
  rows: BoardRow[];
  unassigned: UnassignedDoc[];
  busy: string | null;
  // A message for the whole board, like the daily AI limit being reached.
  notice: string | null;
  updatedAt: string;
};
const EMPTY_BOARD: BoardState = { rows: [], unassigned: [], busy: null, notice: null, updatedAt: "" };
const SHORT_DOC: Partial<Record<DocType, string>> = {
  bill_of_lading: "BOL",
  rate_confirmation: "Rate con",
  proof_of_delivery: "POD",
  commercial_invoice: "Invoice",
  packing_list: "Packing list",
  aes_confirmation: "AES",
  air_waybill: "AWB",
  hazmat_shipping_paper: "Hazmat paper",
  dg_declaration: "DG decl."
};
const shortDoc = (t: DocType) => SHORT_DOC[t] ?? DOC_LABELS[t];

// What a shipment needs before anything arrives, based on its plan row.
function requiredFor(plan: PlanRow): DocType[] {
  const base: DocType[] = plan.mode === "air" ? ["air_waybill"] : ["bill_of_lading", "rate_confirmation"];
  const country = plan.destination_country.trim().toLowerCase().replace(/[^a-z]/g, "");
  const exportDocs: DocType[] = country && !["us", "usa", "unitedstates"].includes(country) ? ["commercial_invoice", "packing_list"] : [];
  const pod: DocType[] = plan.status === "delivered" ? ["proof_of_delivery"] : [];
  return [...base, ...exportDocs, ...pod];
}

type FilePart = { type: "file"; mediaType: string; url: string; filename?: string };
type CheckOutcome = { overall: Status; checks: CheckResult[] };

// Up to 10 documents, and a scanned PDF sends one image per page.
const MAX_FILES = 25;
// Durable Object storage holds up to 2 MB per value. The page shrinks files to fit.
const MAX_FILE_CHARS = 1_900_000;

const SYSTEM_PROMPT = `You are a shipment document assistant for a logistics team.
Documents are checked automatically when the user attaches them with the paperclip. You never check documents yourself.
Use your tools. Never state a result, count, rule, or setting from your own knowledge.
- For past checks, which shipments failed or need review, or totals, call getCheckHistory. "This week" means days = 7. "Today" means days = 1.
- For one shipment's details, call getCheckDetails with its BOL, PO, or load number.
- When asked where a value came from, call getCheckDetails and show the linesFromDocuments for that check, quoted exactly.
- For what the checker looks at, call listRules.
- To change the weight tolerance, call saveWeightTolerance. The user must approve the change.
- If the user pastes document text, ask them to attach it as a file instead, so it is checked word for word.
- For questions about the board, the pickup list, tomorrow's pickups, which shipments are ready, on hold, waiting on documents, or missing something, call getBoard. Answer from it only.
Export licenses and ECCNs are always decided by trade compliance, never by this tool.
Keep replies short. Use tables for lists of shipments.`;

const RULES = [
  "Required documents: domestic needs BOL, rate confirmation, and POD. Export adds commercial invoice and packing list.",
  "BOL number, PO, load number, shipper, consignee, and carrier must match on every document that shows them.",
  "Piece counts must match exactly.",
  "Weights must match. A gap up to the weight tolerance goes to review; a bigger gap fails.",
  "Delivery date cannot be before pickup date.",
  "The POD must be signed with no shortage, damage, or overage noted.",
  "HS codes must be 6, 8, or 10 digits. Classification itself is not judged.",
  "Commercial invoice lines must add up to the stated total.",
  "EEI (AES) filing: any HS code over $2,500 needs an ITN, per 15 CFR 30.37(a). Canada goes to review because 30.36 may apply.",
  "Export licenses and ECCNs are always sent to trade compliance.",
  "Every value the AI reads must quote the document. Values the code cannot find in the document go to review and are never used."
];


export class ChatAgent extends AIChatAgent<Env, BoardState> {
  initialState = EMPTY_BOARD;
  maxPersistedMessages = 100;
  chatRecovery = true;
  waitForMcpConnections = true;

  onStart() {
    // Memory: every document check, with its full result.
    this.sql`CREATE TABLE IF NOT EXISTS checks (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      shipment_ref TEXT,
      overall TEXT,
      fails INTEGER,
      reviews INTEGER,
      passes INTEGER,
      doc_count INTEGER,
      doc_names TEXT,
      details TEXT,
      created_at TEXT NOT NULL
    )`;

    // Files waiting to be read by the Workflow. Deleted once the check is saved.
    this.sql`CREATE TABLE IF NOT EXISTS check_files (
      check_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (check_id, idx)
    )`;

    // Memory: the pickup list. One row per booked shipment.
    this.sql`CREATE TABLE IF NOT EXISTS shipments (
      id TEXT PRIMARY KEY,
      plan TEXT NOT NULL,
      verdict TEXT NOT NULL DEFAULT 'waiting',
      result TEXT,
      updated_at TEXT NOT NULL
    )`;

    // Memory: every document read from a batch, and which shipment it belongs to.
    // shipment_id is empty while a document sits in the Unassigned pile.
    this.sql`CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      shipment_id TEXT,
      name TEXT NOT NULL,
      doc TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    )`;

    // Memory: each batch upload.
    this.sql`CREATE TABLE IF NOT EXISTS batches (
      id TEXT PRIMARY KEY,
      files INTEGER NOT NULL,
      matched INTEGER,
      unassigned INTEGER,
      skipped INTEGER,
      created_at TEXT NOT NULL
    )`;

    try {
      this.sql`ALTER TABLE batches ADD COLUMN skipped INTEGER`;
    } catch {
      // Already there.
    }

    // Memory: settings a person can change, with approval.
    this.sql`CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value REAL NOT NULL
    )`;

    this.mcp.configureOAuthCallback({
      customHandler: (result) => {
        if (result.authSuccess) {
          return new Response("<script>window.close();</script>", {
            headers: { "content-type": "text/html" },
            status: 200
          });
        }
        return new Response(
          `Authentication Failed: ${result.authError || "Unknown error"}`,
          { headers: { "content-type": "text/plain" }, status: 400 }
        );
      }
    });
  }

  @callable()
  async addServer(name: string, url: string) {
    return await this.addMcpServer(name, url);
  }

  @callable()
  async removeServer(serverId: string) {
    await this.removeMcpServer(serverId);
  }

  // The Workflow calls this to read the current settings.
  getSettings(): Settings {
    const rows = this.sql<{ key: string; value: number }>`SELECT key, value FROM settings`;
    const saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return { ...SETTINGS, ...saved };
  }

  // The Workflow calls this to list the uploaded files in order.
  getCheckFileNames(checkId: string) {
    return this.sql<{ idx: number; name: string }>`
      SELECT idx, name FROM check_files WHERE check_id = ${checkId} ORDER BY idx`;
  }

  // The Workflow calls this to get one uploaded file.
  getCheckFile(checkId: string, idx: number) {
    const [row] = this.sql<{ name: string; media_type: string; data: string }>`
      SELECT name, media_type, data FROM check_files
      WHERE check_id = ${checkId} AND idx = ${idx}`;
    return row ? { name: row.name, mediaType: row.media_type, data: row.data } : null;
  }

  // Saves the files and starts a background check. Returns right away.
  async startCheck(files: FilePart[]) {
    const checkId = crypto.randomUUID();
    const names = files.map((f, i) => f.filename || `File ${i + 1}`);
    this.sql`INSERT INTO checks (id, status, doc_names, created_at)
      VALUES (${checkId}, 'running', ${names.join(", ")}, ${new Date().toISOString()})`;
    files.forEach((f, i) => {
      this.sql`INSERT INTO check_files (check_id, idx, name, media_type, data)
        VALUES (${checkId}, ${i}, ${names[i]}, ${f.mediaType}, ${f.url})`;
    });
    await this.runWorkflow("DOC_CHECK_WORKFLOW", { checkId, fileCount: files.length }, { id: checkId });
    return checkId;
  }

  // The Workflow calls this to save its result.
  finishCheck(checkId: string, docs: ReadDoc[], result: CheckOutcome) {
    const pick = (field: string) =>
      docs.flatMap((d) => d.fields).find((f) => f.name === field && f.verified)?.value;
    const ref =
      pick("bol_number") ?? pick("awb_number") ?? pick("po_number") ?? pick("load_number") ?? pick("pro_number") ?? "Unknown shipment";
    const count = (s: Status) => result.checks.filter((c) => c.status === s).length;
    this.sql`UPDATE checks SET
        status = 'complete',
        shipment_ref = ${ref},
        overall = ${result.overall},
        fails = ${count("fail")},
        reviews = ${count("review")},
        passes = ${count("pass")},
        doc_count = ${docs.length},
        doc_names = ${docs.map((d) => d.name).join(", ")},
        details = ${JSON.stringify({ checks: result.checks, docs })}
      WHERE id = ${checkId}`;
    this.sql`DELETE FROM check_files WHERE check_id = ${checkId}`;
  }

  private isBatch(id: string) {
    return this.sql<{ id: string }>`SELECT id FROM batches WHERE id = ${id}`.length > 0;
  }

  async onWorkflowComplete(_workflowName: string, workflowId: string) {
    if (this.isBatch(workflowId)) await this.postBatchSummary(workflowId);
    else await this.postCheckSummary(workflowId);
  }

  async onWorkflowError(_workflowName: string, workflowId: string, error: string) {
    if (this.isBatch(workflowId)) {
      this.sql`DELETE FROM check_files WHERE check_id = ${workflowId}`;
      this.refreshBoard();
      await this.postChatMessage(`That batch failed after its retries: ${error}. Nothing was filed, so please drop the documents again.`);
      return;
    }
    this.sql`UPDATE checks SET status = 'failed' WHERE id = ${workflowId}`;
    this.sql`DELETE FROM check_files WHERE check_id = ${workflowId}`;
    await this.postChatMessage(
      /4006|daily free allocation/i.test(error)
        ? "The daily Workers AI limit was reached, so these documents couldn't be read. It resets at 00:00 UTC (6 PM Central). Attach them again after that."
        : `That check failed after its retries: ${error}. No result was saved, so please attach the documents again.`
    );
  }

  // Code writes this summary, so it always matches the saved check.
  // Layout: verdict first, then what to fix, then what to check, then what passed.
  private async postCheckSummary(checkId: string) {
    const [row] = this.sql<{ shipment_ref: string; overall: Status; details: string }>`
      SELECT shipment_ref, overall, details FROM checks WHERE id = ${checkId}`;
    if (!row?.details) return;
    const { checks, docs } = JSON.parse(row.details) as { checks: CheckResult[]; docs: ReadDoc[] };
    await this.postChatMessage(formatSummary(row.shipment_ref, row.overall, checks, docs));
  }

  // ---------------- Board ----------------

  private plans(): PlanRow[] {
    return this.sql<{ plan: string }>`SELECT plan FROM shipments ORDER BY id`.map((r) => JSON.parse(r.plan) as PlanRow);
  }

  // Loads the pickup list from CSV text. Rows with the same shipment_id are replaced.
  @callable()
  async loadPickupList(csvText: string) {
    const { rows, problems, ignoredColumns } = parsePickupList(csvText);
    const now = new Date().toISOString();
    for (const r of rows) {
      this.sql`INSERT INTO shipments (id, plan, verdict, updated_at) VALUES (${r.shipment_id}, ${JSON.stringify(r)}, 'waiting', ${now})
        ON CONFLICT(id) DO UPDATE SET plan = excluded.plan, updated_at = excluded.updated_at`;
    }
    // Documents dropped before the list was loaded get another chance to match.
    const plans = this.plans();
    for (const d of this.sql<{ id: string; doc: string }>`SELECT id, doc FROM documents WHERE shipment_id IS NULL`) {
      const doc = JSON.parse(d.doc) as ReadDoc;
      if (doc.error) continue;
      const m = matchShipment(doc, plans);
      if (m.shipmentId) this.sql`UPDATE documents SET shipment_id = ${m.shipmentId}, note = ${m.matchedOn.join(", ")} WHERE id = ${d.id}`;
    }
    for (const p of plans) this.recheckShipment(p.shipment_id);
    this.refreshBoard();
    return { loaded: rows.length, problems, ignoredColumns };
  }

  @callable()
  async clearBoard() {
    this.sql`DELETE FROM shipments`;
    this.sql`DELETE FROM documents`;
    this.sql`DELETE FROM batches`;
    this.setState({ ...EMPTY_BOARD, updatedAt: new Date().toISOString() });
  }

  // Moves a document from the Unassigned pile (or another shipment) to a shipment.
  @callable()
  async assignDocument(docId: string, shipmentId: string) {
    const [old] = this.sql<{ shipment_id: string | null }>`SELECT shipment_id FROM documents WHERE id = ${docId}`;
    this.sql`UPDATE documents SET shipment_id = ${shipmentId}, note = 'Assigned by hand' WHERE id = ${docId}`;
    this.recheckShipment(shipmentId);
    if (old?.shipment_id) this.recheckShipment(old.shipment_id);
    this.refreshBoard();
  }

  @callable()
  async removeDocument(docId: string) {
    const [old] = this.sql<{ shipment_id: string | null }>`SELECT shipment_id FROM documents WHERE id = ${docId}`;
    this.sql`DELETE FROM documents WHERE id = ${docId}`;
    if (old?.shipment_id) this.recheckShipment(old.shipment_id);
    this.refreshBoard();
  }

  // The full result for one shipment, for the board's detail view.
  @callable()
  async getShipment(id: string) {
    const [row] = this.sql<{ plan: string; verdict: Verdict; result: string | null }>`
      SELECT plan, verdict, result FROM shipments WHERE id = ${id}`;
    if (!row) return null;
    const docs = this.sql<{ id: string; name: string; doc: string; note: string | null }>`
      SELECT id, name, doc, note FROM documents WHERE shipment_id = ${id} ORDER BY created_at`.map((d) => {
      const doc = JSON.parse(d.doc) as ReadDoc;
      return { id: d.id, name: d.name, type: shortDoc(doc.docType), note: d.note ?? "" };
    });
    const result = row.result ? (JSON.parse(row.result) as { overall: Status; checks: CheckResult[] }) : null;
    const readDocs = this.sql<{ doc: string }>`SELECT doc FROM documents WHERE shipment_id = ${id}`.map(
      (d) => JSON.parse(d.doc) as ReadDoc
    );
    return {
      plan: JSON.parse(row.plan) as PlanRow,
      verdict: row.verdict,
      docs,
      summary: result ? formatSummary(id, result.overall, result.checks, readDocs) : null
    };
  }

  // Runs every rule for one shipment: its plan row plus all its documents.
  recheckShipment(id: string) {
    const [row] = this.sql<{ plan: string }>`SELECT plan FROM shipments WHERE id = ${id}`;
    if (!row) return;
    const plan = JSON.parse(row.plan) as PlanRow;
    const docs = this.sql<{ doc: string }>`SELECT doc FROM documents WHERE shipment_id = ${id}`.map(
      (d) => JSON.parse(d.doc) as ReadDoc
    );
    const now = new Date().toISOString();
    if (!docs.length) {
      this.sql`UPDATE shipments SET verdict = 'waiting', result = NULL, updated_at = ${now} WHERE id = ${id}`;
      return;
    }
    const result = checkDocuments(docs, this.getSettings(), { stage: plan.status, mode: plan.mode, hazmat: plan.hazmat }, planToDoc(plan));
    this.sql`UPDATE shipments SET verdict = ${result.overall}, result = ${JSON.stringify(result)}, updated_at = ${now} WHERE id = ${id}`;
  }

  // Rebuilds the board and pushes it to the page.
  refreshBoard(busy: string | null = null, notice: string | null = null) {
    const rows: BoardRow[] = this.sql<{ id: string; plan: string; verdict: Verdict; result: string | null }>`
      SELECT id, plan, verdict, result FROM shipments`.map((s) => {
      const plan = JSON.parse(s.plan) as PlanRow;
      const result = s.result ? (JSON.parse(s.result) as { checks: CheckResult[]; missing: DocType[] }) : null;
      const types = this.sql<{ doc: string }>`SELECT doc FROM documents WHERE shipment_id = ${s.id}`.map(
        (d) => (JSON.parse(d.doc) as ReadDoc).docType
      );
      const first = result?.checks.find((c) => c.status === "fail") ?? result?.checks.find((c) => c.status === "review");
      return {
        id: s.id,
        pickupDate: plan.pickup_date,
        mode: plan.mode,
        stage: plan.status.replace("_", " "),
        carrier: plan.carrier,
        consignee: plan.consignee,
        verdict: s.verdict,
        fails: result?.checks.filter((c) => c.status === "fail").length ?? 0,
        reviews: result?.checks.filter((c) => c.status === "review").length ?? 0,
        topIssue: first?.headline ?? "",
        docs: [...new Set(types.map(shortDoc))],
        // Nothing received yet: everything required for this stage is missing.
        missing: (result ? result.missing : requiredFor(plan)).map(shortDoc)
      };
    });
    const order: Record<Verdict, number> = { fail: 0, review: 1, waiting: 2, pass: 3 };
    rows.sort((a, b) => order[a.verdict] - order[b.verdict] || a.pickupDate.localeCompare(b.pickupDate) || a.id.localeCompare(b.id));
    const unassigned: UnassignedDoc[] = this.sql<{ id: string; name: string; doc: string; note: string | null }>`
      SELECT id, name, doc, note FROM documents WHERE shipment_id IS NULL ORDER BY created_at`.map((d) => {
      const doc = JSON.parse(d.doc) as ReadDoc;
      return { id: d.id, name: d.name, type: shortDoc(doc.docType), refs: refsOf(doc), reason: d.note ?? "" };
    });
    this.setState({ rows, unassigned, busy, notice, updatedAt: new Date().toISOString() });
  }

  // The batch Workflow calls this after reading every file.
  fileBatch(batchId: string, docs: ReadDoc[]) {
    const plans = this.plans();
    const touched = new Set<string>();
    let matched = 0;
    const now = new Date().toISOString();
    // Files skipped because the daily AI limit ran out aren't filed at all:
    // they were never read, so they are simply dropped again later.
    const skipped = docs.filter((d) => d.error === QUOTA_NOTE);
    docs = docs.filter((d) => d.error !== QUOTA_NOTE);
    for (const doc of docs) {
      const m = doc.error ? { shipmentId: null, matchedOn: [], reason: `Couldn't read it: ${doc.error}` } : matchShipment(doc, plans);
      const note = m.shipmentId ? `Matched on ${m.matchedOn.join(", ")}` : m.reason ?? "";
      this.sql`INSERT INTO documents (id, batch_id, shipment_id, name, doc, note, created_at)
        VALUES (${crypto.randomUUID()}, ${batchId}, ${m.shipmentId}, ${doc.name}, ${JSON.stringify(doc)}, ${note}, ${now})`;
      if (m.shipmentId) {
        matched += 1;
        touched.add(m.shipmentId);
      }
    }
    for (const id of touched) this.recheckShipment(id);
    this.sql`UPDATE batches SET matched = ${matched}, unassigned = ${docs.length - matched}, skipped = ${skipped.length} WHERE id = ${batchId}`;
    this.sql`DELETE FROM check_files WHERE check_id = ${batchId}`;
    this.refreshBoard(
      null,
      skipped.length
        ? `${skipped.length} file${skipped.length === 1 ? " wasn't" : "s weren't"} read: the daily Workers AI limit was reached. It resets at 00:00 UTC (6 PM Central). Drop ${skipped.length === 1 ? "it" : "them"} again after that. Nothing else was lost.`
        : null
    );
  }

  private async postBatchSummary(batchId: string) {
    const [b] = this.sql<{ matched: number; unassigned: number; skipped: number | null }>`
      SELECT matched, unassigned, skipped FROM batches WHERE id = ${batchId}`;
    if (!b) return;
    if (b.skipped && !b.matched && !b.unassigned) {
      await this.postChatMessage(
        `### ⚠️ Daily AI limit reached\nNone of the ${b.skipped} files could be read today. The Workers AI free allowance resets at 00:00 UTC (6 PM Central). Drop them again after that. Nothing was lost.`
      );
      return;
    }
    const rows = this.state.rows;
    const n = (v: Verdict) => rows.filter((r) => r.verdict === v).length;
    const shipments = new Set(
      this.sql<{ shipment_id: string }>`SELECT DISTINCT shipment_id FROM documents WHERE batch_id = ${batchId} AND shipment_id IS NOT NULL`.map((r) => r.shipment_id)
    ).size;
    await this.postChatMessage(
      [
        `### 📋 Board updated`,
        `${b.matched + b.unassigned} documents read: ${b.matched} matched to ${shipments} shipment${shipments === 1 ? "" : "s"}${b.unassigned ? `, **${b.unassigned} unassigned**` : ""}.`,
        ...(b.skipped ? [`⚠️ ${b.skipped} more weren't read because the daily Workers AI limit was reached. Drop them again after 6 PM Central.`] : []),
        "",
        `🔴 ${n("fail")} on hold · 🟡 ${n("review")} to check · 🟢 ${n("pass")} ready · ⚪ ${n("waiting")} waiting on documents`,
        "",
        "Open the **Board** tab to see each shipment."
      ].join("\n")
    );
  }

  // Files for a batch arrive one per request, so large photos never hit a size limit.
  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.split("/").pop();
    if (request.method === "POST" && action === "batch-file") {
      const f = (await request.json()) as { batchId: string; idx: number; name: string; mediaType: string; data: string };
      if (!f.batchId || typeof f.idx !== "number" || !f.data) return Response.json({ error: "Missing file data." }, { status: 400 });
      if (f.data.length > MAX_FILE_CHARS) return Response.json({ error: `${f.name} is too large.` }, { status: 413 });
      this.sql`INSERT OR REPLACE INTO check_files (check_id, idx, name, media_type, data)
        VALUES (${f.batchId}, ${f.idx}, ${f.name}, ${f.mediaType}, ${f.data})`;
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && action === "batch-start") {
      const { batchId } = (await request.json()) as { batchId: string };
      const [c] = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM check_files WHERE check_id = ${batchId}`;
      if (!c?.n) return Response.json({ error: "No files were uploaded." }, { status: 400 });
      this.sql`INSERT OR REPLACE INTO batches (id, files, created_at) VALUES (${batchId}, ${c.n}, ${new Date().toISOString()})`;
      this.refreshBoard(`Reading ${c.n} file${c.n === 1 ? "" : "s"}. Photos and scans take a little longer.`);
      await this.runWorkflow("BATCH_WORKFLOW", { batchId }, { id: batchId });
      return Response.json({ ok: true, files: c.n });
    }
    return new Response("Not found", { status: 404 });
  }

  // Adds a message to the chat without asking the AI to write anything.
  private async postChatMessage(text: string) {
    const stable = await this.waitUntilStable({ timeout: 30_000 });
    if (!stable) return;
    await this.persistMessages([
      ...this.messages,
      { id: crypto.randomUUID(), role: "assistant", parts: [{ type: "text", text }] }
    ]);
  }

  // A reply written by code, streamed like an AI reply.
  private fixedReply(text: string) {
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        const id = crypto.randomUUID();
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: text });
        writer.write({ type: "text-end", id });
      }
    });
    return createUIMessageStreamResponse({ stream });
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    // Attached files start a check right away. The AI is not involved here.
    const last = this.messages[this.messages.length - 1];
    const files = (last?.role === "user" ? last.parts : []).filter(
      (p): p is FilePart => p.type === "file"
    );
    if (files.length) {
      if (files.length > MAX_FILES) return this.fixedReply(`That is more than ${MAX_FILES} files or pages. Please check fewer documents at a time.`);
      const tooBig = files.filter((f) => f.url.length > MAX_FILE_CHARS);
      if (tooBig.length) {
        return this.fixedReply(`${tooBig.map((f) => f.filename).join(", ")} is too large. Please attach a smaller file or a photo of each page.`);
      }
      await this.startCheck(files);
      return this.fixedReply(
        `Checking ${files.length} file${files.length > 1 ? "s" : ""}. Photos and scans take a little longer. The result will appear here when it's done.`
      );
    }

    // The chat model reads text only, so attached files become a short note.
    const history: UIMessage[] = this.messages.map((m) => ({
      ...m,
      parts: m.parts.map((p) =>
        p.type === "file" ? { type: "text" as const, text: `[Attached file: ${(p as FilePart).filename ?? "document"}]` } : p
      )
    }));

    const mcpTools = this.mcp.getAITools();
    const workersai = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersai("@cf/zai-org/glm-4.7-flash", { sessionAffinity: this.sessionAffinity }),
      system: SYSTEM_PROMPT,
      messages: pruneMessages({
        messages: await convertToModelMessages(history),
        toolCalls: "before-last-2-messages",
        reasoning: "before-last-message"
      }),
      tools: {
        ...mcpTools,

        // Reads past checks from memory
        getCheckHistory: tool({
          description: "List document checks from the last N days, with totals. Optionally only pass, fail, or review.",
          inputSchema: z.object({
            days: z.number().min(1).max(365).default(7),
            status: z.enum(["any", "pass", "fail", "review"]).default("any")
          }),
          execute: async ({ days, status }) => {
            const since = new Date(Date.now() - days * 86_400_000).toISOString();
            const rows = this.sql<{
              shipment_ref: string; overall: Status; fails: number; reviews: number;
              doc_count: number; doc_names: string; details: string; created_at: string;
            }>`SELECT shipment_ref, overall, fails, reviews, doc_count, doc_names, details, created_at
              FROM checks
              WHERE status = 'complete' AND created_at >= ${since}
                AND (${status} = 'any' OR overall = ${status})
              ORDER BY created_at DESC LIMIT 50`;
            const totals = this.sql<{ overall: string; shipments: number }>`
              SELECT overall, COUNT(*) AS shipments FROM checks
              WHERE status = 'complete' AND created_at >= ${since}
              GROUP BY overall`;
            return {
              days,
              totals,
              shipments: rows.map((r) => ({
                shipment: r.shipment_ref,
                result: r.overall,
                failedChecks: (JSON.parse(r.details).checks as CheckResult[])
                  .filter((c) => c.status === "fail")
                  .map((c) => c.headline ?? c.label),
                needsReview: r.reviews,
                documents: r.doc_names,
                checkedAt: r.created_at
              }))
            };
          }
        }),

        // Reads one shipment's full result from memory
        getCheckDetails: tool({
          description: "Get the full result of the latest check for one shipment by BOL, PO, or load number.",
          inputSchema: z.object({ shipmentRef: z.string() }),
          execute: async ({ shipmentRef }) => {
            const [row] = this.sql<{ shipment_ref: string; overall: string; details: string; created_at: string }>`
              SELECT shipment_ref, overall, details, created_at FROM checks
              WHERE status = 'complete' AND (shipment_ref LIKE ${"%" + shipmentRef + "%"} OR details LIKE ${"%" + shipmentRef + "%"})
              ORDER BY created_at DESC LIMIT 1`;
            if (!row) return { found: false };
            const { checks } = JSON.parse(row.details) as { checks: CheckResult[] };
            return {
              found: true,
              shipment: row.shipment_ref,
              result: row.overall,
              checkedAt: row.created_at,
              checks: checks.map((c) => ({
                status: c.status,
                check: c.status === "pass" ? c.label : c.headline,
                values: c.values,
                whatToDo: c.action,
                detail: c.detail,
                linesFromDocuments: c.evidence.map((e) => `${e.doc}${e.field ? ` (${e.field})` : ""}: "${e.quote}"`)
              }))
            };
          }
        }),

        // Reads the board: every shipment on the pickup list and its status
        getBoard: tool({
          description:
            "Get the readiness board: every shipment on the pickup list with its status, problems, documents received, and documents missing, plus unassigned documents.",
          inputSchema: z.object({}),
          execute: async () => {
            const state = this.state;
            if (!state.rows.length) return { note: "No pickup list is loaded. Load one on the Board tab." };
            return {
              shipments: state.rows.map((r) => {
                const [row] = this.sql<{ result: string | null }>`SELECT result FROM shipments WHERE id = ${r.id}`;
                const checks = row?.result ? (JSON.parse(row.result) as { checks: CheckResult[] }).checks : [];
                return {
                  shipment: r.id,
                  pickupDate: r.pickupDate,
                  mode: r.mode,
                  stage: r.stage,
                  carrier: r.carrier,
                  status: { fail: "HOLD", review: "CHECK", pass: "READY", waiting: "WAITING ON DOCUMENTS" }[r.verdict],
                  problems: checks.filter((c) => c.status === "fail").map((c) => c.headline),
                  toCheck: checks.filter((c) => c.status === "review").map((c) => c.headline),
                  documentsReceived: r.docs,
                  documentsMissing: r.missing
                };
              }),
              unassignedDocuments: state.unassigned.map((u) => ({ name: u.name, type: u.type, refs: u.refs, why: u.reason }))
            };
          }
        }),

        listRules: tool({
          description: "List what the document checker looks at and the current settings.",
          inputSchema: z.object({}),
          execute: async () => ({ rules: RULES, settings: this.getSettings() })
        }),

        // Changes a setting, but only after a person approves it
        saveWeightTolerance: tool({
          description: "Change the weight tolerance percent. Gaps up to this go to review instead of fail. The user must approve this.",
          inputSchema: z.object({ percent: z.number().min(0).max(10) }),
          needsApproval: async () => true,
          execute: async ({ percent }) => {
            this.sql`INSERT OR REPLACE INTO settings (key, value) VALUES ('weightReviewPct', ${percent})`;
            return { saved: { weightReviewPct: percent } };
          }
        })
      },
      stopWhen: stepCountIs(5),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (await routeAgentRequest(request, env)) || new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
