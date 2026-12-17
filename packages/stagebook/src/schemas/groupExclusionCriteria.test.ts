import { expect, test, vi } from "vitest";
import * as evaluator from "../utils/evaluateConditions.js";
import { groupExclusionWarnings } from "../validate/groupExclusionWarnings.js";
import { resolvedExpressionConditionsSchema } from "./expression.js";
import { checkExpressionTypes } from "./expressionTypes.js";
import { promptFileSchema } from "./promptFile.js";
import { collectUnknownHostReferenceFields } from "../validate/hostReferenceFields.js";
import { fillTemplates } from "../templates/fillTemplates.js";
import { validateTreatmentSource } from "../validate/validateTreatment.js";
import { treatmentFileSchema } from "./treatment.js";
import { resolvedTreatmentFileSchema } from "./resolved.js";

const game = { reference: "0.prompt.round.value", comparator: "exists" };
const exit = {
  any: {
    reference: "everyone.prompt.check.value",
    comparator: "doesNotEqual",
    value: "passed",
  },
};
const elements = (name: string) => [
  { type: "prompt", name, file: name + ".prompt.md" },
  { type: "submitButton" },
];
function study(criteria?: unknown) {
  return {
    treatments: [
      {
        name: "study",
        playerCount: 2,
        compatibleIntroSequences: [],
        gameStages: [
          { name: "play", duration: 60, elements: elements("round") },
        ],
        exitSequence: [{ name: "survey", elements: elements("check") }],
        ...(criteria === undefined ? {} : { groupExclusionCriteria: criteria }),
      },
    ],
  };
}

test.each([
  undefined,
  { gameEnd: game },
  { batchClose: exit },
  { gameEnd: [game], batchClose: { any: [game, exit] } },
])("retains optional rules %j", (criteria) => {
  const file = study(criteria);
  expect(
    resolvedTreatmentFileSchema.parse(treatmentFileSchema.parse(file)),
  ).toMatchObject(file);
});
test.each([
  {},
  { gameEnd: game, batchEnd: exit },
  {
    batchClose: { reference: "self.prompt.check.value", comparator: "exists" },
  },
  { gameEnd: [] },
  { gameEnd: { none: [exit] } },
])("rejects invalid criteria %j", (criteria) => {
  for (const schema of [treatmentFileSchema, resolvedTreatmentFileSchema])
    expect(schema.safeParse(study(criteria)).success).toBe(false);
});
test("checks timing after expanding a conditions template", () => {
  const templates = [
    { name: "late", contentType: "conditions", content: [exit] },
  ];
  const obj = study({ gameEnd: { template: "late" } });
  expect(treatmentFileSchema.safeParse(obj).success).toBe(true);
  const result: unknown = fillTemplates({ obj, templates }).result;
  const parsed = treatmentFileSchema.safeParse(result);
  const issue = parsed.error?.issues[0];
  expect(issue?.path).toEqual([
    "treatments",
    0,
    "groupExclusionCriteria",
    "gameEnd",
    0,
    "any",
    "reference",
  ]);
  expect(issue?.message).toContain("batchClose");
  const valid = fillTemplates({
    obj: study({ batchClose: { template: "late" } }),
    templates,
  });
  expect(resolvedTreatmentFileSchema.parse(valid.result)).toMatchObject(
    study({ batchClose: [exit] }),
  );
});
test("warns without rejecting a rule that matches when all answers are missing", () => {
  const { diagnostics } = validateTreatmentSource(
    JSON.stringify(study({ gameEnd: game, batchClose: exit })),
  );
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const warnings = diagnostics.filter((d) =>
    d.message.includes("all inputs are missing"),
  );
  expect(warnings).toHaveLength(1);
  expect(warnings[0].severity).toBe("warning");
  expect(warnings[0].message).toContain("batchClose");
});
test("checks loaded prompt types and host field names in both phases", () => {
  const file = study({
    gameEnd: {
      reference: "0.mediaPlayer.clip.firstplay",
      comparator: "exists",
    },
    batchClose: exit,
  });
  const prompt = promptFileSchema.parse(
    "---\ntype: numericResponse\n---\nAnswer.",
  );
  const errors = checkExpressionTypes(
    file,
    new Map([["check.prompt.md", prompt]]),
  ).filter((i) => i.severity === "error");
  expect(errors[0].path.slice(0, 4)).toEqual([
    "treatments",
    0,
    "groupExclusionCriteria",
    "batchClose",
  ]);
  expect(collectUnknownHostReferenceFields(file)[0].path).toEqual([
    "treatments",
    0,
    "groupExclusionCriteria",
    "gameEnd",
    "reference",
  ]);
});

test.each(
  [
    { matches: { string: "yes", patterns: ["^yes$"] } },
    [
      {
        any: [
          {
            matches: {
              string: { firstExisting: [{ reference: game.reference }, "yes"] },
              patterns: ["yes"],
            },
          },
        ],
      },
    ],
    { reference: game.reference, comparator: "matches", value: "yes" },
    { reference: game.reference, comparator: "doesNotMatch", value: "yes" },
  ].map((gameEnd) => ({ gameEnd })),
)(
  "skips regex simulation for %j without suppressing the other rule",
  ({ gameEnd }) => {
    expect(resolvedExpressionConditionsSchema.safeParse(gameEnd).success).toBe(
      true,
    );
    const evaluate = vi.spyOn(evaluator, "evaluateConditions");
    try {
      const warnings = groupExclusionWarnings(
        study({ gameEnd, batchClose: exit }),
      );
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(warnings.map((w) => w.path.at(-1))).toEqual(["batchClose"]);
    } finally {
      evaluate.mockRestore();
    }
  },
);
