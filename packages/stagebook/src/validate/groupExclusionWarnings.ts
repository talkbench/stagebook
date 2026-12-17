import { isRegexVisit, walkExpression } from "../expressions/walkExpression.js";
import { groupExclusionSites } from "../schemas/groupExclusionCriteria.js";
import { resolvedExpressionConditionsSchema } from "../schemas/expression.js";
import { evaluateConditions } from "../utils/evaluateConditions.js";
import { readReference } from "../utils/readReference.js";

/** A missing answer may intentionally exclude a group. Keep this diagnostic
 * out of schema validation and simulate only concrete, bounded rosters. */
export function groupExclusionWarnings(file: unknown) {
  const warnings: { message: string; path: (string | number)[] }[] = [];
  if (
    !file ||
    typeof file !== "object" ||
    !("treatments" in file) ||
    !Array.isArray(file.treatments)
  )
    return warnings;
  file.treatments.forEach((treatment: unknown, index: number) => {
    if (
      !treatment ||
      typeof treatment !== "object" ||
      !("playerCount" in treatment)
    )
      return;
    const { playerCount } = treatment;
    if (
      typeof playerCount !== "number" ||
      !Number.isSafeInteger(playerCount) ||
      playerCount < 1 ||
      playerCount > 10000
    )
      return;
    for (const { timing, conditions, path } of groupExclusionSites(treatment, [
      "treatments",
      index,
    ])) {
      if (!resolvedExpressionConditionsSchema.safeParse(conditions).success)
        continue;
      const visits = [
        ...walkExpression(conditions, { allowImplicitArray: true }),
      ];
      if (!visits.length || visits.some(isRegexVisit)) continue;
      if (
        evaluateConditions(conditions, {
          readReference: (ref) => readReference(ref, () => [], { playerCount }),
        })
      ) {
        warnings.push({
          path,
          message: `The ${timing} rule excludes the group when all inputs are missing. Check that missing answers should count toward exclusion.`,
        });
      }
    }
  });
  return warnings;
}
