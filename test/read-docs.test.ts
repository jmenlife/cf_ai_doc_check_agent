import { describe, expect, it } from "vitest";
import { isQuotaError, QUOTA_NOTE, readDocuments } from "../src/read-docs";

// A pretend Workflow step: runs the code, retrying like Cloudflare does, then throws.
const step = {
  do: async (_name: string, a: unknown, b?: unknown) => {
    const run = (typeof a === "function" ? a : b) as () => Promise<unknown>;
    let last: unknown;
    for (let i = 0; i < 2; i++) {
      try {
        return await run();
      } catch (e) {
        last = e;
      }
    }
    throw last;
  }
} as never;

const files = (list: { name: string; mediaType: string; data: string }[]) => ({
  getCheckFileNames: () => list.map((f, idx) => ({ idx, name: f.name })),
  getCheckFile: (_id: string, idx: number) => list[idx] ?? null
});

const text = (s: string) => `data:text/plain;base64,${btoa(s)}`;

describe("a bad file never sinks the batch", () => {
  it("recognizes the daily limit error", () => {
    expect(isQuotaError(new Error("4006: you have used up your daily free allocation of 10,000 neurons"))).toBe(true);
    expect(isQuotaError(new Error("internal error"))).toBe(false);
  });

  it("marks files skipped by the daily limit and keeps going", async () => {
    const ai = { run: async () => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); } } as never;
    const docs = await readDocuments(step, files([
      { name: "photo.jpg", mediaType: "image/jpeg", data: "data:image/jpeg;base64,AAAA" },
      { name: "bol.txt", mediaType: "text/plain", data: text("BILL OF LADING\nBOL No.: DH-1") }
    ]), ai, "batch");
    expect(docs).toHaveLength(2);
    expect(docs.every((d) => d.error === QUOTA_NOTE)).toBe(true);
  });

  it("marks a file that keeps failing as unreadable instead of throwing", { timeout: 30_000 }, async () => {
    const ai = { run: async () => { throw new Error("internal error"); } } as never;
    const docs = await readDocuments(step, files([{ name: "photo.jpg", mediaType: "image/jpeg", data: "data:image/jpeg;base64,AAAA" }]), ai, "b");
    expect(docs[0].error).toContain("internal error");
  });
});
