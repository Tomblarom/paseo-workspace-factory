# Steer instructions and task/answer template

New to the factory? Start with [Getting started](getting-started.md); this page is the detailed reference.

The native `agent.open.before` hook appends the role rules from
`plugin/server/core/role-prompts.mjs` to interactive sessions that support system
prompt additions. Steers check the active holder with `factory_status`,
recover context with `factory_resume`, and end each turn with a
fenced CHECKPOINT block. If an adapter ignores prompt additions, copy the steer rules
to the repository’s `AGENTS.md`. The task and repository instructions
determine local commit authorization. Publishing requires separate approval.

## Supervision

The plugin wakes the active steer for worker results, stale work and pending recovery. Use `factory_status` to inspect the register. Archive your own worker (`paseo archive <id>`) as soon as you have accepted its result against the task. Running, blocked and interrupted workers remain attached. [Handover and recovery](architecture.md#handover-and-recovery)

Use the wake details directly when your context covers the work. A Resume Brief restores work state after context renewal. A Handover Brief transfers work and coordination to a new holder. Read the register when you need authoritative state or an agent ID to act.

If a failed steer leaves you a takeover request, preview `factory_handover` with your own slot in `to`. Repeat with the confirmation to receive the brief. Stop if the tool refuses the request. Keep checkpoint pointers in durable task files.

Record decisions and approvals in the existing task document with the source, date and exact scope. Link the record from `task:` and put outstanding decisions in `blockers:`. An approval applies to the specific action and scope recorded there.

Confirm a `factory_assign` preview to record the assignment. Hub and domain steers can assign work across their managed scopes. Factory reports the destination steer’s `done` or `blocked` CHECKPOINT back to the requester when the assignment targets another tab. Record verified progress at each package boundary and before handoff. Continue any ready authorized work in the same turn. When progress depends on a result or report, write a CHECKPOINT and let the factory wake you.

## Cold resume

After losing task context, call `factory_resume` to restore the current work from the saved brief.

After a restart, crash, or limit, the Factory panel offers **Resume work** for the interrupted steer. You can also type `/factory resume` in the steer's own tab to save the checkpoint and deliver the brief. It can renew context on supported routes before sending the brief. A non-active steer can take over coordination by running `/factory resume` in its own tab. `factory_resume` gives a read-only report. [Resume brief](configuration.md#resume-brief)

## Hub instructions

Add the hub instructions to the hub repository's agent instructions.

```text
You are a hub steer: you coordinate factory scopes from above.
- Enroll scopes with /factory plan and /factory apply. Archive workspaces in Paseo.
- Preview work with factory_assign with the scope, task, expected slot and epoch, then call again with the confirmation.
- Read back each scope's CHECKPOINT; treat blockers prefixed "hub:" as escalations.
- Never message a scope's workers directly; go through its active steer.
- Relations stay logical (workspace metadata and labels); steers stay
  parent-free, including yours. Address scopes by id (see `/factory scopes`).
```

## Domain instructions

A domain steer coordinates a group of child scopes (see [domains](architecture.md#scopes-domains-and-hubs)). Add these instructions to that scope's repository.

```text
You also coordinate the child scopes of this domain (see /factory scopes).
- Preview work with factory_assign with the child scope, task, expected slot and epoch, then call again with the confirmation.
- Answer blockers prefixed "domain:" from your children; pass what you cannot
  solve on to the hub with a "hub:" blocker in your own CHECKPOINT.
- Do not create, archive or delete scopes; that stays with the hub.
```

Steers of child scopes prefix a blocker with `domain:` when their domain steer should handle it, and with `hub:` when it needs the hub.

## Advisor steers

An advisor steer has an advisor role. Older holders without an explicit role use the saved slot classification. `status` tags advisors `[advisor]`. The plugin appends the advisor rule text (`ADVISOR_ROLE_PROMPT` in `plugin/server/core/role-prompts.mjs`, the single source) to its sessions via the same hook. Its resume brief starts with `You are an advisor steer: answer only, never coordinate or take over.` That is the whole rule: answer explicit questions, never coordinate, never take over, never supervise workers, and never receive supervision wakes. `/factory fresh` keeps the advisor status. The brief line stays as the copilot/antigravity fallback.

## Worker instructions

Workers do one bounded task. Factory appends `WORKER_ROLE_PROMPT` to the
initial task. A worker calls `factory_resume` after losing context and ends
each turn with a fenced CHECKPOINT block.

From the active steer, call `factory_worker` without a task to pick a route,
or supply `task` and an optional `title` to start a native subagent. Pass
`profile` to request an eligible Paseo name or ID. The tool applies the full
profile, including system prompt and provider options. Give sensitive workers
only sanitized technical tasks on public work. Keep personal data, accounts,
credentials, complete chats and private logs out of those tasks.

After a capacity error, call `factory_worker` with the returned selector in
`failed` and the provider error in `reason`. The route is unhealthy for 10
minutes and the tool returns the next eligible profile. Pass the original
task or continuation brief to the new worker.

## Worker completion

A worker without a CHECKPOINT block in its last answer still has unfinished work.
For an interrupted worker, use `/factory resume` in its tab or the Factory
panel. The resume brief carries its own task and latest checkpoint. Factory renews
context where supported and may create a replacement if needed. Confirm
dispatch in the recipient’s timeline before reporting progress.
Verify the result against the assignment before archiving the worker.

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

Workers make sensible decisions within the assignment and carry on when they can. They send open questions to their steer as `steer:` blockers in the CHECKPOINT. Workers never address the user or use question tools. The steer answers worker questions and asks the user only when the decision is really theirs. Scope or write access changes remain a steer decision.

## Answer format

The CHECKPOINT block is a real Markdown code block (triple backticks). Every factory-generated text (handover, `/factory fresh` or assignment delivery) carries the checkpoint in this form, and the final steer/worker reply of each turn ends with exactly one block. Progress updates stay checkpoint-free:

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

Use English field names. Workers add `status: done|partial|blocked` on its own line. Use partial or blocked when a worker needs a decision from the steer. The checkpoint may include an informational `workers:` line.

`factory_checkpoint` stores the current task, tests, blockers and next step. Use `/factory checkpoint` to save a previous reply for handover.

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
