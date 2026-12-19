import { parse, stringify } from "yaml";
import { expandAndValidate } from "../validate/expandAndValidate.js";
import { expect, test } from "vitest";
import { Missing } from "../expressions/missing.js";
import { evaluateConditions } from "../utils/evaluateConditions.js";
import { readReference } from "../utils/readReference.js";
import { checkHostRecord } from "./hostRecords.js";
import { referenceSchema } from "./reference.js";
import { safeParseResolvedTreatmentFile } from "./resolved.js";
import { treatmentFileSchema } from "./treatment.js";

const threshold = (reference: string, value = 1) => ({
  reference,
  comparator: "isAtLeast",
  value,
});
const stage = (name: string, conditions?: unknown, element?: unknown) => ({
  name,
  duration: 120,
  conditions,
  elements: [{ type: "submitButton", conditions: element }],
});
function study(first = stage("briefing"), groupExclusionCriteria?: unknown) {
  return {
    treatments: [
      {
        name: "study",
        playerCount: 2,
        compatibleIntroSequences: [],
        gameStages: [first, stage("negotiation")],
        groupExclusionCriteria,
      },
    ],
  };
}
const current = "0.stage.briefing.activeSeconds";
const live = "1.presence.disconnectedSeconds";
const final = "0.stage.briefing.disconnectedAtEndSeconds";

test("structured and dotted reads preserve absent fields and assigned seats", () => {
  const get = (key: string, scope: string) =>
    key === "stage_briefing" && scope === "1"
      ? [{ activeSeconds: 0, disconnectedSeconds: 90 }]
      : [];
  expect(
    readReference(
      {
        source: "stage",
        name: "briefing",
        position: "everyone",
        path: ["activeSeconds"],
      },
      get,
      { playerCount: 2 },
    ),
  ).toEqual([Missing, 0]);
  expect(readReference("1.stage.briefing.hiddenSeconds", get)).toBe(Missing);
  expect(readReference("self.stage.skipped.activeSeconds", get)).toBe(Missing);
  expect(
    readReference(
      { source: "presence", position: "self", path: ["active"] },
      () => [{ active: false }],
    ),
  ).toBe(false);
});
test("a host clock drives live conditions across a boundary and freezes earlier stages", () => {
  let now = 59;
  const get = (key: string) => [
    {
      presence: { disconnectedSeconds: now < 70 ? now : 0 },
      stage_briefing: { disconnectedSeconds: 50, disconnectedAtEndSeconds: 50 },
      stage_negotiation: { disconnectedSeconds: Math.min(now, 70) - 50 },
    }[key],
  ];
  const show = () =>
    evaluateConditions(threshold(live, 60), {
      readReference: (ref) => readReference(ref, get),
    });
  expect(show()).toBe(false);
  now = 60;
  expect(show()).toBe(true);
  expect(
    readReference("1.stage.negotiation.disconnectedAtEndSeconds", get),
  ).toBe(Missing);
  now = 70;
  expect(show()).toBe(false);
  expect(readReference("1.stage.briefing.disconnectedSeconds", get)).toBe(50);
  expect(readReference("1.stage.negotiation.disconnectedSeconds", get)).toBe(
    20,
  );
});
test.each([
  "shared.presence.active",
  "shared.stage.briefing.activeSeconds",
  "self.stage.briefing",
])("rejects %s", (ref) =>
  expect(referenceSchema.safeParse(ref).success).toBe(false),
);
test("strict optional measurement contracts", () => {
  expect(
    checkHostRecord("presence", { active: false, disconnectedSeconds: 1.2 })
      .success,
  ).toBe(true);
  expect(
    checkHostRecord("stage", { inactiveSeconds: 3, activeFraction: 0.5 })
      .success,
  ).toBe(true);
  for (const record of [
    { hiddenCount: 1.5 },
    { activeFraction: 1.01 },
    { inactiveSeconds: -1 },
    { sawStage: true },
  ])
    expect(checkHostRecord("stage", record).success).toBe(false);
});
test("running and frozen measurements are available at different sites", () => {
  const file = study(
    stage("briefing", undefined, {
      all: [threshold(live), threshold(current)],
    }),
    {
      gameEnd: threshold(final),
      batchClose: {
        any: threshold("everyone.stage.briefing.activeFraction", 0.5),
      },
    },
  );
  expect(treatmentFileSchema.parse(file)).toBeDefined();
  expect(safeParseResolvedTreatmentFile(file).issues).toEqual([]);
});
test.each([
  "0.stage.unknown.activeSeconds",
  "0.stage.negotiation.activeSeconds",
  "0.stage.briefing.typo",
  "0.presence.connected",
])("invalid name, timing, field or comparator %s", (ref) => {
  expect(
    safeParseResolvedTreatmentFile(
      study(stage("briefing", undefined, threshold(ref))),
    ).issues.length,
  ).toBeGreaterThan(0);
});
test("entry gates start with zero elapsed time, final values missing and prior values unknown", () => {
  const issues = (gate: unknown) =>
    treatmentFileSchema.safeParse(study(stage("briefing", gate))).error
      ?.issues ?? [];
  expect(issues(threshold(current))[0]?.message).toMatch(/always skip/);
  expect(issues(threshold(current, 0))).toEqual([]);
  expect(issues({ reference: final, comparator: "doesNotExist" })).toEqual([]);
  expect(issues(threshold(final))[0]?.message).toMatch(/always skip/);
  expect(
    issues({
      any: [
        threshold(current),
        { reference: "0.attributes.sampleId", comparator: "exists" },
      ],
    }),
  ).toEqual([]);
});
test("live reads cannot determine a frozen verdict or advance the stage", () => {
  for (const file of [
    study(stage("briefing", threshold(live))),
    study(undefined, { gameEnd: threshold(live) }),
    study(undefined, { batchClose: threshold(live) }),
  ])
    expect(
      treatmentFileSchema.safeParse(file).error?.issues[0]?.message,
    ).toMatch(/presence/i);
});

