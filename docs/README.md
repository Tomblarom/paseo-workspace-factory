# Documentation

| Page | Contents |
| --- | --- |
| [Getting started](getting-started.md) | Install Factory and register your first workspace |
| [Configuration](configuration.md) | Host settings, scope addresses, routing and recovery |
| [Steer instructions](steer-instructions.md) | Agent roles, worker assignments and the CHECKPOINT format |
| [Provider limit workflow](workflow-provider-limit.md) | Hand over to an available steer |
| [Saving context and quota](saving-context.md) | Review usage, refresh context and recover work |
| [Using a TODO list with steers](todo-workflow.md) | Keep an optional project backlog between handoffs |
| [Architecture](architecture.md) | Scope authority, stored work state and plugin boundaries |
| [Testing](testing.md) | End-to-end baseline and isolated upgrade case |
| [Provider live checks](provider-live-check.md) | Approval-gated smoke checks for a configured model |

## Find a workflow

| To do this | Where to start |
| --- | --- |
| Hand over when a provider reaches its limit | Prepare a standby and review a switch. [Provider limit walkthrough](workflow-provider-limit.md) |
| Resume after a restart or break | Run `/factory resume --brief` to see the saved next step and worker state. [Context and recovery](saving-context.md) |
| Select workers based on available quota | Run `/factory quota` to see usage windows. [Quota pools](configuration.md#quota-pools) |
| See which projects need attention | Run `/factory scopes` for an overview. [Scopes, domains and hubs](architecture.md#scopes-domains-and-hubs) |

Paseo runs agents and owns their sessions, worktrees, and timelines. Factory stores coordination state and supervises workers on the daemon running the plugin.

## Related projects

- [ZeroSub](https://github.com/kapybara-org/zerosub) adds account switching and account-level quota data. Factory can use those readings to route work and follow continuation agents across account switches.
- [Paseo SLP](https://github.com/duongvm57/paseo-slp-plugin) inspired Factory’s worker briefs, review based on risk, and tying results to the revision that was checked.

## Development

From the repository root, install the plugin’s development dependencies and run the checks.

```sh
clear
npm ci --prefix plugin &&
  npm run typecheck --prefix plugin &&
  npm test
```

See the [plugin design and measurement notes](architecture.md#plugin-surfaces) and the [handover and worker supervision details](architecture.md#handover-and-recovery).
