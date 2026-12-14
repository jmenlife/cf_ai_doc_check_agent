// The Board tab: load the pickup list, drop documents for many shipments
// at once, and see which shipments are ready, on hold, or waiting.

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Text } from "@cloudflare/kumo";
import { Streamdown } from "streamdown";
import {
  CaretDownIcon,
  CaretRightIcon,
  DownloadSimpleIcon,
  FileArrowUpIcon,
  ListChecksIcon,
  TrashIcon,
  TrayArrowDownIcon,
  XIcon
} from "@phosphor-icons/react";
import { ACCEPT, isSupported, prepareFile } from "./prepare-files";
import { SAMPLE_PICKUP_LIST, TEMPLATE_PICKUP_LIST } from "./checks/plan";
import type { BoardRow, BoardState, Verdict } from "./server";

type ShipmentDetail = {
  verdict: Verdict;
  docs: { id: string; name: string; type: string; note: string }[];
  summary: string | null;
} | null;

type BoardAgent = {
  name: string;
  stub: {
    loadPickupList(csv: string): Promise<{ loaded: number; problems: string[]; ignoredColumns: string[] }>;
    clearBoard(): Promise<void>;
    assignDocument(docId: string, shipmentId: string): Promise<void>;
    removeDocument(docId: string): Promise<void>;
    getShipment(id: string): Promise<ShipmentDetail>;
  };
};

const VERDICT: Record<Verdict, { icon: string; label: string; tone: string }> = {
  fail: { icon: "🔴", label: "Hold", tone: "text-red-600" },
  review: { icon: "🟡", label: "Check", tone: "text-amber-600" },
  pass: { icon: "🟢", label: "Ready", tone: "text-green-600" },
  waiting: { icon: "⚪", label: "Waiting", tone: "text-kumo-subtle" }
};

// Dropped folders are opened and every file inside is used, including subfolders.
// The folder list has to be read right away, before the browser clears the drop.
async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => e !== null);
  if (!entries.length) return [...dt.files];
  const out: File[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      out.push(await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)));
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      let batch: FileSystemEntry[];
      do {
        batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
        for (const e of batch) await walk(e);
      } while (batch.length);
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

const csvHref = (text: string) => `data:text/csv;charset=utf-8,${encodeURIComponent(text)}`;

