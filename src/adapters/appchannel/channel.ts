/**
 * adapters/appchannel/channel.ts — hub-side routing for app panes.
 * Document actions are never applied here: the app applies them after the user approves.
 */
import { randomUUID } from "node:crypto";
import { log } from "../../core/log.js";
import { macEquals } from "../pailot/ble-crypto.js";
import { formatInbound, type ActionSpec, type ClientFrame, type HubFrame } from "./protocol.js";

export interface PaneConn { send(frame: HubFrame): void }
type Hello = Extract<ClientFrame, { type: "hello" }>;
type Msg = Extract<ClientFrame, { type: "message" }>;

export interface Pane { conn: PaneConn; app: string; paneId: string; stamps: number[]; name?: string; subs?: Set<string>; active?: string; chats?: Map<string, string> }
export interface AppChannelDeps {
  deliver(sessionId: string, text: string): Promise<void> | void;
  sessionExists?(id: string): boolean | Promise<boolean>;
  /** Stable names (paiName, tabTitle, ...) per backend session id, for name addressing. */
  sessionAliases?(): Array<{ id: string; names: Array<string | null | undefined> }> | Promise<Array<{ id: string; names: Array<string | null | undefined> }>>;
  /** Live sessions offered to panes (session picker). */
  listSessions?(): Array<{ id: string; name: string; kind?: string }> | Promise<Array<{ id: string; name: string; kind?: string }>>;
  /** Visible terminal text (and optionally a base64 PNG of the window) of a resolved session; null = unreadable. */
  screen?(sessionId: string): Promise<{ text: string; image?: string } | null> | { text: string; image?: string } | null;
  now?: () => number;
}
/** Caps on a `screen` reply: text chars, base64 image chars (~1.5 MB PNG). */
export const MAX_SCREEN_TEXT = 20_000;
export const MAX_SCREEN_IMAGE = 2_000_000;
export interface AppChannelOpts {
  /** app -> accepted token(s) */
  tokens: Record<string, string | string[]>;
  replyWindowMs?: number;
  actionTtlMs?: number;
  rateLimit?: number;
}
export type ActionResult = { approved: boolean } | { timeout: true };

/** Chat title from a `[Chat: <title>]` marker, lowercased; null when absent. */
export function chatTitle(text: string): string | null {
  const m = /\[Chat:\s*([^\]]+)\]/.exec(text ?? "");
  return m ? m[1].trim().toLowerCase() : null;
}

const err = (code: string, message: string): HubFrame => ({ v: 1, type: "error", code, message });

