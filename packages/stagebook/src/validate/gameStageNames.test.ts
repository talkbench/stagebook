import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { safeParseResolvedTreatmentFile } from "../schemas/resolved.js";
import { expandAndValidate } from "./expandAndValidate.js";
import { validateTreatmentSource } from "./validateTreatment.js";
import { validateTreatmentWithDiff } from "./validateTreatmentDiff.js";

const step = { name: "first", elements: [{ type: "submitButton" }] };
const stage = { ...step, duration: 300 };
const treatment = {
  name: "study",
  playerCount: 1,
  compatibleIntroSequences: [],
  gameStages: [stage, stage],
};

function rounds(second: string) {
  return stringify({
    templates: [
      {
        name: "round",
        contentType: "stage",
        content: { ...stage, name: "round_${id}" },
      },
    ],
    treatments: [
      {
        ...treatment,
        gameStages: [
          {
            template: "round",
            broadcast: { d0: [{ id: "one" }, { id: second }] },
          },
        ],
      },
    ],
  });
}

describe("game stage names", () => {
  it("points to the repeated name and identifies both stages", async () => {
    const file = { treatments: [treatment] };
    const source = stringify(file, { aliasDuplicateObjects: false });
    const { diagnostics } = validateTreatmentSource(source);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe("error");
    expect(diagnostics[0].message).toMatch(
      /"first".*gameStages\[0\].*gameStages\[1\]/,
    );
    expect(diagnostics[0].range?.startLine).toBe(
      source.slice(0, source.lastIndexOf("name: first")).split("\n").length - 1,
    );
    expect(safeParseResolvedTreatmentFile(file).issues).toMatchObject([
      { path: ["treatments", 0, "gameStages", 1, "name"] },
    ]);
    const editor = await validateTreatmentWithDiff({
      source,
      loadImport: async () => "",
    });
    expect(editor.diagnostics).toHaveLength(1);
  });

  it("reports collisions introduced by broadcast in preview, editor and publication", async () => {
    const source = rounds("one");
    expect(validateTreatmentSource(source).diagnostics).toEqual([]);
    const preview = expandAndValidate(source);
    expect(preview.expandError).toBeNull();
    const editor = await validateTreatmentWithDiff({
      source,
      loadImport: async () => "",
    });
    for (const diagnostics of [preview.diagnostics, editor.diagnostics]) {
      expect(diagnostics).toMatchObject([
        { severity: "error", message: expect.stringContaining('"round_one"') },
      ]);
    }
    expect(
      safeParseResolvedTreatmentFile(parse(preview.fullYaml)).issues,
    ).toMatchObject([{ path: ["treatments", 0, "gameStages", 1, "name"] }]);
  });

  it("reports only the expanded positions when a broadcast shifts a literal pair", async () => {
    const file = parse(rounds("two"));
    file.treatments[0].gameStages.push(stage, stage);
    const { diagnostics } = await validateTreatmentWithDiff({
      source: stringify(file, { aliasDuplicateObjects: false }),
      loadImport: async () => "",
    });
    expect(diagnostics).toMatchObject([
      {
        severity: "error",
        message: expect.stringMatching(
          /"first".*gameStages\[2\].*gameStages\[3\]/,
        ),
      },
    ]);
  });

  it("accepts distinct expanded names", () => {
    const preview = expandAndValidate(rounds("two"));
    expect(preview.expandError).toBeNull();
    expect(preview.diagnostics).toEqual([]);
    expect(
      safeParseResolvedTreatmentFile(parse(preview.fullYaml)).issues,
    ).toEqual([]);
  });

  it("allows reuse across treatments, intro and exit steps, and discussions", () => {
    const discussion = {
      name: "first",
      chatType: "text",
      showTitle: false,
      showNickname: false,
    };
    const file = {
      introSequences: [{ name: "intro", introSteps: [step] }],
      treatments: ["a", "b"].map((name) => ({
        ...treatment,
        name,
        compatibleIntroSequences: ["intro"],
        gameStages: [
          { ...stage, discussion },
          { ...stage, name: "second" },
        ],
        exitSequence: [step],
      })),
    };
    expect(
      validateTreatmentSource(stringify(file, { aliasDuplicateObjects: false }))
        .diagnostics,
    ).toEqual([]);
    expect(safeParseResolvedTreatmentFile(file).issues).toEqual([]);
  });
});
