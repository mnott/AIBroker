import "./home-guard.js";
/**
 * pailot/control/in must reach the dedicated control branch, not the
 * session-id regex (which used to match "control" as a session id and
 * skip the hello / debug_state_response interception — see mqtt-broker.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleInboundPublish, setMqttInboundHandler } from "../src/adapters/pailot/mqtt-broker.js";

function packet(topic: string, payload: Record<string, unknown>) {
  return { topic, payload: Buffer.from(JSON.stringify(payload)) };
}

const client = { id: "pailot-test-client", conn: { remoteAddress: "127.0.0.1", remotePort: 1234 } };

/** Capture log() output (writes straight to stderr) for one call. */
function captureLog(fn: () => void): string {
  const orig = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: any) => { out += chunk.toString(); return true; }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = orig;
  }
  return out;
}

test("hello on pailot/control/in is logged and not forwarded to the hub", () => {
  let forwarded: unknown = undefined;
  setMqttInboundHandler((sessionId, type, payload) => { forwarded = { sessionId, type, payload }; });

  const out = captureLog(() => {
    handleInboundPublish(
      packet("pailot/control/in", { msgId: "hello-1", type: "command", command: "hello", args: { device: "iPhone", os: "iOS 18" } }),
      client,
    );
  });

  assert.match(out, /\[MQTT\] hello from pailot-test-client/);
  assert.equal(forwarded, undefined, "hello must not be forwarded to the hub");
});

test("catch_up on pailot/control/in is forwarded exactly as before", () => {
  let forwarded: { sessionId: string | undefined; type: string; payload: Record<string, unknown> } | undefined;
  setMqttInboundHandler((sessionId, type, payload) => { forwarded = { sessionId, type, payload }; });

  const payload = { msgId: "catchup-1", type: "command", command: "catch_up", args: { since: 0 } };
  handleInboundPublish(packet("pailot/control/in", payload), client);

  assert.ok(forwarded, "catch_up must reach the hub");
  assert.equal(forwarded!.sessionId, undefined, "control commands carry no sessionId");
  assert.equal(forwarded!.type, "command");
  assert.equal((forwarded!.payload as Record<string, unknown>).command, "catch_up");
});

import { mqttCredentialsValid, resolveMqttBindHost } from "../src/adapters/pailot/mqtt-broker.js";

test("mqtt-auth: exact token accepted, wrong/short/long/missing rejected", () => {
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3cr3t")), true);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3cr3x")), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3c")), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", Buffer.from("s3cr3t!")), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "pailot", undefined), false);
  assert.equal(mqttCredentialsValid("s3cr3t", "other", Buffer.from("s3cr3t")), false);
});

test("mqtt-bind: no token still binds network (warning), MQTT_BIND overrides", () => {
  assert.equal(resolveMqttBindHost(undefined, undefined), undefined);
  assert.equal(resolveMqttBindHost(undefined, "127.0.0.1"), "127.0.0.1");
  assert.equal(resolveMqttBindHost(undefined, "0.0.0.0"), "0.0.0.0");
  assert.equal(resolveMqttBindHost("tok", undefined), undefined);
  assert.equal(resolveMqttBindHost("tok", "0.0.0.0"), "0.0.0.0");
});

/**
 * UTF-8 integrity on the app -> hub TEXT path (worker/20261128-234829-69116).
 * Root cause of the reported corruption ("Qualit?t"): mqtt_client's
 * MqttClientPayloadBuilder.addString() writes UTF-16 code units — "ä" ships
 * as the single byte 0xE4, which the hub's utf8 decode maps to U+FFFD.
 * The app must publish with addUTF8String(); these tests pin the hub side:
 * a valid utf8 payload must survive decode intact, and latin1-encoded bytes
 * (the old app behaviour) must NOT round-trip — so any regression that
 "re-latin1s" the wire is caught here.
 */
const UMLAUTS = "Qualität äöüß éèç ąęł";

test("utf8 text payload decodes intact through handleInboundPublish", () => {
  let received: Record<string, unknown> | undefined;
  setMqttInboundHandler((_sessionId, _type, payload) => { received = payload; });

  const wire = Buffer.from(JSON.stringify({ msgId: "u1", type: "text", sessionId: "s-1", content: UMLAUTS }), "utf8");
  handleInboundPublish({ topic: "pailot/s-1/in", payload: wire }, client);

  assert.ok(received, "text payload must reach the hub handler");
  assert.equal(received!.content, UMLAUTS, "umlauts must survive utf8 decode byte-for-byte");
});

test("latin1-encoded payload (old addString behaviour) corrupts umlauts — proves wire must be utf8", () => {
  let received: Record<string, unknown> | undefined;
  setMqttInboundHandler((_sessionId, _type, payload) => { received = payload; });

  // Simulate the broken app encode: UTF-16 code units written as raw bytes.
  const json = JSON.stringify({ msgId: "u2", type: "text", sessionId: "s-1", content: UMLAUTS });
  const broken = Buffer.alloc(json.length);
  for (let i = 0; i < json.length; i++) broken[i] = json.charCodeAt(i) & 0xff;

  handleInboundPublish({ topic: "pailot/s-1/in", payload: broken }, client);

  assert.ok(received, "broken payload must still be dispatched");
  const content = received!.content as string;
  assert.notEqual(content, UMLAUTS, "latin1 wire bytes must NOT round-trip (guards the app-side fix)");
  assert.ok(content.includes("Qualit�"), 'the reported corruption: "ä" -> U+FFFD');
});
