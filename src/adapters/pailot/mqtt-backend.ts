/**
 * adapters/pailot/mqtt-backend.ts — the seam between mqtt-broker.ts (taps,
 * helpers, inbound dispatch, discovery) and the thing that actually speaks MQTT
 * to the app. Backends: "aedes" (in-process, default) and "nats" (nats-server
 * with its native MQTT listener).
 */

export interface MqttBackendStartOpts {
  port: number;
  token?: string;
  bindHost?: string;
  version?: string;
}

/** Hooks the backend calls back into mqtt-broker.ts with. */
export interface MqttBackendHooks {
  /** One app->hub publish (topic + payload), same shape aedes hands over. */
  inbound(packet: { topic: string; payload: Buffer }, client: unknown): void;
  /** A client id appeared (true) / went away (false). */
  clientChanged(id: string, connected: boolean, remote: string, total: number): void;
}

export interface MqttBackend {
  readonly name: "aedes" | "nats";
  /** Resolves once the app-facing listener and the publish path are up; rejects if it cannot start. */
  start(opts: MqttBackendStartOpts, hooks: MqttBackendHooks): Promise<void>;
  stop(): void;
  publish(topic: string, json: string, opts: { qos: number; retain: boolean }): void;
  isRunning(): boolean;
  clientIds(): string[];
  /** True when the loopback publish client is connected (used for the retained purge). */
  loopbackReady(): boolean;
  /** Whether the listener is TLS (status payload). */
  tls(): boolean;
}
