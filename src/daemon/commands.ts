/**
 * daemon/commands.ts — Unified slash-command router for the AIBroker hub.
 *
 * Handles all slash commands (/s, /ss, /c, /cc, /n, etc.) and message
 * delivery to iTerm2 sessions. Transport-agnostic — uses CommandContext
 * for all replies instead of calling adapter-specific send functions.
 *
 * This module was extracted from Whazaa's commands.ts to make it the
 * single command handler shared by all adapters.
 */

import { basename, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";

import {
  sessionRegistry,
  activeClientId,
  setActiveClientId,
  activeItermSessionId,
  setActiveItermSessionId,
  cachedSessionList,
  cachedSessionListTime,
  setCachedSessionList,
  clientQueues,
  managedSessions,
  dispatchIncomingMessage,
  sessionTtyCache,
  updateSessionTtyCache,
  messageSource,
  getAibpBridge,
} from "../core/state.js";
import {
  getSessionList,
  setItermSessionVar,
  setItermTabName,
  setItermBadge,
  listClaudeSessions,
  createClaudeSession,
  createTerminalTab,
  getItermSessionVar,
  killSession,
  restartSession,
} from "../adapters/iterm/sessions.js";
import {
  runItermJxa,
  withSessionJxa,
  findClaudeSession,
  isScreenLocked,
  sendKeystrokeToSession,
  sendEscapeSequenceToSession,
  stripItermPrefix,
  writeToTty,
} from "../adapters/iterm/core.js";
import {
  isClaudeRunningInSession,
  isClaudeSession,
  typeIntoSession,
  pasteTextIntoSession,
  snapshotAllSessions,
} from "../transport/sync-facade.js";
import { log } from "../core/log.js";
import { withChannelFlag } from "../core/claude-launch.js";
import { setPersistentSessionName } from "../core/persistence.js";
import { statusCache } from "../core/status-cache.js";
import { router } from "../core/router.js";
import { deliverViaApi } from "../core/transport.js";
import { hybridManager } from "../core/hybrid.js";
import { listedLiveIds } from "../core/session-discovery.js";
import type { CommandContext } from "./command-context.js";
import { handleScreenshot } from "./screenshot.js";
import {
  buildImageContextKey,
  getImageContext,
  setImageContext,
  clearImageContext,
  classifyImageRequest,
  buildChainedPrompt,
  appendPromptToContext,
} from "./image-context.js";

/**
 * Detect natural language image generation requests.
 * Returns the extracted prompt if matched, null otherwise.
 */
const IMAGE_REQUEST_PATTERNS = [
  /^(?:send|show|give|create|make|draw|paint|render|generate)\s+(?:me\s+)?(?:an?\s+)?(?:image|picture|photo|illustration|drawing|painting)\s+(?:of\s+)?(.+)/i,
  /^(?:schick|zeig|mach|erstell|generier|mal)\s+(?:mir\s+)?(?:ein(?:e|en)?\s+)?(?:bild|foto|zeichnung|illustration)\s+(?:von\s+)?(.+)/i,
];

function detectImageRequest(text: string): string | null {
  for (const pattern of IMAGE_REQUEST_PATTERNS) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

/**
 * Create the hub command handler.
 *
 * Returns a function that processes incoming messages (slash commands or
 * plain text) and routes them to iTerm2 sessions or API backends.
 *
 * The `ctx` parameter is provided per-message by the hub routing engine,
 * so the command handler knows how to reply to the originating adapter.
 */
export function createHubCommandHandler(): (
  text: string,
  timestamp: number,
  ctx: CommandContext,
) => void | Promise<void> {

  // ── Session resolution ──

  async function ensureActiveSession(): Promise<string> {
    const allSessions = await getSessionList();
    const allSessionIds = new Set(allSessions.map((s) => s.id));

    for (const [sid, entry] of sessionRegistry) {
      if (entry.itermSessionId && !allSessionIds.has(entry.itermSessionId)) {
        sessionRegistry.delete(sid);
        clientQueues.delete(sid);
        if (activeClientId === sid) {
          const remaining = [...sessionRegistry.values()].sort((a, b) => b.registeredAt - a.registeredAt);
          setActiveClientId(remaining.length > 0 ? remaining[0].sessionId : null);
        }
      }
    }

    if (activeItermSessionId && !allSessionIds.has(activeItermSessionId)) {
      log(`ensureActiveSession: ${activeItermSessionId.slice(0, 8)}… not in live sessions — clearing`);
      setActiveItermSessionId("");
    }

    if (!activeItermSessionId && allSessions.length > 0) {
      const busy = allSessions.find((s) => s.type === "claude" && !s.atPrompt);
      const anyClaudeSession = allSessions.find((s) => s.type === "claude");
      const pick = busy ?? anyClaudeSession ?? allSessions[0];
      if (pick) {
        setActiveItermSessionId(pick.id);
        log(`ensureActiveSession: auto-selected ${pick.name} (${pick.id.slice(0, 8)}…)`);
      }
    }

    setCachedSessionList(allSessions, Date.now());
    return activeItermSessionId;
  }

  // ── Message delivery to iTerm2 ──

  async function deliverMessage(text: string, targetSessionId?: string): Promise<boolean> {
    const resolvedId = targetSessionId
      ? (stripItermPrefix(targetSessionId) ?? targetSessionId)
      : (stripItermPrefix(activeItermSessionId) ?? activeItermSessionId);

    if (resolvedId) {
      log(`[deliver] target=${resolvedId.slice(0, 8)}...`);

      // Try AppleScript paste first (works when session accepts input)
      if (await typeIntoSession(resolvedId, text)) { log(`[deliver] paste ok`); return true; }

      // Paste failed — session might be frozen. Try to wake it by selecting
      // its tab and sending a no-op keystroke, then retry.
      log(`[deliver] paste failed for ${resolvedId.slice(0, 8)}, attempting wake...`);
      await runItermJxa(withSessionJxa(resolvedId, `          aTab.select();
          return "selected";`));
      // Brief delay for iTerm to process the tab selection
      const { execSync: execSyncWake } = require("child_process");
      try { execSyncWake("sleep 0.3"); } catch {}
      // Retry paste after wake
      if (await typeIntoSession(resolvedId, text)) { log(`[deliver] paste ok after wake`); return true; }

      // Fallback: direct TTY write (works even when AppleScript paste is blocked).
      //
      // Only reachable when the paste failed as TRANSPORT. A paste the shell
      // guard REFUSED also returns false, and falling through to here wrote the
      // very text the guard had just rejected onto the shell's screen — and then
      // returned true, so the sender was told a message Claude never saw had
      // been delivered, while the trail recorded a refusal and nothing after it.
      // isClaudeSession is the guard's own predicate and answers from the 2s
      // cache the refusal just populated, so asking costs nothing here.
      if (!await isClaudeSession(resolvedId)) {
        log(`[deliver] ${resolvedId.slice(0, 8)} is not at a live Claude prompt — no TTY fallback`);
        return false;
      }

      const ttyPath = sessionTtyCache.get(resolvedId);
      if (ttyPath) {
        log(`[deliver] paste failed, trying TTY ${ttyPath}`);
        if (writeToTty(ttyPath, text)) { log(`[deliver] tty ok`); return true; }
      }

      // Refresh TTY cache and retry
      const fresh = await snapshotAllSessions();
      updateSessionTtyCache(fresh);
      const freshTty = sessionTtyCache.get(resolvedId);
      if (freshTty) {
        log(`[deliver] retrying with fresh TTY ${freshTty}`);
        if (writeToTty(freshTty, text)) { log(`[deliver] tty ok`); return true; }
      }

      log(`[deliver] all methods failed for ${resolvedId.slice(0, 8)}`);
    }

    // Legacy fallbacks
    const bareSessionId = stripItermPrefix(activeItermSessionId) ?? activeItermSessionId;
    if (bareSessionId && bareSessionId !== resolvedId && managedSessions.has(bareSessionId)) {
      if (await typeIntoSession(bareSessionId, text)) return true;
      managedSessions.delete(bareSessionId);
    }

    if (activeItermSessionId && activeItermSessionId !== resolvedId) {
      if (await typeIntoSession(activeItermSessionId, text)) return true;
    }

    if (await isScreenLocked()) {
      const targetId = bareSessionId || activeItermSessionId;
      if (!targetId) {
        log("Screen locked — no target session for PTY fallback");
        return false;
      }
      // Same guard as the paste path above. A locked screen does not make a
      // shell tab a Claude prompt; it only takes away the route that would have
      // noticed.
      if (!await isClaudeSession(targetId)) {
        log(`Screen locked — ${targetId.slice(0, 8)} is not at a live Claude prompt, refusing PTY write`);
        return false;
      }

      let ttyPath = sessionTtyCache.get(targetId);

      if (!ttyPath) {
        log("Screen locked — TTY cache miss, attempting live snapshot refresh");
        updateSessionTtyCache(await snapshotAllSessions());
        ttyPath = sessionTtyCache.get(targetId);
        // No "first available TTY" fallback. It delivered the message to
        // whichever session happened to enumerate first — a stranger's tab —
        // and reported success.
      }

      if (ttyPath) {
        log(`Screen locked — PTY write fallback to ${ttyPath}`);
        if (writeToTty(ttyPath, text)) return true;
        log(`PTY write fallback failed for ${ttyPath}`);
      } else {
        log("Screen locked — no TTY available for PTY fallback");
      }
      return false;
    }

    log(`${activeItermSessionId ? `Session ${activeItermSessionId} is not running Claude.` : "No cached session."} Searching for another...`);

    const found = await findClaudeSession();
    if (found && await isClaudeRunningInSession(found)) {
      setActiveItermSessionId(found);
      if (await typeIntoSession(found, text)) return true;
    }

    log("No running Claude session found. Starting new one...");
    const created = await createClaudeSession();
    if (created) {
      setActiveItermSessionId(created);
      if (await typeIntoSession(created, text)) return true;
    }

    log("Failed to deliver message");
    return false;
  }

  // ── Terminal tab handling ──

  async function handleTerminal(command: string | null): Promise<void> {
    const newId = await createTerminalTab(command ?? undefined);
    if (newId) {
      managedSessions.set(newId, { name: command ?? "terminal", createdAt: Date.now() });
      setActiveItermSessionId(newId);
      log(`/t: created terminal tab ${newId}`);
    }
  }

  // ── End session (close iTerm2 tab + cleanup) ──

  async function handleEndSessionVisual(session: { id: string; name: string; paiName: string | null }): Promise<void> {
    await killSession(session.id);
    // Cleanup registry entries pointing to this iTerm session
    for (const [sid, entry] of sessionRegistry) {
      if (entry.itermSessionId === session.id) {
        sessionRegistry.delete(sid);
        clientQueues.delete(sid);
        if (activeClientId === sid) setActiveClientId(null);
      }
    }
    managedSessions.delete(session.id);
    if (activeItermSessionId === session.id) setActiveItermSessionId("");
    log(`Ended session ${session.id} ("${session.paiName ?? session.name}")`);
  }

  // ── Relocate (new visual session) ──

  /**
   * Resolve a path argument the way a person means it.
   *
   * `~` is expanded by the SHELL, not by us — so `/n ~` used to open a tab in
   * the home directory while naming the session `basename("~")`, which is the
   * literal string `~`. The tab was real and the row in the session list was
   * nonsense, presented exactly like a good one.
   *
   * Returns null when the argument is not a directory that exists, so a typo
   * is refused rather than half-executed.
   */
  function resolveTargetPath(raw: string): string | null {
    let p = raw.trim().replace(/^['"]|['"]$/g, "");
    if (!p) return null;
    if (p === "~") p = homedir();
    else if (p.startsWith("~/")) p = `${homedir()}/${p.slice(2)}`;
    p = resolvePath(p);
    try {
      if (!existsSync(p) || !statSync(p).isDirectory()) return null;
    } catch {
      return null;
    }
    return p;
  }

  async function handleRelocate(targetPath: string): Promise<string | null> {
    const command = `claude --dangerously-skip-permissions`;
    // Quoted: this reaches a shell, and a path with a space in it is ordinary.
    const quoted = `'${targetPath.replace(/'/g, "'\\''")}'`;
    const newId = await createClaudeSession(withChannelFlag(`cd ${quoted} && ${command}`));
    return newId;
  }

  // ── Main command handler ──

  return async function handleMessage(
    text: string,
    timestamp: number,
    ctx: CommandContext,
  ): Promise<void> {
    const trimmedText = text.trim();

    // --- /h, /help ---
    if (trimmedText === "/h" || trimmedText === "/help") {
      const help = [
        "*Commands*",
        "",
        "*Sessions*",
        "/s — List sessions",
        "/N — Switch to session N",
        "/N name — Switch & rename",
        "/n path — New visual session (iTerm2)",
        "/nh path — New headless session",
        "/t [cmd] — Open terminal tab",
        "/r N — Restart Claude in session N",
        "/e N — End session (close tab)",
        "",
        "*Session control*",
        "/c — Send /clear + go to Claude",
        "/p — Send \"pause session\" to Claude",
        "/ss — Screenshot",
        "/st — Session status (busy/idle)",
        "",
        "*Media*",
        "/image <prompt> — Generate an image",
        "",
        "*Watcher*",
        "/restart — Restart the adapter",
        "",
        "*Keys*",
        "/cc — Ctrl+C",
        "/esc — Escape",
        "/enter — Enter",
        "/tab — Tab",
        "/up /down /left /right — Arrows",
        "/pick N [text] — Menu select",
      ].join("\n");
      ctx.reply(help).catch(() => {});
      return;
    }

    // --- /nh <path> — new headless (API) session ---
    const nhMatch = trimmedText.match(/^\/nh\s+(.+)$/);
    if (nhMatch) {
      const targetPath = nhMatch[1].trim();
      if (targetPath && hybridManager) {
        const name = basename(targetPath);
        const session = hybridManager.createApiSession(name, targetPath);
        log(`/nh: created API session "${session.name}" (${session.id}) cwd=${session.cwd}`);
        ctx.reply(`New headless session: *${session.name}* (${session.cwd})`).catch(() => {});
      }
      return;
    }

    // --- /n <path> (aliases: /nv, /new, /relocate) — new visual session ---
    const relocateMatch = trimmedText.match(/^\/(?:n|nv|new|relocate)\s+(.+)$/);
    if (relocateMatch) {
      const targetPath = resolveTargetPath(relocateMatch[1]);
      if (!targetPath) {
        const raw = relocateMatch[1].trim();
        log(`/n: refused "${raw}" — not an existing directory`);
        ctx.reply(`Not a directory: ${raw}`).catch(() => {});
        return;
      }
      {
        const newSessionId = await handleRelocate(targetPath);
        if (newSessionId) {
          const name = basename(targetPath);
          if (hybridManager) {
            hybridManager.registerVisualSession(name, targetPath, newSessionId);
          }
          setActiveItermSessionId(newSessionId);
          log(`/n: created visual session "${name}" (iTerm2=${newSessionId})`);
          ctx.reply(`New visual session: *${name}* (${targetPath})`).catch(() => {});
        }
        return;
      }
    }

    // --- /sessions (aliases: /s) — list sessions ---
    if (trimmedText === "/sessions" || trimmedText === "/s") {
      if (hybridManager) {
        // Prune dead visual sessions before listing
        const liveSnapshots = await snapshotAllSessions();
        const liveIds = listedLiveIds(liveSnapshots);
        hybridManager.pruneDeadVisualSessions(liveIds);
        const list = await hybridManager.formatSessionList();
        ctx.reply(list).catch(() => {});
        return;
      }

      await ensureActiveSession();
      const allSessions = cachedSessionList ?? await getSessionList();
      if (allSessions.length === 0 && sessionRegistry.size === 0) {
        ctx.reply("No sessions found.").catch(() => {});
        return;
      }

      const lines = allSessions.map((s, i) => {
        const regEntry = [...sessionRegistry.values()].find((e) => e.itermSessionId === s.id);
        const label = s.paiName
          ?? (regEntry ? regEntry.name : null)
          ?? (s.path ? basename(s.path) : null)
          ?? s.name;
        const typeTag = s.type === "terminal" ? " [terminal]" : "";
        const isActive = activeItermSessionId
          ? s.id === activeItermSessionId
          : regEntry ? activeClientId === regEntry.sessionId : false;
        return `${i + 1}. ${label}${typeTag}${isActive ? " \u2190 active" : ""}`;
      });
      ctx.reply(lines.join("\n")).catch(() => {});
      return;
    }

    // --- /N [name] — switch to session N, optionally rename ---
    const sessionSwitchMatch = trimmedText.match(/^\/(\d+)\s*(.*)?$/);
    if (sessionSwitchMatch) {
      const num = parseInt(sessionSwitchMatch[1], 10);
      const newName = sessionSwitchMatch[2]?.trim() || null;

      if (hybridManager) {
        const session = hybridManager.switchToIndex(num);
        if (!session) {
          const count = hybridManager.listSessions().length;
          ctx.reply(`Invalid session number. Use /s to list (1-${count}).`).catch(() => {});
          return;
        }
        if (session.kind === "visual") {
          setActiveItermSessionId(session.backendSessionId);
        }
        log(`/N: switched to ${session.kind} session "${session.name}" (${session.id})`);
        const tag = session.kind === "api" ? " [api]" : " [visual]";
        ctx.reply(`Switched to *${session.name}*${tag}`).catch(() => {});
        return;
      }

      // Legacy fallback
      const CACHE_TTL_MS = 60_000;
      const sessions =
        cachedSessionList && (Date.now() - cachedSessionListTime < CACHE_TTL_MS)
          ? cachedSessionList
          : await getSessionList();
      if (sessions.length === 0) {
        ctx.reply("No sessions found.").catch(() => {});
        return;
      }
      if (num < 1 || num > sessions.length) {
        ctx.reply(`Invalid session number. Use /s to list (1-${sessions.length}).`).catch(() => {});
        return;
      }
      const chosen = sessions[num - 1];
      const focusResult = await runItermJxa(withSessionJxa(
        chosen.id,
        `          aSession.select();\n          return "focused";`,
        '"not_found"',
      ));
      if (focusResult === "focused") {
        setActiveItermSessionId(chosen.id);
        const regEntry = [...sessionRegistry.values()].find((e) => e.itermSessionId === chosen.id);
        if (regEntry) {
          setActiveClientId(regEntry.sessionId);
        } else {
          setActiveClientId(null);
        }

        if (newName) {
          // Explicit rename: persist, or the daemon's chosen-name re-assert
          // reverts it within a minute. A refused claim (the name is held by
          // another live session) changes nothing and says so.
          if (!(await setPersistentSessionName(chosen.id, newName)).ok) {
            ctx.reply(`Name *${newName}* is held by another live session — nothing was changed.`).catch(() => {});
            return;
          }
          await setItermSessionVar(chosen.id, newName);
          setItermTabName(chosen.id, newName);
          await setItermBadge(chosen.id, newName);
          if (regEntry) regEntry.name = newName;
        }

        const displayName = newName
          ?? chosen.paiName
          ?? (regEntry ? regEntry.name : null)
          ?? (chosen.path ? basename(chosen.path) : chosen.name);
        ctx.reply(`Switched to *${displayName}*`).catch(() => {});
      } else {
        ctx.reply("Session not found — it may have closed.").catch(() => {});
      }
      return;
    }

    // --- /t [command] — open a raw terminal tab ---
    if (trimmedText === "/t" || trimmedText === "/terminal") {
      await handleTerminal(null);
      return;
    }
    const terminalMatch = trimmedText.match(/^\/(?:t|terminal)\s+(.+)$/);
    if (terminalMatch) {
      await handleTerminal(terminalMatch[1].trim());
      return;
    }

    // --- /restart — restart the adapter (adapter handles this locally) ---
    // This is forwarded back to the originating adapter for local restart.
    // The hub cannot restart adapters directly.
    if (trimmedText === "/restart") {
      log("/restart: forwarded to adapter");
      ctx.reply("Restart command — handled by adapter.").catch(() => {});
      return;
    }

    // --- /image, /img <prompt> — generate an image (always fresh, clears context) ---
    const imageMatch = trimmedText.match(/^\/(?:image|img)\s+(.+)$/s);
    if (imageMatch) {
      const prompt = imageMatch[1].trim();
      const imgCtxKey = buildImageContextKey(ctx.source, ctx.recipient, ctx.sessionId);
      // Explicit /image command always starts fresh
      clearImageContext(imgCtxKey);
      ctx.typing(true);
      ctx.reply("On it... generating your image.").catch(() => {});
      (async () => {
        try {
          const { generateImage } = await import("./image-gen/index.js");
          const result = await generateImage({ prompt });
          ctx.typing(false);
          if (result.images.length > 0) {
            const imgBuf = result.images[0];
            await ctx.replyImage(imgBuf, prompt.slice(0, 200));
            // Store prompt + image in context for future refinements
            setImageContext(imgCtxKey, appendPromptToContext(undefined, prompt, imgBuf, "image/png"));
          }
        } catch (err) {
          ctx.typing(false);
          const errMsg = err instanceof Error ? err.message : String(err);
          ctx.reply(`Image generation failed: ${errMsg}`).catch(() => {});
          log(`/image: error — ${errMsg}`);
        }
      })().catch((err) => { ctx.typing(false); log(`/image: unhandled error — ${err}`); });
      return;
    }

    // --- /ss, /screenshot ---
    if (trimmedText === "/ss" || trimmedText === "/screenshot") {
      if (hybridManager) {
        const status = hybridManager.formatActiveStatus();
        if (status !== null) {
          ctx.reply(status).catch(() => {});
        } else {
          handleScreenshot(ctx).catch((err) => log(`/ss: unhandled error — ${err}`));
        }
        return;
      }
      handleScreenshot(ctx).catch((err) => log(`/ss: unhandled error — ${err}`));
      return;
    }

    // --- /c — clear active session context ---
    if (trimmedText === "/c") {
      if (hybridManager) {
        const active = hybridManager.activeSession;
        if (active?.kind === "api") {
          hybridManager.clearActiveSession();
          log("/c: cleared API session conversation history");
          ctx.reply("Session cleared.").catch(() => {});
          return;
        }
      }

      await ensureActiveSession();
      if (!activeItermSessionId) {
        ctx.reply("No active session.").catch(() => {});
        return;
      }
      ctx.reply("Clearing in ~10s…").catch(() => {});
      (async () => {
        const sid = activeItermSessionId;
        await new Promise((r) => setTimeout(r, 10000));
        await typeIntoSession(sid, "/clear");
        await new Promise((r) => setTimeout(r, 8000));
        await pasteTextIntoSession(sid, "go");
        await new Promise((r) => setTimeout(r, 500));
        await sendKeystrokeToSession(sid, 13);
        ctx.reply("Sent /clear + go").catch(() => {});
      })().catch((err) => log(`/c: error — ${err}`));
      return;
    }

    // --- /p — send "pause session" to active Claude session ---
    if (trimmedText === "/p") {
      await ensureActiveSession();
      if (!activeItermSessionId) {
        ctx.reply("No active session.").catch(() => {});
        return;
      }
      await typeIntoSession(activeItermSessionId, "pause session");
      ctx.reply("Sent \"pause session\"").catch(() => {});
      return;
    }

    // --- Keyboard control commands ---
    if (
      trimmedText === "/cc" ||
      trimmedText === "/esc" ||
      trimmedText === "/enter" ||
      trimmedText === "/tab" ||
      trimmedText === "/up" ||
      trimmedText === "/down" ||
      trimmedText === "/left" ||
      trimmedText === "/right" ||
      /^\/pick\s+(\d+)/.test(trimmedText)
    ) {
      if (hybridManager?.activeSession?.kind === "api") {
        ctx.reply("Keyboard commands need a visual session. Use /nv to create one.").catch(() => {});
        return;
      }
      await ensureActiveSession();
      if (!activeItermSessionId) {
        ctx.reply("No active session.").catch(() => {});
        return;
      }

      if (trimmedText === "/cc") {
        await sendKeystrokeToSession(activeItermSessionId, 3);
        ctx.reply("Ctrl+C sent").catch(() => {});
        return;
      }
      if (trimmedText === "/esc") {
        await sendKeystrokeToSession(activeItermSessionId, 27);
        ctx.reply("Esc sent").catch(() => {});
        return;
      }
      if (trimmedText === "/enter") {
        await sendKeystrokeToSession(activeItermSessionId, 13);
        ctx.reply("Enter sent").catch(() => {});
        return;
      }
      if (trimmedText === "/tab") {
        await sendKeystrokeToSession(activeItermSessionId, 9);
        ctx.reply("Tab sent").catch(() => {});
        return;
      }
      if (trimmedText === "/up") {
        await sendEscapeSequenceToSession(activeItermSessionId, "A");
        ctx.reply("\u2191").catch(() => {});
        return;
      }
      if (trimmedText === "/down") {
        await sendEscapeSequenceToSession(activeItermSessionId, "B");
        ctx.reply("\u2193").catch(() => {});
        return;
      }
      if (trimmedText === "/left") {
        await sendEscapeSequenceToSession(activeItermSessionId, "D");
        ctx.reply("\u2190").catch(() => {});
        return;
      }
      if (trimmedText === "/right") {
        await sendEscapeSequenceToSession(activeItermSessionId, "C");
        ctx.reply("\u2192").catch(() => {});
        return;
      }

      const pickMatch = trimmedText.match(/^\/pick\s+(\d+)(?:\s+(.+))?$/);
      if (pickMatch) {
        const pickNum = parseInt(pickMatch[1], 10);
        const pickText = pickMatch[2] || null;
        if (pickNum < 1) {
          ctx.reply("Pick number must be at least 1.").catch(() => {});
          return;
        }
        const sessionId = activeItermSessionId;
        (async () => {
          for (let i = 0; i < pickNum - 1; i++) {
            await sendEscapeSequenceToSession(sessionId, "B");
            await new Promise((r) => setTimeout(r, 50));
          }
          await sendKeystrokeToSession(sessionId, 13);
          if (pickText) {
            await new Promise((r) => setTimeout(r, 200));
            await typeIntoSession(sessionId, pickText);
          }
          const msgText = pickText ? `Picked option ${pickNum}: ${pickText}` : `Picked option ${pickNum}`;
          ctx.reply(msgText).catch(() => {});
        })().catch((err) => log(`/pick: error — ${err}`));
        return;
      }
    }

    // --- /r N — restart Claude in session N ---
    const restartMatch = trimmedText.match(/^\/(?:restart|r)\s+(\d+)$/);
    if (restartMatch) {
      const num = parseInt(restartMatch[1], 10);
      const sessions = await getSessionList();
      if (sessions.length === 0) {
        ctx.reply("No sessions found.").catch(() => {});
        return;
      }
      if (num < 1 || num > sessions.length) {
        ctx.reply(`Invalid session number. Use /s to list (1-${sessions.length}).`).catch(() => {});
        return;
      }
      const target = sessions[num - 1];
      if (target.type === "terminal") {
        ctx.reply("Use /e to end terminal sessions.").catch(() => {});
      } else {
        restartSession(target.id).catch((err) => log(`/r: error — ${err}`));
        ctx.reply(`Restarting session ${num}…`).catch(() => {});
      }
      return;
    }

    // --- /e N — end session (close tab + remove from registry) ---
    const endMatch = trimmedText.match(/^\/(?:end|e)\s+(\d+)$/);
    if (endMatch) {
      const num = parseInt(endMatch[1], 10);

      if (hybridManager) {
        const session = hybridManager.getByIndex(num);
        if (!session) {
          const count = hybridManager.listSessions().length;
          ctx.reply(`Invalid session number. Use /s to list (1-${count}).`).catch(() => {});
          return;
        }
        if (session.kind === "visual") {
          const itermSessions = await getSessionList();
          const target = itermSessions.find(s => s.id === session.backendSessionId);
          if (target) {
            handleEndSessionVisual(target).catch((err) => log(`/e: error — ${err}`));
          }
        }
        hybridManager.removeByIndex(num);
        log(`/e: ended ${session.kind} session "${session.name}" (${session.id})`);
        ctx.reply(`Ended session *${session.name}*.`).catch(() => {});
        return;
      }

      const sessions = await getSessionList();
      if (sessions.length === 0) {
        ctx.reply("No sessions found.").catch(() => {});
        return;
      }
      if (num < 1 || num > sessions.length) {
        ctx.reply(`Invalid session number. Use /s to list (1-${sessions.length}).`).catch(() => {});
        return;
      }
      const target = sessions[num - 1];
      handleEndSessionVisual(target).catch((err) => log(`/e: error — ${err}`));
      ctx.reply(`Ended session *${target.paiName ?? target.name}*.`).catch(() => {});
      return;
    }

    // --- /aibp <subcommand> — AIBP protocol inspection ---
    if (trimmedText === "/aibp" || trimmedText.startsWith("/aibp ")) {
      const sub = trimmedText.slice(5).trim() || "status";
      const bridge = getAibpBridge();
      if (!bridge) {
        ctx.reply("AIBP bridge not initialized.").catch(() => {});
        return;
      }

      switch (sub) {
        case "status": {
          // Combined overview: sessions + plugins + adapters
          const snapshots = await snapshotAllSessions();
          const lines: string[] = ["*AIBP Status*", ""];

          // Sessions
          lines.push(`*Sessions (${snapshots.length})*`);
          for (let i = 0; i < snapshots.length; i++) {
            const snap = snapshots[i];
            const label = snap.paiName ?? snap.tabTitle ?? snap.name;
            const isActive = snap.id === activeItermSessionId;
            const icon = snap.atPrompt ? "🟢" : "🟡";
            const tag = isActive ? " ← active" : "";
            lines.push(`${i + 1}. ${icon} *${label}*${tag}`);
            const cached = statusCache.get(snap.id);
            if (cached?.summary && Date.now() - cached.timestamp < 5 * 60 * 1000) {
              lines.push(`   _${cached.summary}_`);
            }
          }
          lines.push("");

          // Plugins
          const plugins = bridge.registry.listPlugins();
          lines.push(`*Plugins (${plugins.length})*`);
          for (const p of plugins) {
            const chCount = p.joinedChannels.size;
            lines.push(`• *${p.spec.name}* [${p.spec.type}] — ${p.status}${chCount > 0 ? ` (${chCount} ch)` : ""}`);
          }
          lines.push("");

          // Channels with activity
          const channels = bridge.registry.listChannels();
          const activeChannels = channels.filter(ch => ch.members.size > 0);
          if (activeChannels.length > 0) {
            lines.push(`*Channels (${activeChannels.length})*`);
            for (const ch of activeChannels) {
              const age = ch.lastMessageTs ? `${Math.round((Date.now() - ch.lastMessageTs) / 1000)}s ago` : "no activity";
              const outbox = ch.outbox.length > 0 ? `, ${ch.outbox.length} buffered` : "";
              lines.push(`• ${ch.channel} — ${ch.members.size} member(s), ${age}${outbox}`);
            }
            lines.push("");
          }

          // Peers (mesh)
          const peers = bridge.listPeers();
          if (peers.length > 0) {
            lines.push(`*Peers (${peers.length})*`);
            for (const p of peers) lines.push(`• ${p}`);
          }

          ctx.reply(lines.join("\n")).catch(() => {});
          return;
        }

        case "plugins": {
          const plugins = bridge.registry.listPlugins();
          const lines: string[] = [`*AIBP Plugins (${plugins.length})*`, ""];
          for (const p of plugins) {
            lines.push(`*${p.address}*`);
            lines.push(`  Type: ${p.spec.type} | Status: ${p.status}`);
            lines.push(`  Caps: ${p.spec.capabilities.join(", ")}`);
            if (p.joinedChannels.size > 0) {
              lines.push(`  Channels: ${Array.from(p.joinedChannels).join(", ")}`);
            }
            if (p.spec.commands?.length) {
              lines.push(`  Commands: ${p.spec.commands.map(c => c.name).join(", ")}`);
            }
            lines.push("");
          }
          ctx.reply(lines.join("\n")).catch(() => {});
          return;
        }

        case "channels": {
          const channels = bridge.registry.listChannels();
          const lines: string[] = [`*AIBP Channels (${channels.length})*`, ""];
          for (const ch of channels) {
            const members = Array.from(ch.members).join(", ") || "(empty)";
            const age = ch.lastMessageTs ? `last: ${Math.round((Date.now() - ch.lastMessageTs) / 1000)}s ago` : "no activity";
            lines.push(`*${ch.channel}*`);
            lines.push(`  Members: ${members}`);
            lines.push(`  ${age}${ch.outbox.length > 0 ? ` | outbox: ${ch.outbox.length}` : ""}`);
            lines.push("");
          }
          ctx.reply(lines.join("\n")).catch(() => {});
          return;
        }

        case "commands": {
          const commands = bridge.listCommands();
          const lines: string[] = [`*AIBP Commands (${commands.length})*`, ""];
          // Group by owner
          const byOwner = new Map<string, typeof commands>();
          for (const cmd of commands) {
            const group = byOwner.get(cmd.owner) ?? [];
            group.push(cmd);
            byOwner.set(cmd.owner, group);
          }
          for (const [owner, cmds] of byOwner) {
            lines.push(`*${owner}*`);
            for (const c of cmds) {
              const desc = c.spec?.description ? ` — ${c.spec.description}` : "";
              const args = c.spec?.args ? ` ${c.spec.args}` : "";
              lines.push(`  /${c.name}${args}${desc}`);
            }
            lines.push("");
          }
          ctx.reply(lines.join("\n")).catch(() => {});
          return;
        }

        case "peers": {
          const peers = bridge.listPeers();
          if (peers.length === 0) {
            ctx.reply("No mesh peers connected.").catch(() => {});
          } else {
            const lines = [`*AIBP Mesh Peers (${peers.length})*`, ""];
            for (const p of peers) lines.push(`• ${p}`);
            ctx.reply(lines.join("\n")).catch(() => {});
          }
          return;
        }

        case "help": {
          ctx.reply([
            "*AIBP Commands*",
            "",
            "/aibp status — Overview (sessions, plugins, channels)",
            "/aibp plugins — Registered plugins with capabilities",
            "/aibp channels — Active channels with members",
            "/aibp commands — All registered commands by owner",
            "/aibp peers — Mesh network peers",
            "/aibp help — This help",
          ].join("\n")).catch(() => {});
          return;
        }

        default:
          ctx.reply(`Unknown subcommand: ${sub}. Try /aibp help`).catch(() => {});
          return;
      }
    }

    // --- /status, /st — alias for /aibp status ---
    if (trimmedText === "/status" || trimmedText === "/st") {
      return handleMessage("/aibp status", timestamp, ctx);
    }

    // --- Image refinement pre-check ---
    // If the user has an active image context, short messages like "with a tie"
    // or "make it watercolor" should be caught as refinements even if they don't
    // match IMAGE_REQUEST_PATTERNS (which require "send/show/make me an image...").
    const imgCtxKey = buildImageContextKey(ctx.source, ctx.recipient, ctx.sessionId);
    const existingImageCtx = getImageContext(imgCtxKey);
    const imageNlMatch = detectImageRequest(trimmedText);

    // Refinement shortcut: if image context exists and no NL match, try classifying
    // the raw message. If it classifies as "refine", intercept it.
    let forceRefinement = false;
    if (!imageNlMatch && existingImageCtx && existingImageCtx.promptHistory.length > 0) {
      const preCheck = classifyImageRequest(trimmedText, existingImageCtx);
      if (preCheck.type === "refine") {
        forceRefinement = true;
      }
    }

    if (imageNlMatch || forceRefinement) {
      const imageCtx = existingImageCtx;
      const classification = imageNlMatch
        ? classifyImageRequest(imageNlMatch, imageCtx)
        : classifyImageRequest(trimmedText, imageCtx);

      // Only intercept if the classifier found an actual image signal.
      // "unrelated" falls through to normal routing (Claude, slash commands, etc.).
      if (classification.type !== "unrelated") {
        if (classification.type === "new") {
          clearImageContext(imgCtxKey);
        }

        ctx.typing(true);
        ctx.reply("On it... generating your image.").catch(() => {});

        (async () => {
          try {
            const { generateImage, getConfiguredProvider } = await import("./image-gen/index.js");

            let imgBuf: Buffer;
            let effectivePrompt: string;

            if (classification.type === "refine" && imageCtx) {
              const updatedHistory = [...imageCtx.promptHistory, classification.prompt];
              effectivePrompt = buildChainedPrompt(updatedHistory);

              // Prefer native img2img if the provider supports it and we have a previous image
              const provider = getConfiguredProvider();
              if (provider.refine && imageCtx.lastImage) {
                log(`image-gen: using native img2img (refine) — provider=${provider.name}`);
                const result = await provider.refine({
                  prompt: classification.prompt,
                  sourceImage: imageCtx.lastImage,
                  sourceMime: imageCtx.lastImageMime,
                  strength: 0.7,
                });
                imgBuf = result.images[0];
              } else {
                log(`image-gen: refining via prompt chaining — "${effectivePrompt.slice(0, 80)}"`);
                const result = await generateImage({ prompt: effectivePrompt });
                imgBuf = result.images[0];
              }

              await ctx.replyImage(imgBuf, classification.prompt.slice(0, 200));
              setImageContext(imgCtxKey, appendPromptToContext(imageCtx, classification.prompt, imgBuf, "image/png"));
            } else {
              // New image
              effectivePrompt = classification.prompt;
              const result = await generateImage({ prompt: effectivePrompt });
              imgBuf = result.images[0];
              await ctx.replyImage(imgBuf, effectivePrompt.slice(0, 200));
              setImageContext(imgCtxKey, appendPromptToContext(undefined, effectivePrompt, imgBuf, "image/png"));
            }

            ctx.typing(false);
          } catch (err) {
            ctx.typing(false);
            const errMsg = err instanceof Error ? err.message : String(err);
            ctx.reply(`Image generation failed: ${errMsg}`).catch(() => {});
            log(`image-gen: error — ${errMsg}`);
          }
        })().catch((err) => { ctx.typing(false); log(`image-gen: unhandled error — ${err}`); });
        return;
      }
    }

    // --- Plain text / unrecognized commands → dispatch to iTerm2 ---

    // Backstop: only the operator's own words are typed. The adapter classifies
    // with whatsapp_inbound; this keeps a mislabelled message from being typed.
    if (ctx.fromOperator === false) {
      log(`hub: ignoring non-operator ${ctx.source} message — never typed`);
      return;
    }

    dispatchIncomingMessage(text, timestamp);

    // Prefix with adapter source tag so Claude knows where to reply
    const tag = ctx.source === "pailot"
      ? "PAILot"
      : ctx.source === "telex"
        ? "Telex"
        : "Whazaa";

    let textToDeliver: string;
    if (trimmedText.startsWith("!")) {
      textToDeliver = text.replace(/^!/, "");
    } else if (trimmedText.startsWith("/")) {
      textToDeliver = text;
    } else if (/^\[(?:PAILot|Whazaa|Telex)(?::(?:voice|meeting))?\]/.test(trimmedText)) {
      // Already prefixed (e.g. voice batch adds [PAILot:voice], meeting turns
      // arrive as [PAILot:meeting] before routing) — pass through, do not re-tag
      textToDeliver = text;
    } else if (/^\[(?:Voice note|Audio)\]:/.test(trimmedText)) {
      textToDeliver = `[${tag}:voice] ${text}`;
    } else {
      textToDeliver = `[${tag}] ${text}`;
    }

    // Route based on active session kind
    const activeHybrid = hybridManager?.activeSession;
    if (activeHybrid?.kind === "api") {
      deliverViaApi(hybridManager!.apiBackend, textToDeliver, activeHybrid.backendSessionId, {
        sendText: (replyText) => ctx.reply(replyText),
        sendVoice: (buffer, transcript) => ctx.replyVoice(buffer, transcript ?? ""),
      });
      return;
    }

    // Visual session — deliver to iTerm2
    await deliverMessage(textToDeliver, ctx.sessionId);
  };
}
