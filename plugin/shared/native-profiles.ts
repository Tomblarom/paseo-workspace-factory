export interface NativeProfile {
  id: string;
  name: string;
  icon?: string;
  color?: string;
  provider: string;
  model?: string;
  modeId?: string;
  accountId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
  options?: Record<string, unknown>;
  featureValues?: Record<string, unknown>;
}

export function nativeProfileProblem(profile?: NativeProfile): string | null {
  if (!profile) return "Deleted or missing from Paseo";
  if (!profile.name?.trim() || !profile.provider?.trim() || !profile.model?.trim()) {
    return "Incomplete Paseo profile. Set its name, provider and model.";
  }
  return null;
}
