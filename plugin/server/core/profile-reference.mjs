/** Resolve selectors independently of stored references. Failure reporting can use the current worker order. */
export function profileKey(config, selector, workerOrder = []) {
  const ids = config.nativeProfileIds;
  if (!ids) return selector;
  if (selector.startsWith('legacy:')) {
    const name = selector.slice('legacy:'.length);
    if (config.legacyProfileKeys.has(name)) return name;
    throw new Error(`Unknown legacy Factory profile "${name}"`);
  }
  if (selector.startsWith('id:')) {
    const id = selector.slice('id:'.length);
    if (Object.hasOwn(ids, id)) return ids[id];
  } else {
    const matches = Object.entries(ids)
      .filter(([id, key]) => id === selector || config.profileNames[key] === selector)
      .map(([, key]) => key);
    if (workerOrder.includes(selector) && config.legacyProfileKeys.has(selector)) {
      if (!matches.some((key) => workerOrder.includes(key))) return selector;
      throw new Error(`Ambiguous worker profile "${selector}"; use the profile ID with id: or legacy:${selector}`);
    }
    if (matches.length > 1) throw new Error(`Ambiguous Paseo profile "${selector}"; use the profile ID with id:`);
    if (matches.length === 1) return matches[0];
  }
  if (config.nativeProfileReadFailed) throw new Error('Paseo profiles are unavailable');
  throw new Error(`Unknown Paseo profile "${selector}" (use a native name or ID)`);
}

export function profileLabel(config, key) {
  return config.profileNames?.[key] ?? key;
}
