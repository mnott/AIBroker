# PAILot MQTT brokers

The app-facing MQTT broker sits behind a seam (`src/adapters/pailot/mqtt-backend.ts`) with two backends; the app sees no difference (TLS, user `pailot`, password `MQTT_TOKEN`, port `MQTT_PORT`/`PAILOT_PORT`, same pinned cert `~/.aibroker/tls`).

- `aedes` (default): in-process. Used whenever `pailot.broker` is missing or anything but `"nats"`.
- `nats`: nats-server with its native MQTT listener (conf and launchd plist `com.aibroker.nats` under `~/.aibroker/nats`). Hub publishes go through an MQTT loopback client (QoS1 + retain); inbound uses NATS subscriptions `pailot.*.in` + `pailot.device.token`; client counts come from the monitor port `/connz`. Client port `AIBROKER_NATS_PORT` (4222) and monitor `AIBROKER_NATS_MONITOR` (8222) bind 127.0.0.1 only. If nats-server is not reachable within ~5 s the hub logs loudly and falls back to aedes.

Switch: `aibroker nats setup`, `aibroker nats start`, set `{"pailot":{"broker":"nats"}}` in `~/.aibroker/config.json`, restart the daemon via launchd.

Rollback: set `"broker":"aedes"` (or remove the key), restart the daemon, then `aibroker nats stop`.
