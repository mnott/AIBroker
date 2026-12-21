# Kept tests

Tests are governed: a test file stays only with evidence. (a) a real product bug it guarded (fixing commit), (b) it pins a security guard or destructive-operation block, (c) it pins an external contract other software depends on. One-time tests are discarded after use. Add a file here with its evidence or do not commit it. Run the core with `npm test` (`--test-concurrency=2`). `test/home-guard.ts` is the preload that redirects HOME; `test/linux/` holds the documented VM/Docker acceptance scripts.

| File | Class | Evidence |
| --- | --- | --- |
| test/inbound-signature.test.ts | b | webhook signature verification on the inbound route (8eac204) |
| test/todoist-webhook.test.ts | a,b | Todoist webhook HMAC check, claim and dispatch (d4675f0, 31065f5, 285e6f9) |
| test/todoist-oauth.test.ts | a,b | OAuth token handling and state check (d7c0475); cross-process refresh lock — two processes, one rotation (2026-11-19 reuse-detected revocations) |
| test/todoist-reply.test.ts | a | reply writes with the account credentials, no webhook echo loop (2ab8556, 3a1a46a); reply and activity read share one token + unified v1 API, a 401 surfaces as a dead grant not an empty inbox (2026-11-19 477 incident) |
| test/inbound-echo.test.ts | a | a session never receives its own issue write back through the route (dfe2825) |
| test/a2a-schema.test.ts | c | A2A message/task schema other agents depend on |
| test/a2a-server.test.ts | c | A2A server endpoints and agent card, the wire peers call |
| test/aibp.test.ts | c | AIBP envelope wire protocol shared with PAILot |
| test/mqtt-broker-control-routing.test.ts | a,c | pailot/control/in reaches the control branch, not the session regex (8a293c2) |
| test/dispatch.test.ts | a | dispatch targets the right session/project (666ab09, d7c0475, 31065f5) |
| test/send-to-session-identity.test.ts | a | send_to_session identity; failed enumeration is not "not found" (9abd729) |
| test/name-authority.test.ts | a,b | user-chosen name outranks generated ones, so name-targeted sends hit the right session (9abd729, 0324273) |
| test/attach-routing.test.ts | a | names and PAILot routing follow the live attach pane |
| test/exited-session-safety.test.ts | a,b | never type into a shell left by an exited Claude (666ab09) |
| test/launch-guard.test.ts | a,b | launch refuses unsafe targets (9abd729) |
| test/drain-mailbox-worker-guard.test.ts | b | a worker never drains the pane owner's mailbox |
| test/pointer-guard.test.ts | b | pointer never typed into an input line with unsent text |
| test/manage-type-guard.test.ts | a,b | manager never types into the wrong pane or over operator text (ffb625f, fa10c02) |
| test/manage-operator-only.test.ts | b | only the operator can end or shorten a goal |
| test/shell-injection.test.ts | a,b | shell/AppleScript injection escaping (6e5631e) |
| test/home-guard.test.ts | b | tests cannot touch the real home directory |
| test/source-hygiene.test.ts | a | no invisible bytes (NUL) in source, shipped in two releases (3bdba07) |
| test/json-store.test.ts | a | durable state files must not overwrite themselves with an empty default (1d50424) |
| test/persistence.test.ts | a | session registry and voice config never delete themselves (d4675f0, 7265d38, 6b07e99) |
| test/session-names-durability.test.ts | a | session-names.json loss makes projects unroutable (1d50424) |
| test/owner-rename.test.ts | b | `owner rename` rewrites live state: exact match only, history untouched, webhook secrets never printed (operator-requested) |
| test/message-queue.test.ts | a | PAILot queue: 95 MB buffered messages must not be lost (61f48f4) |
| test/mail-ingress.test.ts | b | mail ingress sender gate (allowlist + topmost Authentication-Results, spoofed lower header ignored) and unconditional send rules (allowlist, accepted in-reply-to for non-self, operatorCc always Cc) pin an operator-approved security exception |
| test/inbound-held.test.ts | a | webhook events held for coalescing survive a daemon restart, delivered once (live loss 2026-11-08) |
| test/sync-facade-refresh.test.ts | a | transport facade background refresh recursed into snapshotAllSessions: RangeError on every status (this fix) |
| test/native-peers.test.ts | a | native peer detection from registry dir, path A of #28 |
| test/pailot-home-launch.test.ts | a | PAILot home launch failed: literal '~' was single-quoted so the shell never expanded it (live 2026-11-24); pins tilde expansion in both launch builders and the nonexistent-dir refusal |
| test/mailbox-help.test.ts | b | PAI detects mailbox --follow support by reading the help text; a missing flag silently falls back to the one-shot waiter, so the help must advertise it |
| test/handover-hook.test.ts | a | goal session compacted at 931k with no handover: typed ask idle-gated and trigger from this session only; pins marker-once hook delivery and project-min trigger (2026-11-24) |
| test/manage-goal-active.test.ts | a | manager re-typed the same /goal into a busy session every ~46 min while its goal was still active (live 2026-11-25: arms at 22:47, 23:35, 00:21, 01:07, 01:53, 02:39); pins the transcript check that stops the re-arm |
| test/manage-goal-line-pure.test.ts | a | ceiling (every quiet tick past 46 min) rewrote the brief via goalText — read-only check mutating state; pins goalLineFor purity and goalText==goalLineFor |
| test/tts-chunking.test.ts | a | aibroker_speak/voice notes cut off long text at kokoro token window; chunked synthesis (2026-11-25) |
| test/playback.test.ts | a | serial queue, streaming order, recording hold |
| test/session-voice.test.ts | a | per-session voice settings store: defaults, clamp/round, guarded persistence |
| test/voice-handlers.test.ts | a | session-scoped voice_config/speak/repeat/stop handlers over the hub socket |
| test/tts-sidecar.test.ts | c | pins the mlx sidecar wire protocol (JSON request, streamed int16 PCM frames, error frames) that tts-sidecar/server.py and the daemon both depend on; guards CPU fallback when the sidecar is absent |
| test/ble-frame.test.ts | a | wire framing is a cross-package protocol (hub+app); split/merge/oversize regressions break the link silently |
| test/ble-bridge.test.ts | a | bridge auth/ready/inbound/outbound contract with fake helper; token bypass would expose hub commands |
| test/stt.test.ts | a | STT backend order whisper-server > whisper-cli > python, WAV args, empty/invalid audio (2026-11-26 slow+empty PAILot voice note) |
| test/stt-langs.test.ts | a | 2026-11-26 auto language detection transcribed a short German/English voice note as Portuguese; transcription restricted to allowed set |
| test/push-payload.test.ts | c | pins APNs encrypted push + push-audio wire contract the iOS extension codes against |
| test/p2p-bridge.test.ts | a | p2p link auth/ready/large-payload/timeout contract with fake helper; auth bypass would expose hub commands |
| test/hub-discovery.test.ts | a | hub address publication + mDNS start/stop with fake |
| test/ota-build.test.ts | c | OTA upload form contract: build field and 'V (B)' version split |
| test/manage-leftover-clear.test.ts | a | Regression: Ctrl-U-immune leftover input line left a session unarmed all night with 425 identical alerts (2026-11-27) |
| test/ota-escape.test.ts | a | OTA landing/manifest must escape publisher fields |
| test/appchannel.test.ts | a | app channel protocol, routing, auth, confirm flow |
| test/public-sanitizer.test.ts | b | pins the deny-list that blocks site details and secrets before any public GitHub post (forge #7) |
| test/mcp-skills.test.ts | c | MCP skill resources/prompts and short instructions: external contract MCP clients read (resources/list+read, prompts/list+get) |
| test/agentish-traffic.test.ts | c | AG2 validator pinned to recorded real inter-agent traffic (issue #1) |
| test/public-twin.test.ts | b | public-twin refuses to post site details to GitHub; mapping/dedup contract |
| test/twin-http.test.ts | a | fake-HTTP contract for twin clients |
| test/lang-detect.test.ts | c | pins majority-language selection contract that voice replies depend on (en/de/fr/pl routing) |
| test/stt-debug.test.ts | a | 2026-11-28 PAILot voice notes detected as en while operator spoke German; pins the stt-debug forensics capture (source+wav+top3 sidecar, prune to 20) that makes the misdetection replayable |
| test/tts-voice-select.test.ts | a | live bug 2026-11-28: pailot_tts with voice de_DE-kerstin-low spoke thorsten-medium because LANG_VOICES dropped the caller's explicit voice for non-English text; pins explicit-voice-wins-if-fits language routing |
| test/meeting-handler.test.ts | c | pins the meeting_* wire contract (chunk/gap/stop, dedup, empty-STT drop) between the PAILot app and the hub |
| test/screenshot-progress.test.ts | a | Proves the fix for the 'Capturing screenshot...' spam bug: a PAILot-originated screenshot must not store/push progress text (daemon/screenshot.ts ctx.reply replaced by ephemeral typing) while still delivering the image via replyImage. Regression guard against APNs push floods from Navigate-view auto-screenshots. |
| test/manage-alert-routing.test.ts | a | Live 2026-11-29: 50 routine stall-recovery notes pushed to the wrong (active) session via routeToMobile(''). Pins: stall re-arm produces no push; operator alerts route to the managed session id; ALERT_DEDUP kept. |
| test/mime.test.ts | a | pailot_send_file sent .md as OCTET-STREAM (live 2026-11-29): MIME_MAP lacked .md/.markdown/.yaml/.yml/.log/.html; pins lookupMime for text/document types |
| test/pane-open.test.ts | a | pane_open verb: fake osascript runner covers split args, tab, uuid strip, error surfacing, validation |
| test/mcp-channel.test.ts | a | unit tests for mcp channel push module (pure functions, fake deps) |
| test/activity.test.ts | a | activity feed append/route/no-push: rotation+filter, activity IPC appends and forwards silent/direct to PAILot, silent broadcastText skips APNs |
| test/mqtt-backend-contract.test.ts | c | PAILot app wire contract (MQTT over TLS, user pailot, QoS1, retained status, inbound routing) must hold identically on the aedes and nats backends |
| test/mail-gmail.test.ts | a | gmail REST ingress: sender/DKIM gate, history+push dedup, 404 resync, watch renewal, poll-only fallback; IMAP config unaffected |
| test/fixtures/agentish-traffic/chains.json | c | fixture for test/agentish-traffic.test.ts |
| test/fixtures/agentish-traffic/invalid.jsonl | c | fixture for test/agentish-traffic.test.ts |
| test/fixtures/agentish-traffic/valid.jsonl | c | fixture for test/agentish-traffic.test.ts |
| test/linux/real-claude-guest.sh | c | guest half of vm-acceptance.sh --real-claude: drives real Claude Code in tmux by reading the pane (v0.61.0 Linux acceptance, fbc2360) |
| test/linux/task-prompt.txt | c | fixture prompt consumed by test/linux/real-claude-guest.sh (v0.61.0 Linux acceptance, fbc2360) |
| test/manage-api-error-alert.test.ts | a | live 2026-12-01: managed session PAI had 14 consecutive API-error turns over 4h (server_error, isApiErrorMessage); manager logged 'goal still active' every tick and alerted nobody; operator found the hung session by hand. Pins the once-per-streak API-error alert on the transcript tail. |
