# Saving context and quota

Save a fenced `CHECKPOINT` at each work boundary. The steer can hand over or
recover from the saved task and next step. Keep large logs and diffs in files
and pass a short summary with the path. Set worker priorities under
**Settings → Plugins → Factory → Routing** for bounded assignments.
[Checkpoint format](steer-instructions.md#answer-format)

## Seeing usage

Open Paseo’s **Usage** for account usage. `/factory status` includes
context figures for individual agents when Paseo supplies them.
[Quota pools](configuration.md#quota-pools)

## Idle chats

**Chats → Long idle chats** keeps chats as they are by default. It can also
compact a chat before its prompt cache expires, or start it fresh once its
work is saved. The choice applies to every provider. Factory skips a step that
a provider does not support.

## Refreshing a chat

**Reset** clears what the model remembers and continues from the saved work.
**Chats → Keep chat history** is on by default:

| Provider | Reset with history kept | Reset with the switch off |
| --- | --- | --- |
| Claude | Same tab. Factory sends Claude's own `/clear`, and your messages stay visible. | Same tab, messages stay visible |
| Codex | New tab. The old chat moves to the archive. | Same tab, rewound. The messages are removed. |
| Antigravity, Copilot | New tab. The old chat moves to the archive. | New tab. The old chat moves to the archive. |

The confirmation names the effect before anything happens. A replacement of the
active steer advances the epoch.
[Chat settings](configuration.md#steer-menu)

## Picking up a project

Open **Factory** in the workspace. The page shows the saved task and next step.
**Open chat** continues with the active steer. **Resume work** appears when a
limit, crash or restart interrupted it. If every steer was archived,
**Continue with new steer** creates one and gives it the saved work.
