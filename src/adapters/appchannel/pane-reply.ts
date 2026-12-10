/**
 * adapters/appchannel/pane-reply.ts — text a session sends back to an app pane
 * that addressed it with a `[Chat: <title>]` header. Pure.
 */
export interface PaneProgress { n: number; m: number }

export function paneReplyText(chat: string, text: string, progress?: PaneProgress): string {
  const c = (chat ?? "").trim();
  const t = (text ?? "").trim();
  if (!c) throw new Error("chat is required");
  if (!t) throw new Error("text is required");
  return `[Chat: ${c}] ` + (progress ? `⏳ [${progress.n}/${progress.m}] ${t}` : t);
}

export const MAX_PANE_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PANE_IMAGES = 8;
export interface PaneImage { name: string; mime: string; data: string }

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

function magicOk(mime: string, b: Buffer): boolean {
  if (mime === "image/png") return b.length > 8 && b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  if (mime === "image/jpeg") return b.length > 3 && b[0] === 0xff && b[1] === 0xd8;
  if (mime === "image/gif") return b.subarray(0, 3).toString("latin1") === "GIF";
  return b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP";
}

/** Load image files for a pane reply (base64). Throws a clear Error on any invalid path. */
export async function loadPaneImages(paths: string[]): Promise<PaneImage[]> {
  const { stat, readFile } = await import("node:fs/promises");
  const { isAbsolute, basename, extname } = await import("node:path");
  if (paths.length > MAX_PANE_IMAGES) throw new Error(`too many images: ${paths.length} (max ${MAX_PANE_IMAGES})`);
  const out: PaneImage[] = [];
  for (const p of paths) {
    if (!isAbsolute(p)) throw new Error(`not an absolute path: ${p}`);
    const mime = MIME[extname(p).slice(1).toLowerCase()];
    if (!mime) throw new Error(`not an image: ${p}`);
    let st;
    try { st = await stat(p); } catch { throw new Error(`not found: ${p}`); }
    if (!st.isFile()) throw new Error(`not a regular file: ${p}`);
    if (st.size > MAX_PANE_IMAGE_BYTES) throw new Error(`too large: ${p} (${st.size} bytes, max ${MAX_PANE_IMAGE_BYTES})`);
    const buf = await readFile(p);
    if (!magicOk(mime, buf)) throw new Error(`not an image: ${p} (content does not match ${mime})`);
    out.push({ name: basename(p), mime, data: buf.toString("base64") });
  }
  return out;
}
