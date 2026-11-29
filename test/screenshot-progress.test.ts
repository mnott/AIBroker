import "./home-guard.js";
/**
 * test/screenshot-progress.test.ts — a PAILot screenshot must not store or push
 * progress text. Live case 2026-11-29: the Navigate view requests a screenshot
 * after every keypress, and daemon/screenshot.ts replied "Capturing screenshot..."
 * through ctx.reply — which for app-originated screenshots routes to
 * broadcastText: persisted as chat text and APNs-pushed to every device (711 push
 * lines in one hub log). Progress is now an ephemeral typing signal; the image
 * itself must still be delivered.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

// --- Mock every external dependency screenshot.ts pulls in ---
mock.module("../src/adapters/iterm/core.js", {
  namedExports: {
    runItermJxa: async () => "12345",
    isScreenLocked: async () => false,
    stripItermPrefix: (s?: string) => s ?? "",
    snapshotAllSessions: async () => [],
    withSessionJxa: (_id: string, body: string) => body,
  },
});
mock.module("../src/adapters/iterm/sessions.js", {
  namedExports: {
    listClaudeSessions: async () => [{ id: "sess-1", name: "Test" }],
  },
});
mock.module("../src/transport/sync-facade.js", {
  namedExports: {
    snapshotAllSessions: async () => [],
    routeToTmux: () => false,
    captureSession: async () => null,
  },
});
mock.module("../src/transport/policy.js", {
  namedExports: { itermInPlay: () => true },
});
// screenshot.ts does `promisify(execFile)` at module load — the mock's execFile
// must be a promisifiable callback function. promisify resolves to the bound
// copy stored on the function, so the mock signature is what matters.
mock.module("node:child_process", {
  namedExports: {
    execFile(_cmd: string, _args: string[], _opts: unknown, cb?: (...a: unknown[]) => void) {
      if (typeof cb === "function") cb(null, "", "");
    },
  },
});
// The capture writes a PNG to tmpdir then reads it back; the stubbed execFile
// above never creates that file, so readFileSync must return the PNG bytes.
mock.module("node:fs", {
  namedExports: {
    readFileSync: () => png,
    unlinkSync: () => {},
  },
});

const textBroadcasts: string[] = [];
const imageBroadcasts: Array<{ buffer: Buffer; caption?: string }> = [];
mock.module("../src/adapters/pailot/gateway.js", {
  namedExports: {
    broadcastText: async (text: string) => { textBroadcasts.push(text); },
    broadcastImage: async (buffer: Buffer, caption?: string) => { imageBroadcasts.push({ buffer, caption }); },
  },
});

const S = await import("../src/daemon/screenshot.js");

function makeCtx(source: "pailot" | "whatsapp") {
  const replies: string[] = [];
  const images: Array<{ buffer: Buffer; caption?: string }> = [];
  const typing: boolean[] = [];
  return {
    ctx: {
      reply: async (text: string) => { replies.push(text); },
      replyImage: async (buffer: Buffer, caption?: string) => { images.push({ buffer, caption }); },
      replyVoice: async () => {},
      typing: (active: boolean) => { typing.push(active); },
      source,
      sessionId: "sess-1",
    },
    replies,
    images,
    typing,
  };
}

test("PAILot screenshot: no stored progress text, image still delivered", async () => {
  const { ctx, replies, images, typing } = makeCtx("pailot");
  await S.handleScreenshot(ctx);

  // The bug's signature: a chat bubble pushed to every device per keypress.
  assert.equal(replies.length, 0, `expected no text replies, got: ${JSON.stringify(replies)}`);
  assert.ok(!replies.some(r => r.includes("Capturing screenshot")), "progress text must not be stored as a message");
  // The image itself is delivered through the originating adapter.
  assert.equal(images.length, 1);
  assert.ok(Buffer.isBuffer(images[0].buffer));
  assert.equal(images[0].caption, "Screenshot");
  // Progress is an ephemeral typing signal: on before capture, off after delivery.
  assert.deepEqual(typing, [true, false]);
});

test("progress text is never broadcast to other channels either", async () => {
  const { ctx } = makeCtx("pailot");
  await S.handleScreenshot(ctx);
  assert.equal(textBroadcasts.length, 0, `expected no broadcasts, got: ${JSON.stringify(textBroadcasts)}`);
});

test("WhatsApp screenshot still gets its image back through the transport", async () => {
  const { ctx, replies, images } = makeCtx("whatsapp");
  await S.handleScreenshot(ctx);
  assert.ok(!replies.some(r => r.includes("Capturing screenshot")), "progress text must not be stored as a message");
  assert.equal(images.length, 1);
  assert.ok(Buffer.isBuffer(images[0].buffer));
});
