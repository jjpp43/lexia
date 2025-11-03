// app/api/ocr/route.ts
import type { NextRequest } from "next/server";

export const runtime = "nodejs"; // ensure Node (not edge)

const SPACE_URL = (
  process.env.HF_SPACE_URL || "https://jparkdev-lexia.hf.space"
).replace(/\/$/, "");
const SPACE_ENDPOINT = `${SPACE_URL}/ocr`;
const SPACE_TOKEN = process.env.HUGGING_FACE_TOKEN || ""; // only if your Space is private

// Reasonable server-side timeout so requests don't hang forever
const OCR_TIMEOUT_MS = 60_000;

export async function POST(req: NextRequest) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), OCR_TIMEOUT_MS);

  try {
    // 1) Read inbound form-data sent from your client page.tsx
    const inForm = await req.formData();

    // Accept EITHER a single `pdf` OR many `images[]`
    const pdf = inForm.get("pdf") as File | null;
    const images = inForm.getAll("images").filter(Boolean) as File[];

    if (!pdf && images.length === 0) {
      return json(
        { error: "Provide either a `pdf` file or one or more `images`." },
        400
      );
    }

    // 2) Build outgoing FormData for your Space
    //    NOTE: In Node 18+/Next, global FormData/File/Blob are available via undici.
    const outForm = new FormData();

    if (pdf) {
      const buf = Buffer.from(await pdf.arrayBuffer());
      const filename = (pdf as any).name || "document.pdf";
      const mime = pdf.type || "application/pdf";
      outForm.append("pdf", new Blob([buf], { type: mime }), filename);
    } else {
      for (let i = 0; i < images.length; i++) {
        const f = images[i];
        const buf = Buffer.from(await f.arrayBuffer());
        const filename = (f as any).name || `page-${i + 1}.png`;
        const mime = f.type || "image/png";
        outForm.append("images", new Blob([buf], { type: mime }), filename);
      }
    }

    // (Optional) pass options straight through if you included them on the client
    const options = inForm.get("options");
    if (options != null) {
      outForm.append("options", String(options));
    }

    // 3) Forward to your Space
    const headers: Record<string, string> = {};
    if (SPACE_TOKEN) headers.Authorization = `Bearer ${SPACE_TOKEN}`;

    const res = await fetch(SPACE_ENDPOINT, {
      method: "POST",
      body: outForm,
      headers,
      signal: abort.signal,
      cache: "no-store", // Avoid accidental caching of OCR calls
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Space call failed: ${res.status} ${text}`);
    }

    const data = await res.json();

    // Iterate most granular structure
    console.log("=== OCR RESULTS (pages / lines / boxes) ===");

    data.pages?.forEach((page: any, pIndex: number) => {
      console.log(`\n📄 Page ${pIndex + 1}`);

      page.lines?.forEach((line: any, lIndex: number) => {
        console.log(`  ✏️ Line ${lIndex + 1}: "${line.text}"`);

        if (line.box) {
          line.box.forEach((point: any, bIndex: number) => {
            console.log(
              `    🟩 box point ${bIndex + 1}: x=${point.x}, y=${point.y}`
            );
          });
        } else {
          console.log("    (no box found)");
        }
      });
    });
    // 4) Bubble results back to your page
    return json(data, 200);
  } catch (err: any) {
    const message =
      err?.name === "AbortError"
        ? `OCR request timed out after ${OCR_TIMEOUT_MS}ms`
        : err?.message || "OCR failed";
    console.error("/api/ocr error:", err);
    return json({ error: message }, 500);
  } finally {
    clearTimeout(timer);
  }
}

// Small helper for consistent JSON responses
function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
