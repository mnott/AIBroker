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
