import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { factoryHandover, factorySteerAdd, factorySteerAddPreview } from "../shared/factory.js";

export type SteerCreationPreview = RpcOutput<typeof factorySteerAddPreview>;
export type SteerProfileChoice = NonNullable<SteerCreationPreview["profiles"]>[number];
export type SteerCreationAttempt = { running: boolean; created?: RpcOutput<typeof factorySteerAdd> };

export function selectedSteerProfile(profiles: SteerProfileChoice[], selected?: string) {
  return profiles.find((profile) => profile.id === selected && profile.fingerprint) ??
    profiles.find((profile) => profile.fingerprint);
}

export async function createSelectedSteer(
  plan: SteerCreationPreview,
  profile: SteerProfileChoice,
  callerId: string | undefined,
  attempt: SteerCreationAttempt,
  create: (input: RpcInput<typeof factorySteerAdd>) => Promise<RpcOutput<typeof factorySteerAdd>>,
  handover: (input: RpcInput<typeof factoryHandover>) => Promise<RpcOutput<typeof factoryHandover>>,
) {
  if (attempt.running || !profile.fingerprint) return;
  attempt.running = true;
  try {
    attempt.created ??= await create({ workspaceId: plan.workspaceId, slot: plan.slot, callerId,
      profile: `id:${profile.id}`, fingerprint: profile.fingerprint, revision: plan.revision, creationId: plan.creationId });
    const target = attempt.created;
    if (!target.applied || !target.agentId) throw new Error("Steer creation could not be confirmed.");
    if (!callerId) return { slot: target.slot, detail: `Steer ${target.slot} is ready.` };
    try {
      const result = await handover({ workspaceId: plan.workspaceId, callerId, targetId: target.agentId,
        confirmation: { rule: "keep", reset: false } });
      if (!result.detail) throw new Error("The new steer is no longer empty.");
      return result;
    } catch (thrown) {
      throw new Error(`Steer ${target.slot} is ready as standby. ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    }
  } finally {
    attempt.running = false;
  }
}
