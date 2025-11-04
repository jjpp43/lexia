// app/page.tsx
/**
 * State kept here:
 * - images: Blob[]                         (raw PDFs the user uploaded — optional)
 * - ocrPages: OcrPage[]                    (page previews + blobs for OCR)
 * - ocrResult: OcrTextPage[]               (OCR text per page)
 * - style: { fontFamily, fontSize, ... }   (viewer typography)
 * - hasPaid: boolean                       (set by Stripe success or webhook)
 * - isProcessing: boolean                  (global "working" state for UX)
 * - pagination: currentPage, totalPages
 *
 * Client improvements:
 * - Batches OCR uploads to avoid huge payloads / memory spikes.
 * - Shows OCR progress and allows cancel.
 * - Uses adaptive preview scale to keep PNG size reasonable.
 */

"use client";

import { useMemo, useState, useCallback, ChangeEvent, useRef } from "react";
import { pdfToImagePages, type ImagePage } from "../lib/pdfToImage";

type LayoutPoint = { x: number; y: number };
type LayoutLine = { text: string; box: LayoutPoint[]; confidence?: number };
type LayoutBlock = {
  type: string; // e.g., "title" | "text" | "list" | "table" | "figure"
  bbox?: number[]; // [x1,y1,x2,y2] (optional)
  lines: LayoutLine[];
};
type BlockLine = {
  text: string;
  box: { x: number; y: number }[];
  confidence?: number;
};
type OcrBlock = {
  type: string; // e.g., "title", "paragraph", "list", "figure", "table"
  bbox?: number[]; // [x1,y1,x2,y2]
  lines: BlockLine[];
};

type OcrTextPage = {
  pageNumber: number;
  text: string; // fallback / simple mode
  lines?: BlockLine[]; // simple mode
  blocks?: OcrBlock[]; // ✨ PP-Structure (layout) mode
  overlayPngBase64?: string; // (optional) server-drawn overlay
};

type OcrPage = {
  pageNumber: number;
  imgUrl: string; // base64 for UI
  blob: Blob; // PNG for OCR uploads
};

// -- [START] Helpers to combine lines into groups --
type XY = [number, number];
type XYXY = [number, number, number, number];
// -- [END] Helpers to combine lines into groups --

const TYPE_COLORS: Record<string, string> = {
  title: "#2563eb", // blue
  header: "#2563eb",
  paragraph: "#22c55e", // green
  text: "#22c55e",
  list: "#f59e0b", // amber
  table: "#ef4444", // red
  figure: "#8b5cf6", // violet
};

const FONT_STACKS: Record<string, string> = {
  system:
    "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial",
  inter:
    "var(--font-inter), ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial",
  atkinson:
    "var(--font-atkinson), ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial",
  openSans:
    "var(--font-open-sans), ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial",
};

const FREE_PAGE_LIMIT = Number(process.env.NEXT_PUBLIC_FREE_PAGE_LIMIT || 3);
const DEFAULT_BATCH_SIZE = Number(process.env.NEXT_PUBLIC_OCR_BATCH_SIZE || 6);

