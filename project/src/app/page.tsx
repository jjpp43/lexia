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
    "Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial",
  atkinson:
    '"Atkinson Hyperlegible", ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial',
  openSans:
    '"Open Sans", ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial',
};

const FREE_PAGE_LIMIT = Number(process.env.NEXT_PUBLIC_FREE_PAGE_LIMIT || 3);
const DEFAULT_BATCH_SIZE = Number(process.env.NEXT_PUBLIC_OCR_BATCH_SIZE || 6);

// simple chunk helper
function chunk<T>(arr: T[], n: number) {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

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

  // TEST
  const polys = useMemo(() => {
    const src = currentOcr;
    if (!src) return [];
    // Prefer blocks.lines (typed) if present, else fallback to lines
    const lineItems =
      // @ts-ignore – tolerate missing blocks in older responses
      src.blocks?.flatMap((b: any, bi: number) =>
        (b.lines || []).map((ln: any, li: number) => ({
          id: `b${bi}-l${li}`,
          type: b.type || "text",
          pts: (ln.box || []).map((p: any) => [p.x, p.y] as [number, number]),
          text: ln.text || "",
          conf: ln.confidence ?? null,
        }))
      ) ??
      (src.lines || []).map((ln, i) => ({
        id: `l${i}`,
        type: "text",
        pts: (ln.box || []).map((p) => [p.x, p.y] as [number, number]),
        text: ln.text || "",
        conf: null,
      }));

    // keep only valid quads
    return lineItems.filter((l) => l.pts.length >= 4);
  }, [currentOcr]);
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

            <div>
              <label className="block text-xs opacity-80">
                Max Text Width: {style.maxWidth}px
              </label>
              <input
                type="range"
                min={480}
                max={960}
                step={10}
                value={style.maxWidth}
                onChange={(e) =>
                  setStyle((s) => ({ ...s, maxWidth: Number(e.target.value) }))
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
                          {polys.map((poly) => {
                            const points = poly.pts
                              .map(([x, y]: [number, number]) => `${x},${y}`)
                              .join(" ");
                            const isHover = hoverId === poly.id;
                            const c = TYPE_COLORS[poly.type] ?? "#0ea5e9"; // fallback cyan
                            return (
                              <g key={poly.id}>
                                <polygon
                                  points={points}
                                  // light fill so it’s hoverable; increase alpha on hover
                                  fill={isHover ? `${c}40` : `${c}20`} // hex + alpha (roughly)
                                  stroke={isHover ? c : `${c}E6`}
                                  strokeWidth={isHover ? 3 : 2}
                                  style={{ cursor: "pointer" }}
                                  onMouseEnter={() => setHoverId(poly.id)}
                                  onMouseLeave={() =>
                                    setHoverId((id) =>
                                      id === poly.id ? null : id
                                    )
                                  }
                                  onClick={() => {
                                    // example: copy text, open a side panel, etc.
                                    console.log(
                                      "Clicked text:",
                                      poly.text,
                                      "type:",
                                      poly.type
                                    );
                                  }}
                                />
                                {/* Optional: show a small label at the first point on hover */}
                                {isHover && poly.pts.length > 0 ? (
                                  <text
                                    x={poly.pts[0][0] + 4}
                                    y={poly.pts[0][1] - 6}
                                    fontSize={12}
                                    fill="white"
                                    stroke="black"
                                    strokeWidth={0.75}
                                  >
                                    {poly.type || "text"}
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
              {currentOcr ? (
                currentOcr.blocks?.length ? (
                  <div className="space-y-3">
                    {currentOcr.blocks.map((b, i) => {
                      const text = b.lines.map((l) => l.text).join(" ");
                      switch (b.type) {
                        case "title":
                        case "header":
                          return (
                            <h2 key={i} className="text-xl font-bold">
                              {text}
                            </h2>
                          );
                        case "list":
                          // very simple heuristic: split per line item
                          return (
                            <ul key={i} className="list-disc pl-5 space-y-1">
                              {b.lines.map((l, li) => (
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
                  // fallback: original plain text
                  <pre className="whitespace-pre-wrap text-sm">
                    {currentOcr.text}
                  </pre>
                )
              ) : (
                <p className="text-sm opacity-60">
                  (OCR text will appear here once your /api/ocr returns
                  results.)
                </p>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