export class AppChannel {
  private tokens: Map<string, string[]>;
  private lastSpoke = new Map<string, Map<Pane, number>>(); // session -> pane -> time
  private pending = new Map<string, { panes: Set<Pane>; resolve: (r: ActionResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private panes = new Set<Pane>();
  private lastChat = new Map<string, Map<Pane, number>>(); // chat title (lowercase) -> pane -> time
  private sent = new Map<Pane, Map<string, string>>(); // pane -> resolved id -> session value the pane sent
  private now: () => number;
  private replyWindow: number;
  private actionTtl: number;
  private rateLimit: number;

  constructor(private deps: AppChannelDeps, opts: AppChannelOpts) {
    this.tokens = new Map(Object.entries(opts.tokens).map(([a, t]) => [a, Array.isArray(t) ? t : [t]]));
    this.now = deps.now ?? Date.now;
    this.replyWindow = opts.replyWindowMs ?? 30 * 60_000;
    this.actionTtl = opts.actionTtlMs ?? 10 * 60_000;
    this.rateLimit = opts.rateLimit ?? 30;
  }

  get hasTokens(): boolean { return this.tokens.size > 0; }

  /** Returns the pane, or null after sending an `auth` error. */
  registerPane(conn: PaneConn, hello: Hello): Pane | null {
    const toks = this.tokens.get(hello.app);
    let ok = false;
    // Compare against every token (no early exit) to keep timing flat.
    for (const t of toks ?? []) if (macEquals(hello.token, t)) ok = true;
    if (!toks || !ok) { conn.send(err("auth", "authentication failed")); return null; }
    const pane: Pane = { conn, app: hello.app, paneId: hello.paneId, stamps: [], ...(hello.name && { name: hello.name }) };
    // Reconnect with the same paneId (e.g. plugin reload): the new socket supersedes the old pane and
    // inherits its routing state, so a late close of the old socket cannot affect the new registration.
    for (const old of [...this.panes]) {
      if (old.app !== pane.app || old.paneId !== pane.paneId) continue;
      if (old.subs) pane.subs = new Set(old.subs);
      if (old.active !== undefined) pane.active = old.active;
      if (old.chats) pane.chats = new Map(old.chats);
      this.migrate(old, pane);
    }
    this.panes.add(pane);
    log(`[AppChannel] pane ${pane.paneId} ${pane.app}/${pane.name ?? ""} hello`);
    conn.send({ v: 1, type: "ready" });
    return pane;
  }

  private migrate(old: Pane, pane: Pane): void {
    this.panes.delete(old);
    const sent = this.sent.get(old);
    if (sent) { this.sent.delete(old); this.sent.set(pane, sent); }
    for (const m of [...this.lastSpoke.values(), ...this.lastChat.values()]) {
      const at = m.get(old);
      if (at !== undefined) { m.delete(old); m.set(pane, at); }
    }
    for (const p of this.pending.values()) if (p.panes.delete(old)) p.panes.add(pane);
  }

  /** Only removes state owned by this pane object; a superseded pane is already gone. */
  unregister(pane: Pane): void {
    if (this.panes.has(pane)) log(`[AppChannel] pane ${pane.paneId} ${pane.app}/${pane.name ?? ""} close`);
    this.panes.delete(pane);
    this.sent.delete(pane);
    for (const m of this.lastSpoke.values()) m.delete(pane);
    for (const m of this.lastChat.values()) m.delete(pane);
    for (const [id, p] of this.pending) {
      p.panes.delete(pane);
      if (p.panes.size === 0) { clearTimeout(p.timer); this.pending.delete(id); p.resolve({ timeout: true }); }
    }
  }

  /** Replace the pane's subscribed sessions (replies from them reach the pane without a prior send). */
  handleSubscribe(pane: Pane, f: { sessions: string[]; active?: string; chats?: Array<{ title: string; session: string }> }): void {
    if (f.chats) pane.chats = new Map(f.chats.map((c) => [c.title.trim().toLowerCase(), c.session]));
    pane.subs = new Set(f.sessions);
    log(`[AppChannel] pane ${pane.paneId} ${pane.app}/${pane.name ?? ""} subscribe [${f.sessions.join(",")}]`);
    if (f.active !== undefined) pane.active = f.active; else delete pane.active;
  }

  async handleMessage(pane: Pane, f: Msg): Promise<boolean> {
    const t = this.now();
    pane.stamps = pane.stamps.filter((s) => t - s < 60_000);
    if (pane.stamps.length >= this.rateLimit) { pane.conn.send(err("rate_limited", "too many messages")); return false; }
    pane.stamps.push(t);
    const sid = await this.resolveSession(f.session);
    if (sid === "ambiguous") { pane.conn.send(err("session_ambiguous", "session name matches several sessions")); return false; }
    if (sid === null) { pane.conn.send(err("session_not_found", "no such session")); return false; }
    try { await this.deps.deliver(sid, formatInbound(pane.app, f.text, f.context, pane.name)); }
    catch (e) { pane.conn.send(err("deliver_failed", e instanceof Error ? e.message : "delivery failed")); return false; }
    let m = this.lastSpoke.get(sid);
    if (!m) this.lastSpoke.set(sid, (m = new Map()));
    m.set(pane, t);
    let sm = this.sent.get(pane);
    if (!sm) this.sent.set(pane, (sm = new Map()));
    sm.set(sid, f.session);
    const chat = chatTitle(f.text);
    if (chat) {
      let cm = this.lastChat.get(chat);
      if (!cm) this.lastChat.set(chat, (cm = new Map()));
      cm.set(pane, t);
    }
    pane.conn.send({ v: 1, type: "ack", id: f.id });
    return true;
  }

  async handleSessions(pane: Pane): Promise<void> {
    try {
      const sessions = (await this.deps.listSessions?.()) ?? [];
      pane.conn.send({ v: 1, type: "sessions", sessions });
    } catch { pane.conn.send(err("sessions_failed", "could not list sessions")); }
  }

  /** Reply with the session's visible terminal text (+ window PNG when capturable). Same addressing as `message`. */
  async handleScreen(pane: Pane, f: { session: string }): Promise<void> {
    const sid = await this.resolveSession(f.session);
    if (sid === "ambiguous") { pane.conn.send(err("session_ambiguous", "session name matches several sessions")); return; }
    if (sid === null) { pane.conn.send(err("session_not_found", "no such session")); return; }
    try {
      const r = await this.deps.screen?.(sid);
      if (!r) { pane.conn.send(err("screen_failed", "could not read the session screen")); return; }
      const text = r.text.length > MAX_SCREEN_TEXT ? r.text.slice(-MAX_SCREEN_TEXT) : r.text;
      const image = r.image && r.image.length <= MAX_SCREEN_IMAGE ? r.image : undefined;
      pane.conn.send({ v: 1, type: "screen", session: f.session, text, ...(image && { image }) });
    } catch { pane.conn.send(err("screen_failed", "could not read the session screen")); }
  }

  /** Exact id first, else a unique case-insensitive name match. Null = unknown. */
  private async resolveSession(ref: string): Promise<string | "ambiguous" | null> {
    if (!this.deps.sessionExists || await this.deps.sessionExists(ref)) return ref;
    const aliases = (await this.deps.sessionAliases?.()) ?? [];
    const want = ref.trim().toLowerCase();
    if (!want) return null;
    for (const field of [0, 1]) { // paiName first, then tabTitle
      const ids = new Set(aliases.filter((a) => (a.names[field] ?? "").trim().toLowerCase() === want).map((a) => a.id));
      if (ids.size > 1) return "ambiguous";
      if (ids.size === 1) return [...ids][0];
    }
    return null;
  }

  private targets(sessionId: string): Pane[] {
    const m = this.lastSpoke.get(sessionId);
    if (!m) return [];
    const t = this.now();
    const out: Pane[] = [];
    for (const [p, at] of m) {
      if (t - at > this.replyWindow || !this.panes.has(p)) m.delete(p); else out.push(p);
    }
    return out;
  }

  /** Panes that last sent this chat title (fallback when the replying session id differs from the one the pane addressed). */
  private chatTargets(chat: string): Pane[] {
    const m = this.lastChat.get(chat);
    if (!m) return [];
    const t = this.now();
    const out: Pane[] = [];
    for (const [p, at] of m) {
      if (t - at > this.replyWindow || !this.panes.has(p)) m.delete(p); else out.push(p);
    }
    return out;
  }

  /** Deliver to panes whose subscribed chats contain this exact title (no time window); session = that chat's session. */
  replyByChat(chat: string, text: string, inReplyTo?: string, app?: string, images?: { name: string; mime: string; data: string }[]): number {
    let n = 0;
    const key = chat.trim().toLowerCase();
    for (const p of this.panes) {
      const session = p.chats?.get(key);
      if (session === undefined || (app && p.app !== app)) continue;
      try { p.conn.send({ v: 1, type: "reply", session, text, ...(inReplyTo && { inReplyTo }), ...(images?.length ? { images } : {}) }); n++; } catch { /* dead conn */ }
    }
    return n;
  }

  /** Number of panes reached (0 = dropped). Chat title is read from a leading `[Chat: <title>]` in text. */
  reply(sessionId: string, text: string, inReplyTo?: string, app?: string, images?: { name: string; mime: string; data: string }[], extra: Pane[] = []): number {
    let n = 0;
    let targets = this.targets(sessionId);
    const chat = chatTitle(text);
    if (chat) {
      // pane that sent this chat to this session, else any pane that last sent this chat
      const byChat = this.chatTargets(chat);
      const inSession = targets.filter((p) => byChat.includes(p));
      targets = inSession.length ? inSession : byChat.length ? byChat : targets;
    }
    for (const p of this.panes) if ((p.subs?.has(sessionId) || extra.includes(p)) && !targets.includes(p)) targets = [...targets, p];
    for (const p of targets) {
      if (app && p.app !== app) continue;
      try { p.conn.send({ v: 1, type: "reply", session: this.sent.get(p)?.get(sessionId) ?? sessionId, text, ...(inReplyTo && { inReplyTo }), ...(images?.length ? { images } : {}) }); n++; } catch { /* dead conn */ }
    }
    if (n === 0 && chat) n = this.replyByChat(chat, text, inReplyTo, app, images);
    if (n === 0) {
      const known = [...this.panes].map((p) => `${p.paneId}:${[...(p.subs ?? [])].join("|")}`).join(",");
      log(`[AppChannel] reply from ${sessionId} chat=${chat ?? ""} reached 0 panes (known panes: ${known})`);
    }
    return n;
  }

  /**
   * Like reply, but subscription entries that are names/aliases are resolved now (same resolver as `message`),
   * so a restarted session with a new id still reaches panes subscribed by name.
   */
  async replyResolved(sessionId: string, text: string, inReplyTo?: string, app?: string, images?: { name: string; mime: string; data: string }[]): Promise<number> {
    const extra: Pane[] = [];
    const cache = new Map<string, string | "ambiguous" | null>();
    const cand: string[] = [];
    for (const p of this.panes) {
      for (const e of p.subs ?? []) {
        if (e === sessionId) continue;
        let r = cache.get(e);
        if (r === undefined) { try { r = await this.resolveSession(e); } catch { r = null; } cache.set(e, r); }
        if (r === sessionId) { if (!extra.includes(p)) extra.push(p); }
        else if (typeof r === "string" && r !== "ambiguous") cand.push(`${e}->${r}`);
      }
    }
    const n = this.reply(sessionId, text, inReplyTo, app, images, extra);
    if (n === 0) log(`[AppChannel] reply miss from ${sessionId}: resolved subscription candidates [${cand.join(",")}]`);
    return n;
  }

  requestAction(sessionId: string, action: ActionSpec): Promise<ActionResult> {
    const panes = this.targets(sessionId);
    if (!panes.length) return Promise.resolve({ timeout: true });
    const actionId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(actionId); resolve({ timeout: true }); }, this.actionTtl);
      this.pending.set(actionId, { panes: new Set(panes), resolve, timer });
      for (const p of panes) {
        try { p.conn.send({ v: 1, type: "action", actionId, session: sessionId, action, needsConfirm: true }); } catch { /* ignore */ }
      }
    });
  }

  handleConfirm(pane: Pane, f: { actionId: string; approve: boolean }): boolean {
    const p = this.pending.get(f.actionId);
    if (!p || !p.panes.has(pane)) { pane.conn.send(err("unknown_action", "no such pending action")); return false; }
    clearTimeout(p.timer);
    this.pending.delete(f.actionId);
    p.resolve({ approved: f.approve });
    return true;
  }

  closeAll(): void {
    for (const p of [...this.panes]) this.unregister(p);
  }
}
