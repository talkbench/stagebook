/** Common discovery for the validation passes that walk untrusted source trees. */
export function* groupExclusionSites(
  treatment: Record<string, unknown>,
  base: (string | number)[],
) {
  const criteria = treatment.groupExclusionCriteria;
  if (!criteria || typeof criteria !== "object" || Array.isArray(criteria))
    return;
  for (const timing of ["gameEnd", "batchClose"] as const) {
    if (Object.hasOwn(criteria, timing)) {
      yield {
        timing,
        conditions: (criteria as Record<string, unknown>)[timing],
        path: [...base, "groupExclusionCriteria", timing],
      };
    }
  }
}
