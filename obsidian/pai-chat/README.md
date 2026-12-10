# PAI Chat

Obsidian plugin: chat with PAI sessions through the AIBroker app channel.

- Session picker in the chat header (list from the hub, refreshed on open and every 30 s). Each thread is bound to a session.
- Live (presenting) / Private chip. Presenting lists only the sessions allowed in settings (default: the vault's own session).
- Chats are saved as `Chat/YYYY/MM/<date> <title>.md`; private-mode chats under `Chat/Private/`.
- On start, `_chat/**` moves into `Chat/**` (links kept) and chat state is imported once from the `rolodex-views` plugin.
- Connection: `aibroker.json` in the plugin folder (`url`, `app`, `token`, `session`).

Install: `scripts/install-pai-chat.sh <vault-path>`, then enable the plugin.
