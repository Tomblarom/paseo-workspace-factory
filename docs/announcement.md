# Show and tell · Keeping a coding task going after an agent hits its limit

When a coding agent hits a usage limit while workers are still running, the next agent needs the current task, test state, and somewhere to pick up their reports.

Workspace Factory is a community plugin for Paseo.

1. **An agent hits its limit.** The coordinating agent has saved the task, tests, blockers, and next step in a checkpoint.
2. **The next one gets the checkpoint.** Factory sends the next available coordinator the checkpoint, Git state, and worker status.
3. **Workers keep running.** Their sessions stay open, and Factory sends their reports to the active coordinator.

![Scripted handover demo](https://raw.githubusercontent.com/Tomblarom/paseo-workspace-factory/v0.1.0/docs/media/demo.gif)

Requires Paseo 0.23.0+ with plugins enabled.

```sh
clear
paseo plugin install git:Tomblarom/paseo-workspace-factory --path plugin
```

What one piece of information would you need in the handover brief before letting the next agent continue?
