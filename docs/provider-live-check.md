# Provider live checks

Use the approval-gated test kit on a disposable Paseo instance with Factory
and a configured provider. It starts scratch agents and sends real prompts.
Use only an account whose quota is approved for the test.

```sh
clear
WSF_PROVIDER_LIVE=approved node plugin/test/manual/provider-live-check.mjs --step=checkpoint --model=gpt-6.2-sol
```

Choose `checkpoint`, `interruption`, `handoff`, `compact`, `clear`, `wake`,
`advisor`, `limits` or `all`. Pass `--provider=<provider-id>` when the provider
ID differs from the script's model-based default. Interruption and limit cases
can require the operator to trigger the condition in that isolated instance.
The kit archives its agents on exit. If killed, use the `wsf.scratch=true` and
`wsf.scope=provider-live-*` labels to identify its scratch agents for cleanup.

Record the model, versions and observed outcome for each case you run.
A valid checkpoint is fenced, a handover should deliver the task and next step,
and an interrupted turn should retain a resumable brief. For `clear` verify a
new session ID. For `compact` verify compaction evidence and a retained session.
[End-to-end tests](testing.md)
