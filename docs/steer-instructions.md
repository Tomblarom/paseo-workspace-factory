# Steer instructions and task/answer template

New to the factory? Start with [Getting started](getting-started.md); this page is the detailed reference.

Steers learn their role from the plugin: it appends the static role rules below to every interactive factory steer session, so managed repositories no longer need a steer block in their `AGENTS.md`. Only steers the hook cannot reach still need the rules in their project instructions: copilot steers (the ACP adapter ignores appended system prompts) and antigravity steers (unverified) — copy the steer text from `plugin/server/core/role-prompts.mjs` into the repository's `AGENTS.md`.

## Instruction block

The role texts live in `plugin/server/core/role-prompts.mjs`. The native `agent.open.before` hook appends the steer or advisor rules to interactive sessions that support system prompt additions. The plugin renders the installed CLI command where needed. Each steer or advisor prompt ends with an identifier that changes with the text. Steers check the active holder before coordinating, restore lost task context with `paseo-factory resume` and end each turn with a fenced CHECKPOINT block. The task and repository instructions determine local commit authorization. Publishing requires separate authorization.

## Supervision

The plugin wakes the active steer for worker results, stale work and pending recovery. Use `paseo-factory workers` to inspect the register. Archive your own worker (`paseo archive <id>`) as soon as you have accepted its result against the task. Running, blocked and interrupted workers remain attached. [Handover and recovery](architecture.md#handover-and-recovery)

Use the wake details directly when your context covers the work. A Resume Brief restores work state after context renewal. A Handover Brief transfers work and coordination to a new holder. Read the register when you need authoritative state or an agent ID to act.

If a failed steer leaves you a takeover request, run `paseo-factory switch <scope> --to <your slot> --apply`. The command uses `PASEO_AGENT_ID` to recognize a request from the target and prints the brief. Stop if the command refuses the request. Keep checkpoint pointers in durable task files.

Record decisions and approvals in the existing task document with the source, date and exact scope. Link the record from `task:` and put outstanding decisions in `blockers:`. An approval applies to the specific action and scope recorded there.

Assigning to another scope (`assign <scope> --apply`) records you as requester, and the factory reports that steer's `done`/`blocked` CHECKPOINT back to you automatically. Keep `PASEO_AGENT_ID` set and allow it to identify the requester. Record verified progress at each package boundary and before handoff. Continue any ready authorized work in the same turn. When progress depends on a result or report, write a CHECKPOINT and let the factory wake you.

## Cold resume

After losing task context, run `paseo-factory resume` to restore the current work from the saved brief.

After a restart, crash, or limit, the composer pill shows the reason and offers **Continue writing** or **Refresh chat** when available. Type `/factory resume` in the steer's own tab to save the checkpoint and deliver the brief. It can renew context on supported routes before sending the brief. A non-active steer can take over coordination by running `/factory resume` in its own tab. CLI `resume` gives a read-only report. [Resume brief](configuration.md#resume-brief)

## Hub instructions

Add the hub instructions to the hub repository's agent instructions.

```text
You are a hub steer: you coordinate factory scopes from above.
- Enroll scopes with /factory plan and /factory apply. Archive workspaces in Paseo.
- Send work with paseo-factory assign <scope> --task ... --next ... (preview first, then --apply).
- Read back each scope's CHECKPOINT; treat blockers prefixed "hub:" as escalations.
- Never message a scope's workers directly; go through its active steer.
- Relations stay logical (workspace metadata and labels); steers stay
  parent-free, including yours. Address scopes by id (see `/factory scopes`).
```

## Domain instructions

A domain steer coordinates a group of child scopes (see [domains](architecture.md#scopes-domains-and-hubs)). Add these instructions to that scope's repository.

```text
You also coordinate the child scopes of this domain (see /factory scopes).
- Send work to a child with paseo-factory assign <child-scope> --task ... --next ...
  (preview first, then --apply).
- Answer blockers prefixed "domain:" from your children; pass what you cannot
  solve on to the hub with a "hub:" blocker in your own CHECKPOINT.
- Do not create, archive or delete scopes; that stays with the hub.
```

Steers of child scopes prefix a blocker with `domain:` when their domain steer should handle it, and with `hub:` when it needs the hub.

## Advisor steers

An advisor steer has an advisor role. Older holders without an explicit role use the saved slot classification. `status` tags advisors `[advisor]`. The plugin appends the advisor rule text (`ADVISOR_ROLE_PROMPT` in `plugin/server/core/role-prompts.mjs`, the single source) to its sessions via the same hook. Its resume brief starts with `You are an advisor steer: answer only, never coordinate or take over.` That is the whole rule: answer explicit questions, never coordinate, never take over with `switch`, never supervise workers, and never receive supervision wakes. `switch --to` an advisor slot is refused. `/factory fresh` keeps the advisor status. The brief line stays as the copilot/antigravity fallback.

## Worker instructions

Workers do one bounded task; they never coordinate. The exact worker rule text lives in a single source, `plugin/server/core/role-prompts.mjs` (`WORKER_ROLE_PROMPT`); `worker start` appends it to every worker prompt on all providers, so there is nothing to paste. (Steers: add the task template below the assignment.) In short, a worker does its assigned task, runs `paseo-factory resume` after a cleared context, and ends its answer with a fenced CHECKPOINT block. Include an ADVISOR-REQUEST when a second opinion would help.

Start workers only with the model from `paseo-factory worker pick` (scope optional: bare `worker pick` derives the scope like `resume` — the calling agent's scope, else the workspace of the current directory — and it already applies priority, availability and privacy rules); never hard-code a model. The command prints the chosen `workers.priority` entry plus the matching `paseo run` flags, and the resume brief repeats it as `Worker model: …`, so no extra turn is needed. Change the list with `/factory worker set <n> <model>`: inserting moves the others down and removes duplicates. Running workers keep their model. Advisor-tagged profiles are never picked. Give workers of a sensitive profile only sanitized technical tasks (no personal data, accounts, credentials, full chats, or private logs).

From the active steer, `paseo-factory worker start --title "…" --task "…"` previews the worker selected by the same rules. Add `--profile <name>` to request a specific eligible profile and `--apply` to start it as the steer's native subagent. If ZeroSub provides an account, the factory includes that account in the creation metadata. Alternatively use the labelled `paseo run` from `worker pick`; provider-internal subagents are not tracked factory workers.

If a worker fails with a capacity/quota/limit error, record it with `paseo-factory worker pick [scope] --failed <profile> --reason "<error text>"`; the command marks that profile unhealthy for 10 minutes and returns the next profile. Restart the worker with that profile and pass the brief.

## Worker completion

A worker without a CHECKPOINT block in its last answer still has unfinished work. Resume an interrupted worker or continue a partial CHECKPOINT with `paseo-factory resume <scope> --agent <worker-id> --apply`. The resume brief carries the worker's own task and latest checkpoint. It rewinds a cold or large context where possible and may create a replacement if rewind is unavailable. For an expanded assignment, include the new scope in the follow-up. A queued send acknowledges enqueueing. Use the recipient's timeline or active turn to confirm dispatch before reporting progress. Verify the result against the assignment before archiving the worker.

Worker `done` means the result was reported. Check it against the assignment, then verify the integrated package before recording acceptance. Mark worker checks as `reported` and your own checks as `verified by steer` in `tests:`. Assign one writer to each overlapping area, including yourself.

Seek independent review for explicit `review:` requests, work involving security, privacy, data or migrations, hard-to-reverse changes, state machines, or repeated fixes. Otherwise use normal checks. A fresh worker can review a candidate change and an advisor can assess a decision or design.

## Task template

```text
Task: <outcome in one sentence>
Acceptance: <observable result and required evidence>
Scope: <files/areas>; read-only | changes allowed in <paths>
Limits: no installs | no git writes | no pull request | no workers  (keep what applies)
Facts / open questions: <known evidence and tentative assumptions>
Answer: at most <n> lines, then the fenced CHECKPOINT block.
```

Workers can challenge a premise with evidence and explain its impact in `blockers:`. Scope or write access changes remain a steer decision.

## Answer format

The CHECKPOINT block is a real Markdown code block (triple backticks). Every factory-generated text (handoff, `switch`/`/factory fresh`/`assign` delivery) carries the checkpoint in this form, and the final steer/worker reply of each turn ends with exactly one block. Progress updates stay checkpoint-free:

````text
<short result>

```text
CHECKPOINT
task: <current task state in one sentence>
tests: <commands or checks that apply, or "none">
blockers: <open problems, or "none">
next: <the next step for whoever continues>
```
````

Use English field names. Workers add `status: done|partial|blocked` on its own line. When the next action requires the user, use partial or blocked and prefix each blocker with `user:`. The checkpoint may include an informational `workers:` line.

`paseo-factory checkpoint <owner>/<repo> --from-agent <steer-id>` stores this block as the checkpoint, so the next `switch` hands it over unchanged.

## Advisor policy

Workers never ask for an advisor themselves. When a worker is stuck and a second opinion would help, it ends its answer with an `ADVISOR-REQUEST` block (question, sanitized context, why it is needed) and stops:

```text
ADVISOR-REQUEST
question: <one sharp question>
context: <sanitized technical facts only: file paths, error text, what was tried and ruled out>
why: <why the worker cannot decide this alone>
```

The steer decides: answer it itself, reject the request with a reason, or brief an advisor. Steers may also consult an advisor on their own initiative, without a worker request.

Advisors always go through the native Paseo advisor mechanism (skill `paseo-advisor`): single agent, `[Advisor] <topic>` title, self-contained briefing, read-only plan mode. Let the skill match its own profiles. Limits, no exceptions:

- Analysis only: no edits, no files, no code, no workers, no writes.
- Close the advisor after its answer; synthesize verdict plus own recommendation. No persistent advisor unless the user asks for one.
- Privacy: only sanitized technical context crosses provider boundaries — no personal data, accounts, credentials, or secrets. File paths, not pastes.
