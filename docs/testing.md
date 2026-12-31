# Workspace Factory end-to-end checks

Tested on 2026-12-30 with Paseo 0.23.0. The original live phase used
Factory source `c6a7847` with GPT-6.2 Sol on two Codex subscriptions in a
disposable checkout.
The review reran the scripted cases, browser checks, and both upgrade and
rollback cases with the fixes, without live model calls. All tests, the plugin
type check, and `npm pack --dry-run` passed.

The live cases a, b and c were repeated on the final source. The first two
repeats failed at the handover: turn hooks of the just-started worker held the
workspace lock, and the switch did not retry (also true for `b41c3c7`). The
switch now retries for up to two seconds; a unit test covers it and the live
repeat passed.

| Case | Result |
| --- | --- |
| a) New project | **Pass.** In Chromium, create the `warehouse` project workspace with a scripted Demo B chat. Open **Factory: open panel** in the Command Center, then choose **Register workspace → Register**. A read-only status RPC verified the same workspace and Steer A at epoch 1. The demo supplies the host settings in advance. |
| b) Worker report | **Pass.** A real worker on the second subscription wrote `qa-result.txt` and recorded a checkpoint. The receiving steer got one report and the outgoing steer got zero. The counts held across another supervision scan. |
| c) Handover | **Pass.** A real handover from the first to the second subscription advanced epoch 1 → 2 with the same worker still running. B acknowledged the handoff and received the worker's result. The driver verified model, thinking, and mode on both steers and the worker. Claude was outside this run. |
| c/mixed-checkpoint | **Pass.** A final checkpoint with an inline passing test and a colon-prefixed failure bullet released a queued handoff. The new steer received both outcomes. |
| d) Simulated limit | **Pass.** A scripted five-hour usage limit triggered an automatic A → B handover. An injected elapsed reset admitted a confirmed return to A. In a separate scope with one steer, its worker report stayed queued under the limit and arrived once after the reset at the same epoch. |
| d/provider-limits, d/agy-adapter | **Pass.** Limit errors shaped like those of Claude, Codex, Antigravity and Copilot each transferred control once and returned after an injected reset. A quota warning in a successful Antigravity turn did the same, and its queued worker report reached only the successor. The errors are scripted; no live limit was captured. |
| e) Restart | **Pass.** A held worker was marked interrupted after native restart, with the same active holder and epoch. An in-flight switch request expired when the source turn ended without a checkpoint. A confirmed retry advanced the epoch once and produced a German handoff. |
| f) Worker failures | **Pass.** A user abort marked the worker interrupted without arming a retry. A plain completion without a checkpoint became partial and sent one reminder. A held foreground turn stayed running and sent one overdue warning across two watchdog scans. |
| f/retry | **Pass.** The worker title differed from its task. The first network retry carried the original assignment and completed after restart. A repeated provider fault received one retry across restarts. A hard quota limit waited for an injected elapsed reset before retrying once. |
| f/retry-handoff | **Pass.** A worker failed before an A → B handoff during the retry delay. Its queued retry ran once and B received the result. |
| g) Two projects in parallel | **Pass.** Two scopes each ran one worker at the same time. Each worker appeared only in its own register and each steer got only its own report. A separate demo verified project display-name resolution, shared-name refusal, a foreign assignment by the active source steer, refusal of the inactive source steer, and refusal of an inactive destination slot. |
| h) Pause | **Pass.** Pause kept a completed worker's pending report across a supervision tick. Unpause delivered it once. |
| i) Upgrade and rollback | **Pass with a known baseline limitation.** Upgrading from `3dd12f9` and `b41c3c7` preserved workspace and holder IDs, epoch, checkpoint, pause setting, a running worker, and a pending report. The candidate reparsed the checkpoint on manual resume and preserved both lists. Rollback retained the checkpoint lists and settings and delivered the pending report once. The baseline-only control and the post-rollback resume both reproduced the older parser's list loss. Re-saving the latest reply on the candidate protected that checkpoint through rollback and resume. |
| j) Uninstall | **Pass.** Plugin registration, Factory RPC, and settings were removed. The native workspace, its metadata, and the scripted chat survived. |
| k) UI variants | Check the dashboard and settings at 1400 px and 390 px in light and dark. Factory labels stay in English. |

## Review regression checks

- The panel and RPC both previewed a Read Only same-provider standby from a Full Access profile, and panel confirmation created it in Read Only mode. [Standby RPC test](../plugin/test/handlers.test.mjs)
- A completed foreground turn with an owned background command suppressed the incomplete-checkpoint reminder. Beyond the stale threshold, the watchdog kept the worker running with no warning. The completed result still reached the steer. [Worker reports test](../plugin/test/worker-reports.test.mjs)
- The installed steer prompt directs checkpoint and brief references to durable repository files. The documentation uses the registered **Factory: open panel** action for the Command Center. [Role prompt test](../plugin/test/role-prompts.test.mjs) · [Setup documentation test](../plugin/test/factory-workspace-state.test.mjs)

## Rerun

Run from the review checkout on Linux with Paseo 0.23.0, Node.js, Git, `jq`,
and `ss`. The live phase also uses Chromium, Playwright Core, Bubblewrap, and two
signed-in Codex homes supplied through `DEMO_CODEX_HOME_5` and
`DEMO_CODEX_HOME_7`. Bubblewrap exposes each login file read-only at the
configured `CODEX_HOME`, with disposable config and session storage. Networked
Codex turns are confined to the live phase. The driver stops sending live
prompts if it observes a subscription limit.

```bash
clear
npm test
npm run typecheck --prefix plugin
(cd plugin && npm pack --dry-run)
dev/demo/acceptance scripted
dev/demo/acceptance real
```

