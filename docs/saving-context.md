# Saving context and quota

Save a fenced `CHECKPOINT` at each work boundary. The steer can hand over or
recover from the saved task and next step. Keep large logs and diffs in files
and pass a short summary with the path. Set worker priorities under
**Settings → Plugins → Factory → Routing** for bounded assignments.
[Checkpoint format](steer-instructions.md#answer-format)

## Seeing usage

Open **Usage** in the Factory workspace panel for reported context and account
usage. Open **Activity** for recent workspace work. `/factory status` includes
context figures for individual agents when Paseo supplies them.
[Quota pools](configuration.md#quota-pools)

## Idle chats

Under **Idle agents**, `compact-warm` can compact an eligible idle chat while
its prompt cache is expected to be warm. A cold or large chat can receive a
refresh recommendation. **Rewind “fresh” Codex chats in place** allows a
same-tab rewind for eligible Codex chats.

## Refreshing a chat

Use **Reset Steer** from the steer pill or preview `/factory fresh`. A rewind
keeps the existing agent and uses a user message as the cut point. With
**Keep chat history** enabled, or when rewind is unavailable, the preview can
offer a replacement and request confirmation to archive the outgoing tab.
The replacement of an active steer advances the epoch. For a worker, use its
composer pill to continue writing or open its saved chat, when available.
[Steer menu and resume settings](configuration.md#steer-menu)
