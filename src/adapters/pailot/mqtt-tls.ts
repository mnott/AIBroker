/**
 * adapters/pailot/mqtt-tls.ts — self-signed TLS certificate shared by the MQTT
 * backends (aedes in-process, nats-server via nats.conf). The PAILot app pins
 * this certificate, so both backends must serve the same files.
 */

import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { log } from "../../core/log.js";

/** Resolved on every call so a redirected HOME (tests) is respected. */
export function tlsPaths(): { dir: string; cert: string; key: string } {
  const dir = join(process.env.HOME ?? "/tmp", ".aibroker", "tls");
  return { dir, cert: join(dir, "cert.pem"), key: join(dir, "key.pem") };
}

/**
 * Ensure a self-signed TLS certificate exists at ~/.aibroker/tls/.
 * Generates one using openssl if missing. Returns { key, cert } buffers.
 */
export function ensureTlsCert(): { key: Buffer; cert: Buffer } | null {
  const { dir, cert, key } = tlsPaths();
  try {
    if (!existsSync(cert) || !existsSync(key)) {
      log("[MQTT] TLS: generating self-signed certificate...");
      mkdirSync(dir, { recursive: true });

      // Generate a 2048-bit RSA key and a self-signed cert valid for 10 years
      execFileSync("openssl", [
        "req",
        "-x509",
        "-newkey", "rsa:2048",
        "-keyout", key,
        "-out", cert,
        "-days", "3650",
        "-nodes",
        "-subj", "/CN=aibroker.local/O=AIBroker/C=CH",
        "-addext", "subjectAltName=DNS:aibroker.local,DNS:localhost,IP:127.0.0.1",
      ], { stdio: "pipe" });

      log(`[MQTT] TLS: certificate generated at ${dir}`);
    } else {
      log("[MQTT] TLS: using existing certificate");
    }

    return { key: readFileSync(key), cert: readFileSync(cert) };
  } catch (err) {
    log(`[MQTT] TLS: certificate setup failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}