export function Board({ agent, board, connected }: { agent: BoardAgent; board: BoardState; connected: boolean }) {
  const [message, setMessage] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<ShipmentDetail>(null);
  const [dragging, setDragging] = useState(false);
  const csvRef = useRef<HTMLInputElement>(null);
  const filesRef = useRef<HTMLInputElement>(null);

  const loadList = useCallback(
    async (text: string) => {
      setMessage(null);
      const r = await agent.stub.loadPickupList(text);
      const notes = [
        ...r.problems,
        r.ignoredColumns.length ? `Ignored columns: ${r.ignoredColumns.join(", ")}.` : ""
      ].filter(Boolean);
      setMessage({
        tone: r.problems.length || !r.loaded ? "warn" : "ok",
        text: `Loaded ${r.loaded} shipment${r.loaded === 1 ? "" : "s"}.${notes.length ? " " + notes.join(" ") : ""}`
      });
    },
    [agent]
  );

  // Files are prepared in the browser (photos shrunk, scans split into pages),
  // then sent one per request so large batches never hit a size limit.
  const uploadDocs = useCallback(
    async (files: File[]) => {
      // Hidden system files like .DS_Store are skipped quietly.
      const docs = files.filter((f) => !f.name.startsWith(".") && isSupported(f));
      if (!docs.length) {
        setMessage({
          tone: "warn",
          text: files.length
            ? `None of those ${files.length} item${files.length === 1 ? " is" : "s are"} a PDF, photo, or text file.`
            : "Nothing was dropped. Try selecting the files with Choose files."
        });
        return;
      }
      setMessage(null);
      setUploading(`Preparing ${docs.length} file${docs.length === 1 ? "" : "s"}...`);
      const batchId = crypto.randomUUID();
      const base = `/agents/chat-agent/${encodeURIComponent(agent.name)}`;
      try {
        let idx = 0;
        for (const [n, file] of docs.entries()) {
          setUploading(`Preparing and uploading ${n + 1} of ${docs.length}: ${file.name}`);
          for (const part of await prepareFile(file)) {
            const res = await fetch(`${base}/batch-file`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ batchId, idx: idx++, name: part.filename, mediaType: part.mediaType, data: part.url })
            });
            if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Upload failed (${res.status})`);
          }
        }
        const start = await fetch(`${base}/batch-start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ batchId })
        });
        if (!start.ok) throw new Error(((await start.json().catch(() => ({}))) as { error?: string }).error ?? "Couldn't start the check.");
      } catch (e) {
        setMessage({ tone: "warn", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setUploading(null);
      }
    },
    [agent]
  );

  const toggle = useCallback(
    async (id: string) => {
      if (open === id) {
        setOpen(null);
        return;
      }
      setOpen(id);
      setDetail(null);
      setDetail(await agent.stub.getShipment(id));
    },
    [agent, open]
  );

  // Keep the open detail fresh when the board changes.
  useEffect(() => {
    if (open) void agent.stub.getShipment(open).then(setDetail);
  }, [board.updatedAt, open, agent]);

  const count = (v: Verdict) => board.rows.filter((r) => r.verdict === v).length;
  const busy = uploading ?? board.busy;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-6xl mx-auto px-5 py-6 space-y-5">
        {/* Step 1: pickup list */}
        <section className="rounded-xl border border-kumo-line bg-kumo-base p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <Text bold>1. Pickup list</Text>
              <Text size="sm" variant="secondary">
                What was booked. Documents are checked against it.
              </Text>
            </div>
            <div className="flex gap-2 flex-wrap">
              <Button variant="primary" icon={<FileArrowUpIcon size={16} />} disabled={!connected} onClick={() => csvRef.current?.click()}>
                Upload CSV
              </Button>
              <Button variant="secondary" disabled={!connected} onClick={() => loadList(SAMPLE_PICKUP_LIST)}>
                Load sample list
              </Button>
              <a href={csvHref(TEMPLATE_PICKUP_LIST)} download="pickup-list-template.csv">
                <Button variant="ghost" icon={<DownloadSimpleIcon size={16} />}>
                  Template
                </Button>
              </a>
              {board.rows.length > 0 && (
                <Button
                  variant="ghost"
                  icon={<TrashIcon size={16} />}
                  onClick={() => {
                    if (confirm("Clear the pickup list and every document on the board?")) void agent.stub.clearBoard();
                  }}
                >
                  Clear board
                </Button>
              )}
            </div>
          </div>
          <input
            ref={csvRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) await loadList(await f.text());
            }}
          />
        </section>

        {/* Step 2: drop documents */}
        <section
          className={`rounded-xl border-2 border-dashed p-6 text-center transition-colors ${
            dragging ? "border-kumo-brand bg-kumo-brand/5" : "border-kumo-line bg-kumo-base"
          }`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void filesFromDrop(e.dataTransfer).then(uploadDocs);
          }}
        >
          <TrayArrowDownIcon size={28} className="mx-auto text-kumo-subtle" />
          <div>
            <Text bold>2. Drop documents for any shipment</Text>
          </div>
          <Text size="sm" variant="secondary">
            BOLs, rate cons, PODs, invoices, air waybills. PDFs, photos, or text, in any order. Whole folders work too. Each one is
            matched to its shipment by BOL, AWB, load, Pro, or PO number.
          </Text>
          <div className="mt-3 flex justify-center">
            <Button variant="secondary" disabled={!connected || !!busy} onClick={() => filesRef.current?.click()}>
              Choose files
            </Button>
          </div>
          <input
            ref={filesRef}
            type="file"
            multiple
            accept={ACCEPT}
            className="hidden"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              void uploadDocs(files);
            }}
          />
          {busy && <p className="mt-3 text-sm text-kumo-brand animate-pulse">{busy}</p>}
        </section>

        {board.notice && (
          <div className="rounded-lg px-4 py-3 text-sm bg-amber-500/10 text-amber-800 border border-amber-500/30">⚠️ {board.notice}</div>
        )}

        {message && (
          <div
            className={`rounded-lg px-4 py-2 text-sm flex justify-between gap-3 ${
              message.tone === "ok" ? "bg-green-500/10 text-green-700" : "bg-amber-500/10 text-amber-700"
            }`}
          >
            <span>{message.text}</span>
            <button type="button" onClick={() => setMessage(null)} aria-label="Dismiss">
              <XIcon size={14} />
            </button>
          </div>
        )}

        {/* Step 3: the board */}
        <section className="rounded-xl border border-kumo-line bg-kumo-base overflow-hidden">
          <div className="flex items-center justify-between flex-wrap gap-2 px-4 py-3 border-b border-kumo-line">
            <div className="flex items-center gap-2">
              <ListChecksIcon size={18} />
              <Text bold>3. Readiness board</Text>
            </div>
            <div className="text-sm text-kumo-default flex gap-4">
              <span>🔴 {count("fail")} on hold</span>
              <span>🟡 {count("review")} to check</span>
              <span>🟢 {count("pass")} ready</span>
              <span>⚪ {count("waiting")} waiting</span>
            </div>
          </div>

          {board.rows.length === 0 ? (
            <div className="p-8 text-center">
              <Text variant="secondary">No pickup list yet. Upload a CSV, or click "Load sample list" to try it with the test shipments.</Text>
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase tracking-wide text-kumo-subtle bg-kumo-control/50">
                <tr>
                  <th className="px-4 py-2 w-28">Status</th>
                  <th className="px-2 py-2">Shipment</th>
                  <th className="px-2 py-2">Pickup</th>
                  <th className="px-2 py-2">Carrier</th>
                  <th className="px-2 py-2">Documents</th>
                  <th className="px-2 py-2">What needs attention</th>
                </tr>
              </thead>
              <tbody>
                {board.rows.map((r) => (
                  <Row key={r.id} row={r} open={open === r.id} detail={open === r.id ? detail : null} onToggle={() => toggle(r.id)} agent={agent} />
                ))}
              </tbody>
            </table>
          )}
        </section>

        {/* Unassigned pile */}
        {board.unassigned.length > 0 && (
          <section className="rounded-xl border border-amber-500/40 bg-kumo-base overflow-hidden">
            <div className="px-4 py-3 border-b border-kumo-line">
              <Text bold>📥 Unassigned documents ({board.unassigned.length})</Text>
              <Text size="sm" variant="secondary">
                These didn't match a shipment on the pickup list. Pick the right shipment, or remove them.
              </Text>
            </div>
            <table className="w-full text-sm">
              <tbody>
                {board.unassigned.map((u) => (
                  <tr key={u.id} className="border-t border-kumo-line align-top">
                    <td className="px-4 py-3">
                      <div className="font-medium text-kumo-default">{u.name}</div>
                      <div className="text-xs text-kumo-subtle">
                        {u.type} · {u.refs}
                      </div>
                    </td>
                    <td className="px-2 py-3 text-kumo-subtle">{u.reason}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <select
                        className="rounded-md border border-kumo-line bg-kumo-base px-2 py-1 text-sm"
                        defaultValue=""
                        onChange={(e) => {
                          if (e.target.value) void agent.stub.assignDocument(u.id, e.target.value);
                        }}
                      >
                        <option value="" disabled>
                          Assign to...
                        </option>
                        {board.rows.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.id} · {r.consignee}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="ml-2 text-kumo-subtle hover:text-red-600"
                        aria-label={`Remove ${u.name}`}
                        onClick={() => void agent.stub.removeDocument(u.id)}
                      >
                        <TrashIcon size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        <div className="text-xs text-kumo-subtle text-center">
          Need a list format? <a className="underline" href={csvHref(SAMPLE_PICKUP_LIST)} download="sample-pickup-list.csv">Download the sample list</a>{" "}
          and replace the rows with your own.
        </div>
      </div>
    </div>
  );
}

function Row({
  row,
  open,
  detail,
  onToggle,
  agent
}: {
  row: BoardRow;
  open: boolean;
  detail: ShipmentDetail;
  onToggle: () => void;
  agent: BoardAgent;
}) {
  const v = VERDICT[row.verdict];
  const more = row.fails + row.reviews - (row.topIssue ? 1 : 0);
  return (
    <>
      <tr className="border-t border-kumo-line align-top cursor-pointer hover:bg-kumo-control/40" onClick={onToggle}>
        <td className={`px-4 py-3 font-semibold whitespace-nowrap ${v.tone}`}>
          <span className="inline-flex items-center gap-1">
            {open ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
            {v.icon} {v.label}
          </span>
        </td>
        <td className="px-2 py-3">
          <div className="font-medium text-kumo-default">{row.id}</div>
          <div className="text-xs text-kumo-subtle">
            {row.consignee} · {row.mode} · {row.stage}
          </div>
        </td>
        <td className="px-2 py-3 whitespace-nowrap">{row.pickupDate}</td>
        <td className="px-2 py-3">{row.carrier}</td>
        <td className="px-2 py-3">
          <div className="flex flex-wrap gap-1">
            {row.docs.map((d) => (
              <span key={d} className="rounded bg-green-500/10 text-green-700 px-1.5 py-0.5 text-xs">
                ✓ {d}
              </span>
            ))}
            {row.missing.map((d) => (
              <span key={d} className="rounded bg-red-500/10 text-red-700 px-1.5 py-0.5 text-xs">
                ✗ {d}
              </span>
            ))}
          </div>
        </td>
        <td className="px-2 py-3 text-kumo-default">
          {row.verdict === "waiting" ? (
            <span className="text-kumo-subtle">No documents yet</span>
          ) : row.topIssue ? (
            <>
              {row.topIssue}
              {more > 0 && <span className="text-kumo-subtle"> · +{more} more</span>}
            </>
          ) : (
            <span className="text-green-700">All checks passed</span>
          )}
        </td>
      </tr>
      {open && (
        <tr className="border-t border-kumo-line bg-kumo-elevated/40">
          <td colSpan={6} className="px-6 py-4">
            {!detail ? (
              <Text variant="secondary">Loading...</Text>
            ) : (
              <div className="grid md:grid-cols-[1fr_260px] gap-6">
                <div>
                  {detail.summary ? (
                    <Streamdown className="sd-theme" controls={false}>
                      {detail.summary}
                    </Streamdown>
                  ) : (
                    <Text variant="secondary">No documents yet. Drop them above and they'll be matched to this shipment.</Text>
                  )}
                </div>
                <div>
                  <Text size="sm" bold>
                    Documents on this shipment
                  </Text>
                  <ul className="mt-2 space-y-2">
                    {detail.docs.map((d) => (
                      <li key={d.id} className="text-xs">
                        <div className="flex justify-between gap-2">
                          <span className="font-medium text-kumo-default">
                            {d.type}: {d.name}
                          </span>
                          <button
                            type="button"
                            className="text-kumo-subtle hover:text-red-600"
                            title="Remove from this shipment"
                            onClick={(e) => {
                              e.stopPropagation();
                              void agent.stub.removeDocument(d.id);
                            }}
                          >
                            <TrashIcon size={12} />
                          </button>
                        </div>
                        <div className="text-kumo-subtle">{d.note}</div>
                      </li>
                    ))}
                    {!detail.docs.length && <li className="text-xs text-kumo-subtle">None yet</li>}
                  </ul>
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
