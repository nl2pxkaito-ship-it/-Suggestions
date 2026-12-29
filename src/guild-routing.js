export function resolveConfiguredPrimaryGuildId(currentGuildId, primaryGuildId, staffGuildId) {
  if (!primaryGuildId) {
    return null;
  }
  if (!staffGuildId || currentGuildId === primaryGuildId || currentGuildId === staffGuildId) {
    return primaryGuildId;
  }
  return null;
}
