# Workspace Factory

![Hit the limit. Keep the work. The next agent picks up the checkpoint while workers keep running.](plugin/assets/hero.png)

When a coding agent hits its usage limit, another can pick up the saved task and receive reports from workers already running in Paseo.

![Demo of an agent reaching its limit, the next agent getting the checkpoint, and workers continuing.](docs/media/demo.gif)

<sub>Recorded in Paseo with scripted agents and a simulated provider limit. Waiting times are cut. [Watch the MP4](docs/media/demo.mp4)</sub>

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

## What you need

- [Paseo](https://paseo.sh/) 0.23.0 or later with plugins enabled.
- A Linux daemon host with Node.js 22 or later, Git, and `flock`.
- An existing project workspace and at least one configured agent profile. Create profiles in **Paseo Settings → Agent profiles**, then set their priorities in Factory. A second eligible steer profile lets another steer take over when the first reaches a limit.
- Recommended: [ZeroSub](https://github.com/kapybara-org/zerosub), if you use more than one account of a provider.
- A signed-in GitHub CLI (`gh`) if you use GitHub discovery and enrollment.

## Installation

Enable plugins in **Settings → Plugins**, then run this on the host running Paseo.

```sh
clear
paseo plugin install git:Tomblarom/paseo-workspace-factory --path plugin
```

To use several accounts per provider, install ZeroSub as well:

```sh
clear
paseo plugin install npm:@kapybara/zerosub
```

[Install from a checkout or update an existing installation](docs/getting-started.md#quickstart-in-paseo).

## First setup

1. Open a workspace and choose **Factory: open panel** from the Command Center. On desktop you can also add **Factory** from the Explorer sidebar’s **+** menu to keep it beside chat.
2. Select **Register workspace**. Set the GitHub owner and checkout root under **Host** and choose a Paseo profile under **Steer priority** if prompted. Review and confirm the registration.
3. Select **Create Steer** in the Factory panel to prepare a standby. Open the active steer’s chat, give it a task, and ask it to save a `CHECKPOINT` at the end of each turn.

Standby and worker starts use the chosen Paseo profile, including its mode and thinking settings. See [configuration](docs/configuration.md#agent-profiles) for migration and rollback.

[Registration, manual handovers, and commands](docs/getting-started.md#register-and-use-a-workspace).

## Limits

- Automatic handover depends on Paseo reporting a limit and Factory having an eligible replacement. If needed, use **Hand over** to review and confirm the switch.
- The Factory panel shows the current work, workers and steers. Composer command results open in a dialog.
- A handover carries the latest saved checkpoint and a summary of the work. It may miss progress made after the last checkpoint. The original conversation remains in its Paseo session.
- Supervision covers the daemon running the plugin. Continuation briefs and worker prompts are sent to the receiving agent’s provider and can contain task details and Git state.

[Documentation](docs/README.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
