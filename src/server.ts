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
import type { CheckResult, Status } from "./checks/types";
import type { ReadDoc } from "./workflow";
import { formatSummary } from "./checks/summary";

// Cloudflare needs the Workflow exported from this main file.
export { DocCheckWorkflow } from "./workflow";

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


export class ChatAgent extends AIChatAgent<Env> {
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

  async onWorkflowComplete(_workflowName: string, workflowId: string) {
    await this.postCheckSummary(workflowId);
  }

  async onWorkflowError(_workflowName: string, workflowId: string, error: string) {
    this.sql`UPDATE checks SET status = 'failed' WHERE id = ${workflowId}`;
    this.sql`DELETE FROM check_files WHERE check_id = ${workflowId}`;
    await this.postChatMessage(
      `That check failed after its retries: ${error}. No result was saved, so please attach the documents again.`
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