// simple chunk helper
function chunk<T>(arr: T[], n: number) {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// -- [START] Helper functions to group texts --
function quadToXYXY(quad: XY[]): XYXY {
  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
function mergeXYXY(a: XYXY, b: XYXY): XYXY {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}
function padXYXY(
  [x1, y1, x2, y2]: XYXY,
  pad: number,
  w: number,
  h: number
): XYXY {
  return [
    Math.max(0, x1 - pad),
    Math.max(0, y1 - pad),
    Math.min(w, x2 + pad),
    Math.min(h, y2 + pad),
  ];
}
function xyxyToXYWH([x1, y1, x2, y2]: XYXY) {
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}
// -- [END] Helper functions to group texts --

// -- [START] Helper functions to organize 'Accessible texts'
function minYOfQuad(quad: { x: number; y: number }[]) {
  return Math.min(...quad.map((p) => p.y));
}
function minXOfQuad(quad: { x: number; y: number }[]) {
  return Math.min(...quad.map((p) => p.x));
}
function blockTop(b: OcrBlock): number {
  if (b.lines?.length) {
    const ys = b.lines
      .filter((l) => l.box?.length)
      .map((l) => minYOfQuad(l.box));
    if (ys.length) return Math.min(...ys);
  }
  // fallback: bbox [x1,y1,x2,y2]
  if (Array.isArray(b.bbox) && b.bbox.length === 4) return b.bbox[1];
  return Number.POSITIVE_INFINITY;
}
function blockLeft(b: OcrBlock): number {
  if (b.lines?.length) {
    const xs = b.lines
      .filter((l) => l.box?.length)
      .map((l) => minXOfQuad(l.box));
    if (xs.length) return Math.min(...xs);
  }
  if (Array.isArray(b.bbox) && b.bbox.length === 4) return b.bbox[0];
  return Number.POSITIVE_INFINITY;
}
// -- [END] Helper functions to organize 'Accessible texts'

export default function Home() {
  // ---------- App State ----------
  const [images, setImages] = useState<Blob[]>([]);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const onImgLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const el = e.currentTarget;
    // naturalWidth/Height match the coordinate system of PaddleOCR boxes
    setImgDims({ w: el.naturalWidth, h: el.naturalHeight });
  };
  const [ocrPages, setOcrPages] = useState<OcrPage[]>([]);
  const [ocrResult, setOcrResult] = useState<OcrTextPage[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [hasPaid, setHasPaid] = useState(false);

  const [hoverId, setHoverId] = useState<string | null>(null);
  const [showOverlay, setShowOverlay] = useState(true);

  // Batching/progress/cancel
  const [ocrProgress, setOcrProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const ocrAbortRef = useRef<AbortController | null>(null);
  const BATCH_SIZE = DEFAULT_BATCH_SIZE;

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const totalPages = ocrPages.length;

  const goTo = useCallback(
    (n: number) => {
      if (totalPages === 0) return;
      const clamped = Math.max(1, Math.min(totalPages, n));
      setCurrentPage(clamped);
    },
    [totalPages]
  );

  const nextPage = useCallback(() => {
    if (totalPages === 0) return;
    setCurrentPage((p) => Math.min(totalPages, p + 1));
  }, [totalPages]);

  const prevPage = useCallback(() => {
    if (totalPages === 0) return;
    setCurrentPage((p) => Math.max(1, p - 1));
  }, [totalPages]);

  const [style, setStyle] = useState({
    fontFamily: "system", // key into FONT_STACKS
    fontSize: 18,
    letterSpacing: 0,
    lineHeight: 1.6,
    maxWidth: 720,
  });

  // ---------- Handlers ----------
  const handleFiles = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;

      setIsProcessing(true);
      try {
        // Adaptive scale to keep PNG memory reasonable
        // If the user hasn't paid and we cap pages, we can keep 1.8 scale.
        // If many pages (pro later), reduce scale.
        // (We don't yet know real page count before rendering; pick a safe default)
        const estPages = hasPaid ? 12 : FREE_PAGE_LIMIT;
        const scale = estPages > 8 ? 1.2 : 1.8;

        const pages: ImagePage[] = await pdfToImagePages(file, {
          scale,
          maxPages: hasPaid ? undefined : FREE_PAGE_LIMIT,
        });

        // Keep original PDF if you may need it; otherwise you can clear later
        setImages([file]);

        // Normalize to OcrPage
        setOcrPages(
          pages.map((p) => ({
            pageNumber: p.pageNumber,
            imgUrl: p.imgUrl,
            blob: p.blob,
          }))
        );

        setOcrResult([]);
        setCurrentPage(1);
      } catch (err) {
        console.error(err);
        alert("Failed to render PDF. See console.");
      } finally {
        setIsProcessing(false);
      }
    },
    [hasPaid]
  );

  const cancelOcr = useCallback(() => {
    ocrAbortRef.current?.abort();
  }, []);

  const runOcr = useCallback(async () => {
    if (ocrPages.length === 0 || isProcessing) return;
    setIsProcessing(true);
    setOcrResult([]);
    setOcrProgress({ done: 0, total: ocrPages.length });

    const abort = new AbortController();
    ocrAbortRef.current = abort;

    try {
      const batches = chunk(ocrPages, BATCH_SIZE);
      const allPages: OcrTextPage[] = [];

      for (const group of batches) {
        const fd = new FormData();
        for (const p of group) {
          fd.append(
            "images",
            new File([p.blob], `page-${p.pageNumber}.png`, {
              type: "image/png",
            })
          );
        }
        // keep options small
        fd.append("options", JSON.stringify({ detect_layout: true }));

        const res = await fetch("/api/ocr", {
          method: "POST",
          body: fd,
          signal: abort.signal,
          cache: "no-store",
        });

        if (!res.ok) {
          let msg = `${res.status}`;
          try {
            msg = `${res.status} ${await res.text()}`;
          } catch {
            // ignore
          }
          throw new Error(`OCR failed: ${msg}`);
        }

        const data = await res.json();
        // 🔎 Full raw response (so you can see all x/y in DevTools)
        console.log("[/api/ocr] raw response:", data);

        // Optional: per-page peek
        for (const p of data.pages ?? []) {
          console.log(`Page ${p.pageNumber}:`, {
            textLen: p.text?.length ?? 0,
            lines: p.lines?.length ?? 0,
            blocks: p.blocks?.map((b: any) => b.type) ?? [],
            hasOverlay: !!p.overlayPngBase64,
          });
        }
        if (!Array.isArray(data?.pages)) {
          throw new Error("Malformed OCR response");
        }

        allPages.push(...data.pages);

        setOcrResult((prev) => {
          const merged = [...prev, ...data.pages];
          setOcrProgress({ done: merged.length, total: ocrPages.length });
          return merged;
        });
      }

      // Optional: if you no longer need original PDF blobs, free memory
      // setImages([]);
    } catch (err: any) {
      if (err?.name === "AbortError") {
        console.warn("OCR canceled");
      } else {
        console.error(err);
        alert("OCR failed. See console.");
      }
    } finally {
      setIsProcessing(false);
      setOcrProgress(null);
      ocrAbortRef.current = null;
    }
  }, [ocrPages, isProcessing, BATCH_SIZE]);

  const currentOcr = useMemo(() => {
    if (!ocrResult.length || totalPages === 0) return null;
    return ocrResult.find((p) => p.pageNumber === currentPage) ?? null;
  }, [ocrResult, currentPage, totalPages]);

  const fontFamilyComputed = useMemo(
    () => ({ fontFamily: FONT_STACKS[style.fontFamily] ?? FONT_STACKS.system }),
    [style.fontFamily]
  );

  // -- [START] Grouping lines --
  const rects = useMemo(() => {
    const src = currentOcr;
    if (!src || !imgDims) return [];

    const PARA_TYPES = new Set([
      "paragraph",
      "text",
      "title",
      "header",
      "list",
    ]);
    const PAD = 6; // px padding around each paragraph box (tweak)
    const clampW = imgDims.w;
    const clampH = imgDims.h;

    // Prefer PP-Structure blocks
    if (src.blocks?.length) {
      return src.blocks
        .map((b, bi) => {
          // collect all line boxes for this block
          let box: XYXY | null = null;
          for (const ln of b.lines || []) {
            const quad = (ln.box || []).map((p) => [p.x, p.y] as XY);
            if (quad.length >= 4) {
              const qbox = quadToXYXY(quad);
              box = box ? mergeXYXY(box, qbox) : qbox;
            }
          }
          // fallback to block.bbox if no line polys
          if (!box && Array.isArray(b.bbox) && b.bbox.length === 4) {
            const [x1, y1, x2, y2] = b.bbox as number[];
            box = [x1, y1, x2, y2];
          }
          if (!box) return null;

          // pad & clamp to image
          const padded = padXYXY(box, PAD, clampW, clampH);
          const { x, y, w, h } = xyxyToXYWH(padded);
          const text = (b.lines || [])
            .map((l) => l.text)
            .join(" ")
            .trim();
          const typ = PARA_TYPES.has(b.type)
            ? b.type === "text"
              ? "paragraph"
              : b.type
            : b.type;

          return {
            id: `blk-${bi}`,
            type: typ || "paragraph",
            x,
            y,
            w,
            h,
            text,
          };
        })
        .filter(Boolean) as {
        id: string;
        type: string;
        x: number;
        y: number;
        w: number;
        h: number;
        text: string;
      }[];
    }

    // Fallback: group plain lines into paragraphs and bbox them
    const lines = (src.lines || [])
      .map((ln, i) => ({
        id: `l${i}`,
        quad: (ln.box || []).map((p) => [p.x, p.y] as XY),
        text: ln.text || "",
      }))
      .filter((l) => l.quad.length >= 4);

    if (!lines.length) return [];

    const byTop = (q: XY[]) => Math.min(...q.map((p) => p[1]));
    const byLeft = (q: XY[]) => Math.min(...q.map((p) => p[0]));
    lines.sort(
      (a, b) => byTop(a.quad) - byTop(b.quad) || byLeft(a.quad) - byLeft(b.quad)
    );

    const Y_GAP = 18; // acceptable vertical gap between lines
    const X_OVERLAP_MIN = 0.25; // horizontal overlap ratio

    const groups: { boxes: XYXY[]; text: string[] }[] = [];
    const overlapRatio = (a: XYXY, b: XYXY) => {
      const [ax1, , ax2] = a;
      const [bx1, , bx2] = b;
      const ix1 = Math.max(ax1, bx1);
      const ix2 = Math.min(ax2, bx2);
      return (
        Math.max(0, ix2 - ix1) / Math.max(1, Math.min(ax2 - ax1, bx2 - bx1))
      );
    };

    for (const ln of lines) {
      const box = quadToXYXY(ln.quad);
      const last = groups[groups.length - 1];
      if (!last) {
        groups.push({ boxes: [box], text: [ln.text] });
        continue;
      }
      const lastBox = last.boxes[last.boxes.length - 1];
      const vgap = Math.max(0, box[1] - lastBox[3]); // new top - prev bottom
      const xOver = overlapRatio(box, lastBox);
      if (vgap < Y_GAP && xOver >= X_OVERLAP_MIN) {
        last.boxes.push(box);
        last.text.push(ln.text);
      } else {
        groups.push({ boxes: [box], text: [ln.text] });
      }
    }

    return groups.map((g, gi) => {
      const merged = g.boxes.reduce<XYXY>(
        (acc, b) => (acc ? mergeXYXY(acc, b) : b),
        g.boxes[0]
      );
      const padded = padXYXY(merged, PAD, clampW, clampH);
      const { x, y, w, h } = xyxyToXYWH(padded);
      return {
        id: `para-${gi}`,
        type: "paragraph",
        x,
        y,
        w,
        h,
        text: g.text.join(" "),
      };
    });
  }, [currentOcr, imgDims]);
  // -- [END] Grouping lines --

  // -- [START] Build sorted view of blocks
  const sortedBlocks = useMemo(() => {
    if (!currentOcr?.blocks?.length) return null;
    // copy + sort by top Y then left X
    return [...currentOcr.blocks].sort((a, b) => {
      const dy = blockTop(a) - blockTop(b);
      if (Math.abs(dy) > 0) return dy;
      return blockLeft(a) - blockLeft(b);
    });
  }, [currentOcr]);
  // Line level fallback

  // -- [END] Build sorted view of blocks

  // ---------- UI ----------
  return (
    <div className="min-h-screen w-full bg-zinc-50 text-zinc-900 dark:bg-black dark:text-zinc-100 flex flex-col">
      {/* Top bar */}
      <div className="sticky top-0 z-30 flex items-center justify-between border-b border-zinc-200 bg-white/70 px-4 py-3 backdrop-blur dark:border-zinc-800 dark:bg-black/60 md:px-6">
        <button
          className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-700 md:hidden"
          onClick={() => setSidebarOpen((s) => !s)}
          aria-label="Toggle sidebar"
        >
          {sidebarOpen ? "Hide controls" : "Show controls"}
        </button>
        <div className="flex items-center gap-3">
          <span className="text-sm font-medium opacity-80">
            Dyslexia-Friendly PDF
          </span>
          <span className="hidden text-xs opacity-60 sm:inline">
            • First {FREE_PAGE_LIMIT} pages free
          </span>
        </div>
        <div className="text-xs opacity-60">{hasPaid ? "Pro ✅" : "Free"}</div>
      </div>

      {/* Body */}
      <div className="flex-1 flex min-h-0 w-full">
        {/* 1. Sidebar */}
        <aside
          className={[
            "w-full border-r border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950 md:w-72",
            sidebarOpen ? "block" : "hidden md:block",
          ].join(" ")}
        >
          {/* Typography */}
          <div className="mb-6 space-y-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
            <h3 className="text-sm font-bold">Typography</h3>

            <label className="block text-xs opacity-80">Font Family</label>
            <select
              className="w-full rounded-md border border-zinc-300 bg-white p-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              value={style.fontFamily}
              onChange={(e) =>
                setStyle((s) => ({ ...s, fontFamily: e.target.value }))
              }
            >
              <option value="system">System</option>
              <option value="inter">Inter</option>
              <option value="atkinson">Atkinson Hyperlegible</option>
              <option value="openSans">Open Sans</option>
            </select>

            <div>
              <label className="block text-xs opacity-80">
                Font Size: {style.fontSize}px
              </label>
              <input
                type="range"
                min={14}
                max={28}
                step={1}
                value={style.fontSize}
                onChange={(e) =>
                  setStyle((s) => ({ ...s, fontSize: Number(e.target.value) }))
                }
                className="w-full"
              />
            </div>

            <div>
              <label className="block text-xs opacity-80">
                Letter Spacing: {style.letterSpacing}px
              </label>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                value={style.letterSpacing}
                onChange={(e) =>
                  setStyle((s) => ({
                    ...s,
                    letterSpacing: Number(e.target.value),
                  }))
                }
                className="w-full"
              />
            </div>

            <div>
              <label className="block text-xs opacity-80">
                Line Height: {style.lineHeight}
              </label>
              <input
                type="range"
                min={1.2}
                max={2}
                step={0.05}
                value={style.lineHeight}
                onChange={(e) =>
                  setStyle((s) => ({
                    ...s,
                    lineHeight: Number(e.target.value),
                  }))
                }
                className="w-full"
              />
            </div>
          </div>

          {/* Upload */}
          <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800 mb-6">
            <label className="text-sm font-medium">Upload PDF</label>
            <input
              type="file"
              accept="application/pdf"
              onChange={handleFiles}
              className="w-full rounded-md border border-zinc-300 bg-white mt-1 p-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            />
            <button
              onClick={runOcr}
              disabled={isProcessing || ocrPages.length === 0}
              className="w-full rounded-md bg-zinc-900 mt-3 px-3 py-2 text-sm text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-black dark:hover:bg-zinc-200"
            >
              {isProcessing ? "Processing…" : "Send to OCR"}
            </button>
            <button
              onClick={cancelOcr}
              disabled={!isProcessing}
              className="w-full mt-2 rounded-md border border-zinc-300 px-3 py-2 text-sm transition disabled:opacity-50 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
            >
              Cancel OCR
            </button>
          </div>

          {/* CTA */}
          <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
            <h3 className="text-sm font-medium">Upgrade</h3>
            <p className="mt-1 text-xs opacity-70">
              Remove page limits, batch OCR, download, and custom fonts.
            </p>
            <button
              className="mt-3 w-full rounded-md border border-zinc-300 px-3 py-2 text-sm transition hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
              onClick={() => alert("Stripe checkout coming soon")}
            >
              Upgrade to Pro
            </button>
          </div>
        </aside>

        {/* 2. Preview + 3. Viewer */}
        <div className="flex flex-1 p-4 gap-4">
          {/* 2. Preview */}
          <div className="basis-1/2 space-y-3 rounded-lg border border-zinc-200 dark:border-zinc-800 p-3">
            {/* Pager header */}
            <div className="flex items-center justify-between gap-3">
              <div className="text-sm font-medium">
                {totalPages > 0
                  ? `Page ${currentPage} / ${totalPages}`
                  : "No pages"}
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={prevPage}
                  disabled={currentPage <= 1 || isProcessing}
                  className="rounded-md border px-2 py-1 text-xs disabled:opacity-50 dark:border-zinc-700"
                >
                  Prev
                </button>
                <button
                  onClick={nextPage}
                  disabled={currentPage >= totalPages || isProcessing}
                  className="rounded-md border px-2 py-1 text-xs disabled:opacity-50 dark:border-zinc-700"
                >
                  Next
                </button>
                <div className="flex items-center gap-1 text-xs">
                  <span>Go to</span>
                  <input
                    type="number"
                    min={1}
                    max={totalPages || 1}
                    value={totalPages ? currentPage : 1}
                    onChange={(e) =>
                      !isProcessing && goTo(Number(e.target.value || 1))
                    }
                    className="w-16 rounded border px-2 py-1 dark:border-zinc-700 bg-transparent disabled:opacity-50"
                    disabled={isProcessing}
                  />
                </div>
              </div>
            </div>

            {/* Current page image */}
            {!isProcessing && totalPages > 0 && (
              <div className="flex flex-col items-center m-4">
                {(() => {
                  const p = ocrPages[currentPage - 1];
                  return (
                    <figure className="relative w-full rounded-md border border-zinc-200 dark:border-zinc-800 dark:bg-zinc-950 overflow-hidden">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={p.imgUrl}
                        alt={`Page ${p.pageNumber}`}
                        className="h-auto w-full"
                        onLoad={onImgLoad}
                      />

                      {imgDims && currentOcr && showOverlay ? (
                        <svg
                          className="absolute inset-0 w-full h-full"
                          viewBox={`0 0 ${imgDims.w} ${imgDims.h}`}
                          preserveAspectRatio="none"
                        >
                          {rects.map((r) => {
                            const isHover = hoverId === r.id;
                            const c = TYPE_COLORS[r.type] ?? "#0ea5e9";
                            return (
                              <g key={r.id}>
                                <rect
                                  x={Math.round(r.x)}
                                  y={Math.round(r.y)}
                                  width={Math.round(r.w)}
                                  height={Math.round(r.h)}
                                  fill={isHover ? `${c}40` : `${c}20`}
                                  stroke={isHover ? c : `${c}E6`}
                                  strokeWidth={isHover ? 3 : 2}
                                  style={{ cursor: "pointer" }}
                                  onMouseEnter={() => setHoverId(r.id)}
                                  onMouseLeave={() =>
                                    setHoverId((id) =>
                                      id === r.id ? null : id
                                    )
                                  }
                                  onClick={() =>
                                    console.log("Paragraph:", r.text)
                                  }
                                />
                                {isHover ? (
                                  <text
                                    x={r.x + 4}
                                    y={r.y - 6}
                                    fontSize={12}
                                    fill="white"
                                    stroke="black"
                                    strokeWidth={0.75}
                                  >
                                    {r.type}
                                  </text>
                                ) : null}
                              </g>
                            );
                          })}
                        </svg>
                      ) : null}
                    </figure>
                  );
                })()}
              </div>
            )}

            {/* Empty state */}
            {!isProcessing && totalPages === 0 && (
              <div className="grid place-items-center rounded-lg border border-dashed border-zinc-300 p-12 text-center dark:border-zinc-700">
                <p className="text-sm text-zinc-600 dark:text-zinc-400">
                  Upload a PDF to see a preview here.
                </p>
              </div>
            )}

            {/* Optional thumbnail strip */}
            {totalPages > 1 && (
              <div className="mt-2 flex gap-2 overflow-auto pb-1">
                {ocrPages.map((thumb, idx) => {
                  const active = idx + 1 === currentPage;
                  return (
                    <button
                      key={thumb.pageNumber}
                      onClick={() => goTo(idx + 1)}
                      disabled={isProcessing}
                      className={[
                        "shrink-0 overflow-hidden rounded border",
                        active
                          ? "border-zinc-900 dark:border-zinc-100 ring-2 ring-zinc-400/40"
                          : "border-zinc-200 dark:border-zinc-800 hover:border-zinc-400",
                      ].join(" ")}
                      title={`Go to page ${idx + 1}`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={thumb.imgUrl}
                        alt={`Thumb ${thumb.pageNumber}`}
                        className="h-24 w-auto"
                      />
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* 3. Viewer / Accessible text */}
          <section className="basis-1/2 p-4 rounded-lg border border-zinc-200 dark:border-zinc-800">
            <div className="mb-4">
              <h2 className="text-lg font-semibold">Accessible Text</h2>
              <p className="text-xs opacity-70">
                After OCR, render text here with your selected typography.
              </p>
            </div>

            {ocrProgress && (
              <div className="mb-3 text-xs opacity-70">
                OCR progress: {ocrProgress.done}/{ocrProgress.total}
              </div>
            )}

            {isProcessing && (
              <div className="mb-6 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
                Processing… this may take a moment.
              </div>
            )}

            {/* Styled container */}
            <div
              className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-950"
              style={{
                ...fontFamilyComputed,
                fontSize: style.fontSize,
                letterSpacing: `${style.letterSpacing}px`,
                lineHeight: style.lineHeight,
                maxWidth: style.maxWidth,
              }}
            >
              {sortedBlocks && sortedBlocks.length > 0 ? (
                <div className="space-y-3">
                  {sortedBlocks.map((b, i) => {
                    const text = (b.lines ?? [])
                      .map((l) => l.text)
                      .join(" ")
                      .trim();
                    switch (b.type) {
                      case "title":
                      case "header":
                        return (
                          <h2 key={i} className="text-xl font-bold">
                            {text}
                          </h2>
                        );
                      case "list":
                        return (
                          <ul key={i} className="list-disc pl-5 space-y-1">
                            {(b.lines ?? []).map((l, li) => (
                              <li key={li}>{l.text}</li>
                            ))}
                          </ul>
                        );
                      case "table":
                        return (
                          <div key={i} className="italic opacity-80">
                            [Table detected] {text}
                          </div>
                        );
                      case "figure":
                        return (
                          <div key={i} className="italic opacity-80">
                            [Figure detected] {text}
                          </div>
                        );
                      case "paragraph":
                      case "text":
                      default:
                        return <p key={i}>{text}</p>;
                    }
                  })}
                </div>
              ) : (
                <div className="text-sm opacity-60">
                  (No layout blocks to render.)
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
