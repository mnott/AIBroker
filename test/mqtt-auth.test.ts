import "./home-guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mqttCredentialsValid } from "../src/adapters/pailot/mqtt-broker.js";

test("mqtt-auth+ accepts exact credentials only", () => {
  assert.equal(mqttCredentialsValid("pailot", Buffer.from("tok"), "tok"), true);
  assert.equal(mqttCredentialsValid("pailot", "tok", "tok"), true);
  assert.equal(mqttCredentialsValid("other", Buffer.from("tok"), "tok"), false);
  assert.equal(mqttCredentialsValid("pailot", Buffer.from("tok2"), "tok"), false);
  assert.equal(mqttCredentialsValid("pailot", Buffer.from("t"), "tok"), false);
  assert.equal(mqttCredentialsValid("pailot", undefined, "tok"), false);
  assert.equal(mqttCredentialsValid(undefined, Buffer.from("tok"), "tok"), false);
});