test("expanded stage names are local to each treatment, including a solo stage", () => {
  const file = (name: string) => ({
    templates: [
      { name: "solo", contentType: "stage", content: stage("round_${id}") },
    ],
    treatments: ["one", "two"].map((id) => ({
      name: id,
      playerCount: 1,
      compatibleIntroSequences: [],
      gameStages: [
        { template: "solo", fields: { id } },
        stage(
          "report",
          undefined,
          threshold("self.stage.round_" + name + ".activeSeconds"),
        ),
      ],
    })),
  });
  const preview = expandAndValidate(stringify(file("one")));
  expect(preview.expandError).toBeNull();
  const expanded: unknown = parse(preview.fullYaml);
  const issues = safeParseResolvedTreatmentFile(expanded).issues;
  expect(issues[0]?.message).toContain("round_one");
  expect(issues).toMatchObject([
    {
      path: [
        "treatments",
        1,
        "gameStages",
        1,
        "elements",
        0,
        "conditions",
        "reference",
      ],
    },
  ]);
  expect(
    preview.diagnostics.filter((d) => d.severity === "error"),
  ).toHaveLength(1);
});

test("eligibility uses a complete roster and distinguishes a missed stage from a skipped one", () => {
  const condition = {
    any: {
      reference: "everyone.stage.briefing.activeFraction",
      comparator: "isBelow",
      value: 0.5,
    },
  };
  const exclude = (second: unknown[]) =>
    evaluateConditions(condition, {
      readReference: (ref) =>
        readReference(
          ref,
          (_, scope) => (scope === "0" ? [{ activeFraction: 1 }] : second),
          { playerCount: 2 },
        ),
    });
  expect(exclude([])).toBe(false);
  expect(exclude([{ activeFraction: 0 }])).toBe(true);
  expect(exclude([{ activeFraction: 0.5 }])).toBe(false);
});

test("a discussion name alone cannot produce a game stage record", () => {
  const file = study(
    stage(
      "briefing",
      undefined,
      threshold("self.stage.debate.connectedSeconds"),
    ),
  );
  const first = file.treatments[0].gameStages[0];
  Object.assign(first, {
    discussion: {
      name: "debate",
      chatType: "video",
      showNickname: true,
      showTitle: true,
    },
  });
  expect(treatmentFileSchema.safeParse(file).error?.issues[0]?.message).toMatch(
    /named game stage/,
  );
});

test("stage entry accepts a prior measurement and leaves counts unconstrained", () => {
  const file = study(
    stage("briefing", threshold("0.stage.briefing.disconnectedCount")),
  );
  file.treatments[0].gameStages[1] = stage("negotiation", threshold(current));
  expect(treatmentFileSchema.parse(file)).toBeDefined();
});

test("a stage reference inside an entry gate survives expansion checks at publication", () => {
  const issues = safeParseResolvedTreatmentFile(
    study(stage("briefing", threshold(current))),
  ).issues;
  expect(issues[0]?.message).toContain("always skip");
});

test("structured live references in nested game gates are rejected at publication", () => {
  const gate = {
    any: [
      {
        reference: { position: 1, source: "presence", path: ["connected"] },
        comparator: "equals",
        value: true,
      },
    ],
  };
  expect(
    safeParseResolvedTreatmentFile(study(stage("briefing", gate))).issues[0]
      ?.message,
  ).toMatch(/Live presence/);
});
