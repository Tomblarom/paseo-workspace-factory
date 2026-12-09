# Workspace Factory – Grundlegende Überarbeitung (Architektur- & Umsetzungsplan)

Stand: 2026-12-09 · Basis: `main @ 98bb18f`
Freigabe: Nutzerfreigabe („mach“, 2026-12-09) für alle 6 Phasen inkl. strengem Worker-Vertrag (`wsf.role=worker`), automatischer Zombie-Bereinigung und Phase-1-Rückbau.

## 1. Kernursachen aus Live-Forensik & `FINDINGS.md`

1. **Shadow-State schlägt Live-Paseo:**
   - Hängendes `openTurnId` nach `Workspace lock`-Konflikt in `turn.after` sperrte `Steer E` (`6d3e2c7f`) dauerhaft als `running`/`warm` und graute `Handover to Steer E` trotz `status: idle` und `5-hour 0%` aus.
   - `runCreateAfter` kaperte blind alle `parentAgentId`-Kinder (auch fremde Workspaces mit `labels: {}`, wie `7c47287f` und `c001257b` / QML/LBM) und stempelte unveränderliches `agent.metadata["wsf.worker"]`. Folge: `incomplete checkpoint`- und doppelte `result reported`-Wakes an `6a86158a`, sowie Divergenz zwischen `status` (`workers: []`) und `workers` (`1 open / 3 total`).
   - Hub-Eskalation in `supervise.ts` prüfte weder `status === "error"` noch 401/Auth-Fehler, hatte kein Hub-Failover und warf mit `?? select(hub)` nach 10 min die `asked`-Sperre weg → 15-min-Endlos-Spam an defekten Hub `Steer C` (`edd384c1`, 401 `Invalid API key`).
2. **Architektur-Fragmentierung (~24.084 Server-LOC):**
   - 6 Steer-Holder-Resolver, 5 Quota-Evaluatoren, 4 Rewind-/Delivery-Pipelines, 3 Enrollment-Engines, 3 Discovery-Builder, 2 `turn.after`-Hooks, 2 Host-Polling-Loops (60s), ~3.800–4.500 LOC toter/duplizierter Code.

## 2. Phasenplan

- **Phase 0 – Akut-Fix (P0):** Live-Paseo schlägt `openTurnId` (`liveOpenTurnOf` + Self-Healing + 10s Lock-Retry + Menü-Fix für aktiven Steer & Disabled-Gründe); expliziter Worker-Vertrag (`wsf.role=worker` + Scope-Match, kein Auto-Capture, automatische Zombie-Bereinigung, `turnId`-Deduplizierung); Auth-Klassifizierung (`401`/`403`), Error/Interrupted-Ausschluss, Hub-Standby-Failover und harter Eskalations-Circuit-Breaker.
- **Phase 1 – Deletion-First (~3.500–4.300 LOC abbauen):** Löschen von `steer-settings.ts` & `factory.steer.settings*`-RPCs, Offline-Benchmark in `efficiency-metrics.mjs`, verwaistem `factory.steer.delivery`, Legacy-Enrollment-Generationen in `planner.mjs`/`apply.mjs`, doppelter `cold-sweep`-Subscription & toter `ColdActions`-UI, Legacy-`Diagnostics`-17-View-Block in `factory-panel.tsx`.
- **Phase 2 – Single Source of Truth (Authority, Scope, Discovery):** Ein kanonischer `resolveScopeHolders`, einheitliches Workspace-Addressing (`workspaceId` auch unverwaltet), Ambiguity-Warnung + `--to-agent`, leerer aktiver Slot, Worktree vs. lokaler Ordner, `steer add` ohne Slot-Lücken-Verbot, `plan`-Thinking/Account, `daemonStartedAt`-Persistenz (Reload ≠ Restart), No-op-Reset für leere Standbys.
- **Phase 3 – Zero-Spam-Supervision & Worker-Lifecycle:** Konsolidierter Turn-Hook (`turn-hook` + `supervise`), `turn.before` für Worker, Wake-Deduplizierung (running-Guard, `turnId`/Digest, Pure-Ack-Suppression, `paseo send`-Debounce), toleranter/normalisierter Checkpoint-Parser (4 Backticks, Bold, Multi-Line), persistenter Abschlussbericht, Activity-Labels (Failover vs. Takeover, Clear-Ref).
- **Phase 4 – Briefs, Handoffs & Kontext-Routing:** Ein kanonischer Brief-Composer (kein Doppel-Checkpoint), `turnUserText` bei Fehler/Abbruch sichern, Epochen-Integrität (kein Failover-Laundering, scopeweit jüngste Epoche), Wortgrenzen-Kürzung + CLI-Pointer, `goal:`-Anker, CWD-/Shared-Tree-Warnung, `adopt --detach` + Checkpoint-Mitnahme, 1M-Window-Fraction in `decideSteerDelivery`.
- **Phase 5 – Quota, Proxy, Provider-Runtime & Domain/Hub-CLI:** Eine Quota-/Admission-Engine + ZeroSub-TTL-Cache, `minutes`/`label` durchgängig, `claude-api`/`auth2api` Präfix- & 400/401-Handling + Auto-Profile-Failure, `worker pick`/`start`/Delivery-Privacy-Parität, Antigravity-Env (`GH_CONFIG_DIR`, `GIT_TERMINAL_PROMPT=0`, Paseo-Home), `wsf-role-11` (Verbot providerinterner Subagents), CLI `scopes` + parent-freies `steer add` + Domain/Hub-`switch` + K7-Retargeting + `knowledgeFile`.

## 3. Verifikation je Phase

`npm test` + `npm run typecheck --prefix plugin` grün → `paseo plugin reload workspace-factory` + `paseo plugin logs workspace-factory` prüfen → `npm run build-snapshot` → Push auf `origin/main` + Remote-Verify.
