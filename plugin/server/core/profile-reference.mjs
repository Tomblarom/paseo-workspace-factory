/** Resolve CLI selectors independently of stored priority references. */
export function profileKey(config, selector) {
  if (!config.nativeProfileIds) return selector;
  if (Object.hasOwn(config.nativeProfileIds, selector)) return config.nativeProfileIds[selector];
  const matches = Object.values(config.nativeProfileIds)
    .filter((key) => config.profileNames[key] === selector);
  if (matches.length > 1) throw new Error(`Several Paseo profiles are named "${selector}"; use the profile ID`);
  if (matches.length === 1) return matches[0];
  const legacy = selector.startsWith('legacy:') && selector.slice('legacy:'.length);
  if (legacy && config.legacyProfileKeys.has(legacy)) return legacy;
  throw new Error(`Unknown Paseo profile "${selector}" (use a native name or ID)`);
}

export function profileLabel(config, key) {
  return config.profileNames?.[key] ?? key;
}
