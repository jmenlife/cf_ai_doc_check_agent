// Runs in the browser. Gets each attached file ready to check:
// photos are shrunk, text PDFs are sent as is, and scanned or very large
// PDFs are turned into one image per page for the vision model.

export type ReadyFile = { type: "file"; mediaType: string; url: string; filename: string };

const MAX_SIDE = 1600;
const MAX_PAGES = 5;
// Keeps each file under the 2 MB Durable Object storage limit once encoded.
const MAX_PDF_BYTES = 1_300_000;
// A text PDF has at least this many characters on its pages.
const MIN_PDF_TEXT = 40;

export const ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,.txt,image/*,application/pdf,text/plain";

export function isSupported(file: File) {
  return (
    file.type.startsWith("image/") ||
    file.type === "application/pdf" ||
    file.type === "text/plain" ||
    /\.(pdf|png|jpe?g|webp|txt)$/i.test(file.name)
  );
}

function readAsDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function canvasToJpeg(width: number, height: number, draw: (ctx: CanvasRenderingContext2D) => void | Promise<void>) {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  return Promise.resolve(draw(ctx)).then(() => canvas.toDataURL("image/jpeg", 0.85));
}

async function shrinkImage(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`${file.name} could not be opened. Try JPG or PNG.`));
      el.src = url;
    });
    return await canvasToJpeg(img.width, img.height, (ctx) => ctx.drawImage(img, 0, 0));
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function loadPdfJs() {
  const pdfjs = await import("pdfjs-dist");
  const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

type PdfItem = { str: string; x: number; y: number; width: number };

// Rebuilds the page's lines from where each piece of text sits, so labels
// and values stay on their own lines instead of running together.
function layoutText(items: PdfItem[]): string {
  const rows = new Map<number, PdfItem[]>();
  for (const it of items) {
    if (!it.str.trim()) continue;
    const key = Math.round(it.y / 3);
    rows.set(key, [...(rows.get(key) ?? []), it]);
  }
  return [...rows.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([, row]) => {
      row.sort((a, b) => a.x - b.x);
      let line = "";
      let end = -Infinity;
      for (const it of row) {
        const gap = it.x - end;
        line += end === -Infinity ? "" : gap > 12 ? "    " : gap > 1 ? " " : "";
        line += it.str;
        end = it.x + it.width;
      }
      return line;
    })
    .join("\n");
}

async function preparePdf(file: File): Promise<ReadyFile[]> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const pdfjs = await loadPdfJs();
  const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  const pageCount = Math.min(pdf.numPages, MAX_PAGES);

  // Read the text layer, keeping each line separate.
  let text = "";
  try {
    const pages: string[] = [];
    for (let p = 1; p <= pageCount; p++) {
      const content = await (await pdf.getPage(p)).getTextContent();
      const items = content.items
        .filter((i) => "str" in i)
        .map((i) => {
          const t = i as { str: string; transform: number[]; width: number };
          return { str: t.str, x: t.transform[4], y: t.transform[5], width: t.width };
        });
      pages.push(layoutText(items));
    }
    text = pages.join("\n\n--- next page ---\n\n");
  } catch {
    // If the page can't read the text, Workers AI converts the PDF instead.
    if (bytes.length <= MAX_PDF_BYTES) {
      return [{ type: "file", mediaType: "application/pdf", url: await readAsDataUri(file), filename: file.name }];
    }
  }

  // A normal PDF: send its text, with line breaks kept.
  if (text.replace(/\s/g, "").length >= MIN_PDF_TEXT) {
    return [{ type: "file", mediaType: "text/plain", url: await readAsDataUri(new Blob([text], { type: "text/plain" })), filename: file.name }];
  }

  // A scan: one image per page, read by the vision models.
  const base = file.name.replace(/\.pdf$/i, "");
  const pages: ReadyFile[] = [];
  for (let p = 1; p <= pageCount; p++) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 2 });
    const url = await canvasToJpeg(viewport.width, viewport.height, (ctx) =>
      page.render({ canvas: ctx.canvas, canvasContext: ctx, viewport }).promise
    );
    pages.push({
      type: "file",
      mediaType: "image/jpeg",
      url,
      filename: pdf.numPages > 1 ? `${base} page ${p}.jpg` : `${base}.jpg`
    });
  }
  return pages;
}

export async function prepareFile(file: File): Promise<ReadyFile[]> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return preparePdf(file);
  if (file.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(file.name)) {
    return [{ type: "file", mediaType: "image/jpeg", url: await shrinkImage(file), filename: file.name }];
  }
  return [{ type: "file", mediaType: "text/plain", url: await readAsDataUri(new Blob([await file.text()], { type: "text/plain" })), filename: file.name }];
}

// Sample documents become text files, the same as an upload.
export function textToFile(name: string, text: string): ReadyFile {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return { type: "file", mediaType: "text/plain", url: `data:text/plain;base64,${btoa(bin)}`, filename: name };
}
