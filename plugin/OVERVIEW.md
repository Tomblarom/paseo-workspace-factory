# Workspace Factory

Keep a coding task moving when an agent reaches its usage limit. Factory passes the saved work and incoming worker reports to the next coordinator in your Paseo workspace.

Use `/factory` or the Factory panel to manage your workspaces. Paseo gives
Factory steers and workers the native tools for their roles.

## How it works

1. **An agent hits its limit.** The coordinating agent has saved the task, tests, blockers, and next step in a checkpoint.
2. **The next one gets the checkpoint.** Factory sends the next available coordinator the checkpoint, Git state, and worker status.
3. **Workers keep running.** Their sessions stay open, and Factory sends their reports to the active coordinator.

## Better together with ZeroSub

[ZeroSub](https://github.com/kapybara-org/zerosub) manages several accounts per provider, such as two ChatGPT or Claude subscriptions. The two plugins cover different parts of the same limit:

- **ZeroSub changes the account.** When an account runs out, it can move the work to another one of the same provider.
- **Factory changes the steer.** When a steer can't continue, another one takes over the task and the workers, also on a different provider.

Factory waits while ZeroSub moves an agent, and uses its account and quota data to choose where work continues. We recommend installing both. Factory also works without ZeroSub, using the accounts and usage data Paseo provides.

Install ZeroSub under **Settings → Plugins** with the source `npm:@kapybara/zerosub`.

## In a workspace

- Choose **Factory: open panel** in the Command Center, or add **Factory** to the desktop Explorer sidebar. The panel shows the active steer, current work, worker chats, and anything that needs attention.
- Use **Create Steer** to prepare a standby. To switch manually, select **Hand over**, review the destination and delivery, and confirm.
- Run a `/factory` command to see its result in a dialog. Use Paseo’s **Usage** for account usage.

## What you need

- Paseo 0.23.0 or later with plugins enabled.
- A Linux daemon host with Node.js 22 or later, Git, and `flock`.
- At least one configured agent profile. Create profiles in **Paseo Settings → Agent profiles** and set priorities for steers, workers, and advisors in **Settings → Plugins → Workspace Factory**. These settings apply to future routing and creation. Running agents use their native Paseo settings.
- A signed-in GitHub CLI for GitHub discovery and enrollment. Local workspaces can be enrolled directly.

## Limits and data access

- Automatic handover depends on a detectable usage limit and an eligible replacement.
- Recovery starts from the saved checkpoint. Reset and resume behavior depends on your provider and workspace settings. Review previews for operations that can clear or rewind chat history.
- Factory reads workspace and agent state, checkpoints, Git state, and available quota data. Plans and coordination state are stored on the daemon host, where worker supervision runs.
- Paseo sends worker prompts and continuation briefs to the selected agent’s provider. They can include task details, tests, blockers, Git state, and worker summaries.

[Getting started](https://github.com/Tomblarom/paseo-workspace-factory/blob/main/docs/getting-started.md#quickstart-in-paseo)
