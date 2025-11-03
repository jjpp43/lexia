// lib/pdfToImage.ts
"use client";

/**
 * Important: do NOT import pdf.js at the top-level.
 * We dynamically import the legacy build inside the function
 * so SSR never evaluates browser-only code (DOMMatrix, Canvas, etc).
 */

export type ImagePage = {
  pageNumber: number;
  imgUrl: string; // base64 preview for <img>
  blob: Blob; // PNG blob to send to OCR
  width: number;
  height: number;
};

export async function pdfToImagePages(
  file: File | Blob,
  opts: { scale?: number; maxPages?: number } = {}
): Promise<ImagePage[]> {
  const { scale = 1.8, maxPages } = opts;

  // Dynamically import legacy build only in the browser
  const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf");

  // Use the legacy worker (avoids DOMMatrix on Node)
  // You can also host this yourself under /public if you prefer
  (pdfjsLib as any).GlobalWorkerOptions.workerSrc =
    "https://unpkg.com/pdfjs-dist@3.11.174/legacy/build/pdf.worker.min.js";

  const data = await file.arrayBuffer();
  const loadingTask = (pdfjsLib as any).getDocument({ data });
  const pdf = await loadingTask.promise;

  const total = maxPages ? Math.min(pdf.numPages, maxPages) : pdf.numPages;
  const pages: ImagePage[] = [];

  for (let i = 1; i <= total; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext("2d")!;

    // Type-safely infer render params from the page.render signature
    type RenderParams = Parameters<(typeof page)["render"]>[0];
    const renderCtx: RenderParams = {
      canvasContext: ctx,
      viewport,
      canvas,
    } as any;

    await page.render(renderCtx).promise;

    const imgUrl = canvas.toDataURL("image/png");
    const blob: Blob = await new Promise((res) =>
      canvas.toBlob((b) => res(b!), "image/png")
    );

    pages.push({
      pageNumber: i,
      imgUrl,
      blob,
      width: canvas.width,
      height: canvas.height,
    });
  }

  return pages;
}
