/**
 * Picks the profile a command must operate on: the tree node's own profile when the
 * command comes from a node, otherwise the active profile.
 */
export function resolveCommandProfileId(
  node: { profileId?: string } | undefined,
  activeProfileId: string | undefined,
): string | undefined {
  return node?.profileId ?? activeProfileId;
}