The runner defaults to `/tmp/factory-test` and port `46879`, refuses an existing
root, and stops its daemon and removes the scratch root on exit. Set
`DEMO_ROOT` and `DEMO_PORT` to run a separate isolated instance. `DEMO_PLUGIN`
can point at a different candidate. Pass case IDs after `scripted` to select
cases. The phase runs all selected cases and exits nonzero if any case fails.

### Update after simplification

The runner extracts the baseline plugin from Git, creates fixtures through
normal Factory operations, and reloads the candidate at the same install path.
It checks manual resume with the candidate, then rolls back after the candidate
writes a checkpoint, settings, and a worker report. The second command selects
the deployed baseline explicitly.

Both older revisions reparse the last assistant reply when the checkpoint was
captured at the recorded turn end. Their parser discards colon-prefixed list
bullets. The baseline-only control seeds valid checkpoint lists via Paseo
before any candidate code runs and verifies the loss. The rollback test still
requires both lists to survive the reload itself. The older parser can only
reconstruct one value per field.

If the active steer’s last reply contains the checkpoint you want to keep,
run `/factory checkpoint <scope> --from-steer <slot>` before rollback.
The candidate saves that reply with a newer checkpoint timestamp. The older
resume handler leaves the saved lists intact while that reply remains the
last turn. Keep a copy of the lists if new turns can intervene.

```bash
clear
dev/demo/acceptance upgrade "$PWD/plugin"
DEMO_PLUGIN_REF="$(git rev-parse b41c3c7)" dev/demo/acceptance upgrade "$PWD/plugin"
```


To exercise the native profile migration from the last Factory profile schema,
use the `eff5510` baseline. The upgrade fixture can enroll 30 scopes and verifies
their holder IDs and epochs through upgrade and rollback. It also checks a
running steer, a running worker, a pending report and the restored settings.
The scripted `p` case exercises native route creation and profile changes.

```bash
clear
dev/demo/acceptance scripted p
DEMO_SCOPE_COUNT=30 DEMO_PLUGIN_REF="$(git rev-parse eff5510)" dev/demo/acceptance upgrade "$PWD/plugin"
```


### Native agent tools

The scripted `t` case uses Paseo’s MCP transport to call the steer and worker
tools. It verifies a provider with Paseo tools disabled exposes zero Factory
tools and shows the warning in the Factory status RPC. Set `DEMO_TOOLS_UI=1`
to check the warning in Chromium at 390 px.

The scripted `x` case adopts a hub steer from a separate project. It checks
scopes, text and structured status, workers, worker and scope briefs, route
listing, worker start and recovery, checkpoints from agents, steer creation,
and handover. It verifies an assignment preview against slot and epoch,
confirmation and delivery, replay refusal, and the report back to the hub.
Explicit and profile-based launches preserve the full slash-qualified model ID.

The serialized Factory MCP catalog measures 3,296 bytes for the seven
scope-steer tools, 4,198 bytes for the nine hub/domain tools, and 229 bytes
for the single worker tool. Advisors receive no Factory tools. These counts
measure the schemas and descriptions sent by MCP. Provider tokenization,
tool selection, role prompts, and tool replies have separate costs.

The upgrades from `7127ebf` and `83c0a6c` each covered three scopes. The busy steer and worker
listed the updated tools on their existing ACP MCP connections, then both
provider processes reopened on their next prompt. The reload retained the
workspace, holder, epoch, checkpoint, and pending worker report. Rollback
restored the CLI-bearing package and preserved the settings, checkpoint,
and report delivery.

On the unchanged `native-profiles` build at `752aa55`, OpenCode 2.6.7
completed two turns using a loopback Chat Completions fixture. The profile-based worker
and the `worker start --model` worker both ran `demo-local/some-model`.
Worker pick, both steer creation routes and handover also preserved the ID.

The `tools-real` case ran on Paseo 0.23.0 with subscription-backed
GPT-6.2 Sol and Claude Sonnet. Both steers called status and resume, started a
scripted worker, received its report after returning idle, and completed a
previewed and confirmed handover. Claude also listed scopes and workers and
confirmed delivery of an assignment to an enrolled scope in another project.
The isolated Claude run used the native `bypassPermissions` mode after a run
in the default mode stalled on its first Factory tool. The test uses read-only
login mounts, disposable provider homes, and synthetic prompts.

An offline Claude Agent SDK probe reproduced the permission gate with one
synthetic `mcp__paseo__factory_status` call. In `default` mode the SDK
requested permission and called the tool only after approval. In
`bypassPermissions` it called the tool without a request. Paseo 0.23.0
publishes the request and waits for a decision. A productive Claude tab in
default mode can therefore wait at its first Factory call unless a matching
allow rule already applies. Verify the prompt in the tab's intended mode
during cutover.

The separate Codex loopback fixture exercised the app-server with
`gpt-5.3-codex`. In an upgrade from `9e24b3c`, both in-flight Codex turns
finished and called a Factory tool after reopening their saved threads. That
fixture's first `gpt-6.2-sol` request omitted the definitions. The
subscription-backed Sol run above verified the intended model route.
Muse delivery has been checked at the adapter and remains unverified live.

```bash
clear
dev/demo/acceptance scripted t p x
DEMO_PLUGIN_REF="$(git rev-parse 83c0a6c)" DEMO_SCOPE_COUNT=3 dev/demo/acceptance upgrade "$PWD/plugin"
DEMO_CODEX_HOME_7=/path/to/codex-demo-home \
  DEMO_CLAUDE_CREDENTIALS=/path/to/claude-demo/.credentials.json \
  dev/demo/acceptance tools-real
```
