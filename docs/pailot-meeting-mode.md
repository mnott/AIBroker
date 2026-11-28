# PAILot Meeting Mode

Meeting mode streams a live meeting's audio from the PAILot app to the hub in
small chunks, transcribes each chunk with Whisper, and feeds the recognized
turns to the session agent as they happen. The hub keeps an append-only
transcript and mirrors every turn back to the app as plain text.

See [PAILot Gateway](pailot.md) for the transport (MQTT on port 8765).

## Message types (app → hub)

All arrive on the session's inbound channel (`pailot/{sessionId}/in`, or the
WebSocket gateway if it were ever re-enabled) with `type` set to one of:

| Type | Fields | Meaning |
|---|---|---|
| `meeting_start` | `meetingId`, `sessionId`, `startedAt` | Open a meeting; registers it as active. |
| `meeting_chunk` | `meetingId`, `seq`, `startedAt`, `durationMs`, `audioBase64`, `sessionId` | One audio chunk: base64 16 kHz mono 16-bit WAV. `seq` is per-meeting and monotonic. |
| `meeting_gap` | `meetingId`, `startedAt`, `endedAt`, `reason`, `sessionId` | A stretch with no speech (silence, mic muted, page turn). |
| `meeting_stop` | `meetingId`, `sessionId`, `lastSeq` | Meeting over; closes it and purges its dedup state. |

Malformed messages (missing `sessionId`, `meetingId`, `seq`, or audio) are
dropped with a logged reason. Unknown `meeting_*` types are dropped too.

## Idempotency

The hub keys processed chunks on `(meetingId, seq)` in a `Set`. A retried
chunk — same id, same seq — is ignored: no second transcription, no second
route, no second transcript line. The key set for a meeting is cleared on
`meeting_stop`, so a reused `meetingId` starts clean.

## Transcription and drops

Each chunk goes through the same Whisper path as voice messages
(`transcribeFile`). A chunk whose transcript is empty, flagged no-speech, or
matches a known hallucination pattern is **dropped**: nothing is routed,
nothing is replied, nothing is appended to the transcript.

## Routing — per turn, not batched

Every recognized chunk produces exactly one agent message:

```
[PAILot:meeting] <recognized text>
```

routed through the AIBP bridge to the meeting's `sessionId` (legacy
`onMessage` fallback with source `pailot` when no bridge is registered).

**Decision:** routing happens per turn rather than batched until stop. Voice
messages batch because they are one utterance each; a meeting is a continuous
stream, and batching would delay every turn — including mid-meeting questions
the agent should answer *during* the meeting — until the end. Per-turn keeps
latency at one chunk and lets the agent react live.

On `meeting_stop` the agent receives:

```
[PAILot:meeting] ended, transcript: <path>
```

## Replies to the app — text only, never TTS

Every recognized turn is mirrored to the app as ordinary text:

```
[Meeting HH:MM:SS] <recognized text>
```

flagged `meeting: true` and `meetingId: "<id>"` in the outbound payload
(`broadcastText` → `pailot/out`). On stop: `[Meeting ended] transcript: <path>`.

**No audio is ever generated for meeting replies.** Meeting output goes
through `broadcastText` only; `broadcastVoice` / `mqttPublishVoice` are never
reached on this path. The flags let the app render meeting turns distinctly
(e.g. collapsed speaker lines) and know which meeting they belong to.

## Transcript format

`<app dir>/meetings/<meetingId>.md` (default `~/.aibroker/meetings/…`),
append-only, created on first write:

```
[09:00:05] hello world
[09:01:12-09:01:42] -- gap (silence) --
[09:01:43] back to the agenda
```

Timestamps are local `HH:MM:SS` taken from each message's `startedAt`. Out-of-
order chunks are appended in arrival order with their own timestamps — the
transcript is a log, not a reconstruction. Gap markers record the span and the
app's reason (`silence`, `unspecified` when absent).

## Where it lives

- Handler: `src/adapters/pailot/meeting.ts` (`MeetingHandler`, pure deps so it
  is testable without Whisper or MQTT).
- Dispatch: `handleMeetingMessage` in `src/adapters/pailot/gateway.ts`, called
  from the daemon's MQTT inbound handler (`src/daemon/index.ts`) and the WS
  gateway message path.
- Tests: `test/meeting-handler.test.ts`.
