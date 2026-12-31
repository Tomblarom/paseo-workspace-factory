# Hand over when a provider reaches its limit

## Check the work and prepare a target

1. Choose **Factory: open panel** in the Command Center or **Open Factory** from the steer pill. Check the active steer’s card for the saved checkpoint and Paseo’s **Usage** for available quota.
2. Choose a standby with room to take over. If you need another steer, use
   **Handover to new steer…** and choose a Paseo profile. To adopt a tab by ID, preview
   `/factory plan --adopt B=<agent-id>` and confirm the plan.

## Save the checkpoint and switch

1. If the checkpoint needs updating, preview
   `/factory checkpoint --from-agent <steer-id>` and confirm. When the old
   turn ended before writing a checkpoint, use
   `/factory checkpoint --task "Current work" --next "Next step"` with the
   known tests and blockers.
2. Select **Hand over** from the coordinator row and choose the destination.
   You can also use its composer pill or preview `/factory switch --to B`.
   Confirm the destination and delivery.
3. Check that the selected steer is now the coordinator and open its chat to
   verify that it received the briefing. If Factory reports a failed delivery,
   review the operation or resume the active steer using the saved checkpoint.

## Return after cooldown

In the standby's tab, use `/factory resume --brief` to inspect the saved task.
To return control, hand over to that steer again from the current coordinator.
An eligible standby can also request control with **Activate Steer** or by
resuming in its own tab. [Resume behavior](configuration.md#resume-brief)
