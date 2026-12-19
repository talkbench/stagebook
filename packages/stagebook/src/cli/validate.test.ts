import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Readable, Writable } from "node:stream";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./validate.js";

interface CapturedRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(
  argv: string[],
  options: { stdin?: string; cwd?: string } = {},
): Promise<CapturedRun> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = new Writable({
    write(chunk: Buffer, _enc, cb) {
      stdoutChunks.push(chunk.toString());
      cb();
    },
  });
  const stderr = new Writable({
    write(chunk: Buffer, _enc, cb) {
      stderrChunks.push(chunk.toString());
      cb();
    },
  });
  const stdin = Readable.from(options.stdin ?? "");
  const code = await run({ argv, stdin, stdout, stderr, cwd: options.cwd });
  return {
    code,
    stdout: stdoutChunks.join(""),
    stderr: stderrChunks.join(""),
  };
}

let tmp: string;

const MINIMAL_TREATMENT = `treatments:
  - name: t1
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - name: s1
        duration: 10
        elements:
          - type: submitButton
introSequences:
  - name: i1
    introSteps:
      - name: s
        elements:
          - type: submitButton
`;

const TREATMENT_WITH_SCHEMA_ERROR = `treatments:
  - name: t1
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - name: s1
        duration: 10
        elements:
          - type: bogusElementType
introSequences:
  - name: i1
    introSteps:
      - name: s
        elements:
          - type: submitButton
`;

const VALID_PROMPT = `---
type: noResponse
---
# Welcome
Some markdown body.
`;

const PROMPT_WITH_BAD_TYPE = `---
type: prompt
---
# Welcome
Body.
`;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "stagebook-cli-"));
  await writeFile(join(tmp, "valid.stagebook.yaml"), MINIMAL_TREATMENT);
  await writeFile(join(tmp, "bad.stagebook.yaml"), TREATMENT_WITH_SCHEMA_ERROR);
  await writeFile(join(tmp, "good.prompt.md"), VALID_PROMPT);
  await writeFile(join(tmp, "bad.prompt.md"), PROMPT_WITH_BAD_TYPE);
  await writeFile(join(tmp, "unknown.txt"), "hello");
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("stagebook validate CLI", () => {
  describe("exit codes", () => {
    it("exits 1 with the requiredness message when a treatment omits compatibleIntroSequences (#499)", async () => {
      const missing = `treatments:
  - name: no_pairing
    playerCount: 1
    gameStages:
      - name: s1
        duration: 60
        elements:
          - type: submitButton
`;
      const file = join(tmp, "missing-intro-sequences.stagebook.yaml");
      await writeFile(file, missing);
      const r = await runCli([file]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("must declare `compatibleIntroSequences:`");
      // Position walks up to the treatment node — a real location, not 0:0.
      expect(r.stdout).toMatch(/:\d+:\d+/);
    });

    it("exits 0 for a clean treatment file", async () => {
      const r = await runCli([join(tmp, "valid.stagebook.yaml")]);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    });

    it("exits 0 for a clean prompt file", async () => {
      const r = await runCli([join(tmp, "good.prompt.md")]);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    });

    it("exits 1 when a file has schema errors", async () => {
      const r = await runCli([join(tmp, "bad.stagebook.yaml")]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("error:");
    });

    it("exits 1 for a prompt with wrong type", async () => {
      const r = await runCli([join(tmp, "bad.prompt.md")]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("error:");
    });

    it("exits 2 when a literal file path doesn't exist", async () => {
      const r = await runCli([join(tmp, "does-not-exist.stagebook.yaml")]);
      expect(r.code).toBe(2);
      expect(r.stdout).toContain("could not read");
    });

    it("exits 2 for unknown file suffix", async () => {
      const r = await runCli([join(tmp, "unknown.txt")]);
      expect(r.code).toBe(2);
      expect(r.stdout).toContain("unknown file type");
    });

    it("exits 2 when no inputs are given", async () => {
      const r = await runCli([]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("no file paths");
    });

    it("exits 2 when --format is invalid", async () => {
      const r = await runCli([
        "--format=xml",
        join(tmp, "valid.stagebook.yaml"),
      ]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("must be 'text' or 'json'");
    });

    it("exits 2 when a glob matches zero files", async () => {
      const r = await runCli(["nothing-here-*.stagebook.yaml"], { cwd: tmp });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("matched no files");
    });

    it("exits 0 when --allow-empty is set and a glob matches zero files", async () => {
      const r = await runCli(
        ["--allow-empty", "nothing-here-*.stagebook.yaml"],
        { cwd: tmp },
      );
      expect(r.code).toBe(0);
    });
  });

  describe("text output", () => {
    it("formats one diagnostic per line with 1-based line:col", async () => {
      const r = await runCli([join(tmp, "bad.stagebook.yaml")]);
      // Each diagnostic line should match path:line:col: severity: message
      const lines = r.stdout.split("\n").filter((l) => l.includes(": error:"));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toMatch(/.+:\d+:\d+: error: /);
      }
    });

    it("emits a per-run summary line", async () => {
      const r = await runCli([join(tmp, "bad.stagebook.yaml")]);
      expect(r.stdout).toMatch(/\d+ errors? in \d+ files?\./);
    });
  });

  describe("JSON output", () => {
    it("emits a parseable JSON object with files + summary + unreadable", async () => {
      const r = await runCli([
        "--format=json",
        join(tmp, "bad.stagebook.yaml"),
      ]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as {
        files: { path: string; diagnostics: unknown[] }[];
        unreadable: { path: string; message: string }[];
        summary: { errors: number; warnings: number; files: number };
      };
      expect(parsed.summary.errors).toBeGreaterThan(0);
      expect(parsed.files).toHaveLength(1);
      expect(parsed.files[0].diagnostics.length).toBeGreaterThan(0);
      expect(parsed.unreadable).toEqual([]);
    });

    it("uses 0-based positions in JSON (matches Diagnostic shape)", async () => {
      const r = await runCli([
        "--format=json",
        join(tmp, "bad.stagebook.yaml"),
      ]);
      const parsed = JSON.parse(r.stdout) as {
        files: {
          diagnostics: {
            range: { startLine: number; startCol: number } | null;
          }[];
        }[];
      };
      const firstWithRange = parsed.files[0].diagnostics.find(
        (d) => d.range !== null,
      );
      expect(firstWithRange?.range?.startLine).toBeGreaterThanOrEqual(0);
    });

    it("emits unreadable entries in their own list, not under files", async () => {
      const r = await runCli([
        "--format=json",
        join(tmp, "does-not-exist.stagebook.yaml"),
      ]);
      expect(r.code).toBe(2);
      const parsed = JSON.parse(r.stdout) as {
        files: unknown[];
        unreadable: { path: string; message: string }[];
        summary: { errors: number };
      };
      expect(parsed.files).toEqual([]);
      expect(parsed.unreadable).toHaveLength(1);
      expect(parsed.unreadable[0].message).toContain("could not read");
      expect(parsed.summary.errors).toBe(1);
    });
  });

  describe("stdin", () => {
    it("validates treatment YAML from stdin with --type=treatment", async () => {
      const r = await runCli(["--type=treatment", "-"], {
        stdin: MINIMAL_TREATMENT,
      });
      expect(r.code).toBe(0);
    });

    it("validates prompt markdown from stdin with --type=prompt", async () => {
      const r = await runCli(["--type=prompt", "-"], { stdin: VALID_PROMPT });
      expect(r.code).toBe(0);
    });

    it("surfaces schema errors from stdin", async () => {
      const r = await runCli(["--type=treatment", "-"], {
        stdin: TREATMENT_WITH_SCHEMA_ERROR,
      });
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("<stdin>:");
    });

    it("rejects stdin without --type", async () => {
      const r = await runCli(["-"], { stdin: MINIMAL_TREATMENT });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--type=treatment or --type=prompt");
    });
  });

  describe("multiple inputs", () => {
    it("groups output by file and surfaces errors from any", async () => {
      const r = await runCli([
        join(tmp, "valid.stagebook.yaml"),
        join(tmp, "bad.stagebook.yaml"),
        join(tmp, "good.prompt.md"),
      ]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("bad.stagebook.yaml:");
      // valid + good produce no output (silent success)
      expect(r.stdout).not.toContain("valid.stagebook.yaml:");
      expect(r.stdout).not.toContain("good.prompt.md:");
    });
  });

  describe("--help", () => {
    it("exits 0 and writes usage to stdout for --help", async () => {
      const r = await runCli(["--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Usage: stagebook validate");
    });

    it("exits 0 and writes usage to stdout for -h short flag", async () => {
      const r = await runCli(["-h"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Usage: stagebook validate");
    });
  });

  describe("argv parsing", () => {
    it("exits 2 and writes USAGE on unknown flag", async () => {
      const r = await runCli(["--bogus", join(tmp, "valid.stagebook.yaml")]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("Error:");
      expect(r.stderr).toContain("Usage: stagebook validate");
    });
  });

  describe("template expansion failures", () => {
    it("surfaces expansion errors as their own diagnostic, distinct from schema errors", async () => {
      // A treatment with `imports:` pointing at a missing file fails
      // expansion (loadImport throws → expandTreatmentSourceWithImports
      // sets expanded.error). This exercises the synthesized
      // "Template expansion failed:" diagnostic in validate.ts.
      const treatment = `imports:
  - ./nonexistent-import.stagebook.yaml
treatments:
  - name: t
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - name: s
        duration: 10
        elements:
          - type: submitButton
introSequences:
  - name: i
    introSteps:
      - name: s
        elements:
          - type: submitButton
`;
      const file = join(tmp, "missing-import.stagebook.yaml");
      await writeFile(file, treatment);
      const r = await runCli([file]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("Template expansion failed");
    });
  });

  describe("terminal-control sanitisation", () => {
    it("strips ANSI / control chars from text-mode output", async () => {
      // A YAML key containing a terminal-clear sequence would otherwise
      // reach the researcher's terminal raw. Validator embeds the key
      // verbatim in "Unrecognized key '<key>'" messages.
      const evil = `treatments:
  - name: t
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - name: s
        duration: 10
        "evil\\u001b[2J\\u001b[Hkey": bad
        elements:
          - type: submitButton
introSequences:
  - name: i
    introSteps:
      - name: s
        elements:
          - type: submitButton
`;
      const file = join(tmp, "evil.stagebook.yaml");
      await writeFile(file, evil);
      const r = await runCli([file]);
      // Whatever the validator does with the key, the CLI must not emit
      // raw ESC (\x1b) into stdout. We don't assert anything about JSON
      // since JSON.stringify already escapes control chars.
      expect(r.stdout).not.toMatch(/\x1b/);
    });
  });

  describe("--no-expand", () => {
    it("succeeds on a treatment that would fail expand-and-validate but passes raw schema", async () => {
      // A treatment with an undefined template reference fails expansion
      // but the raw schema accepts the template-reference shape.
      const tplRefTreatment = `treatments:
  - name: t
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - template: missing_template
introSequences:
  - name: i
    introSteps:
      - template: missing_template
`;
      const file = join(tmp, "tpl-ref.stagebook.yaml");
      await writeFile(file, tplRefTreatment);
      const expanded = await runCli([file]);
      const raw = await runCli(["--no-expand", file]);
      // Expanded mode catches the missing template; raw mode doesn't try.
      expect(expanded.code).toBe(1);
      expect(raw.code).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// Locale-consistency rule (ADR 2026-06-localization #6): prompt frontmatter
// locale must match the treatment's locale, both defaulting to `en`.
// Self-contained fixture dir so the shared `tmp` block stays untouched.
// ---------------------------------------------------------------------------

describe("locale-consistency rule", () => {
  let dir: string;

  function treatmentYaml(locale?: string): string {
    return [
      "treatments:",
      "  - name: t1",
      ...(locale ? [`    locale: ${locale}`] : []),
      "    playerCount: 1",
      "    compatibleIntroSequences: []",
      "    gameStages:",
      "      - name: s1",
      "        duration: 10",
      "        elements:",
      "          - type: prompt",
      "            file: prompts/q.prompt.md",
      "",
    ].join("\n");
  }

  function promptMd(locale?: string): string {
    return [
      "---",
      "type: noResponse",
      ...(locale ? [`locale: ${locale}`] : []),
      "---",
      "# Question body",
      "",
    ].join("\n");
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-locale-"));
    await mkdir(join(dir, "prompts"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("errors when a he treatment references an untagged (en) prompt", async () => {
    await writeFile(join(dir, "he.stagebook.yaml"), treatmentYaml("he"));
    await writeFile(join(dir, "prompts", "q.prompt.md"), promptMd());
    const r = await runCli([join(dir, "he.stagebook.yaml")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('authored in locale "en"');
    expect(r.stdout).toContain('declares locale "he"');
  });

  it("passes when the prompt is tagged with the treatment's locale", async () => {
    await writeFile(join(dir, "he.stagebook.yaml"), treatmentYaml("he"));
    await writeFile(join(dir, "prompts", "q.prompt.md"), promptMd("he"));
    const r = await runCli([join(dir, "he.stagebook.yaml")]);
    expect(r.code).toBe(0);
  });

  it("passes for an untagged treatment + untagged prompt (both default en)", async () => {
    await writeFile(join(dir, "en.stagebook.yaml"), treatmentYaml());
    await writeFile(join(dir, "prompts", "q.prompt.md"), promptMd());
    const r = await runCli([join(dir, "en.stagebook.yaml")]);
    expect(r.code).toBe(0);
  });

  it("errors when an en treatment references a he-tagged prompt", async () => {
    await writeFile(join(dir, "en.stagebook.yaml"), treatmentYaml());
    await writeFile(join(dir, "prompts", "q.prompt.md"), promptMd("he"));
    const r = await runCli([join(dir, "en.stagebook.yaml")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('authored in locale "he"');
  });

  it("skips silently when the referenced prompt file does not exist", async () => {
    await writeFile(join(dir, "he.stagebook.yaml"), treatmentYaml("he"));
    await rm(join(dir, "prompts", "q.prompt.md"), { force: true });
    const r = await runCli([join(dir, "he.stagebook.yaml")]);
    expect(r.code).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Consent i18n-completeness rule (#529): a treatment locale with no matching
// consent arm is a WARNING (not an error — consent is not paired to
// treatments). Runs on the expanded YAML, no prompt loading needed.
// ---------------------------------------------------------------------------

describe("consent i18n-completeness rule", () => {
  let dir: string;

  function studyYaml(opts: {
    treatmentLocale?: string;
    consentLocales?: (string | undefined)[] | null;
  }): string {
    const lines: string[] = [
      "treatments:",
      "  - name: t1",
      ...(opts.treatmentLocale ? [`    locale: ${opts.treatmentLocale}`] : []),
      "    playerCount: 1",
      "    compatibleIntroSequences: []",
      "    gameStages:",
      "      - name: s1",
      "        duration: 10",
      "        elements:",
      "          - type: submitButton",
    ];
    // `null` → no consent block at all (opt-in negative case).
    if (opts.consentLocales != null) {
      lines.push("consent:");
      opts.consentLocales.forEach((loc, i) => {
        lines.push(`  - name: arm${i}`);
        if (loc) lines.push(`    locale: ${loc}`);
        lines.push("    steps:");
        lines.push("      - name: c1");
        lines.push("        elements:");
        lines.push("          - type: submitButton");
      });
    }
    lines.push("");
    return lines.join("\n");
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-consent-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("warns (but does not error) when a treatment locale has no consent arm", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      studyYaml({ treatmentLocale: "he", consentLocales: ["en"] }),
    );
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0); // warning does not fail the build
    expect(r.stdout).toContain("warning:");
    expect(r.stdout).toContain('locale "he"');
    expect(r.stdout).toContain("no consent arm is authored");
  });

  it("is clean when a matching consent arm exists", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      studyYaml({ treatmentLocale: "he", consentLocales: ["en", "he"] }),
    );
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("no consent arm is authored");
  });

  it("does not warn when the study declares no consent (feature is opt-in)", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      studyYaml({ treatmentLocale: "he", consentLocales: null }),
    );
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("no consent arm is authored");
  });
});

// ---------------------------------------------------------------------------
// Image missing-altText lint (#536): an `image` element with no `altText` key
// is a WARNING (not an error). This exercises the CLI's default expand-and-
// validate path (`expandAndValidateWithImports`) end-to-end, codifying that
// the schema-level lint survives template expansion and reaches the CLI
// surface — the other half of the "two wiring paths" guarantee.
// ---------------------------------------------------------------------------

describe("image missing-altText lint (#536)", () => {
  let dir: string;

  function studyYaml(imageBody: string): string {
    return `treatments:
  - name: t1
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - name: s1
        duration: 10
        elements:
${imageBody}
          - type: submitButton
`;
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-image-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("warns (but does not error) when an image has no altText", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      studyYaml(`          - type: image
            file: shared/diagram.png`),
    );
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0); // warning does not fail the build
    expect(r.stdout).toContain("warning:");
    expect(r.stdout).toContain("altText");
  });

  it("is clean when the image explicitly marks itself decorative", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      studyYaml(`          - type: image
            file: shared/divider.png
            altText: ""`),
    );
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("altText");
  });

  it("accepts an authored altText and a width (#537) with no diagnostics", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      studyYaml(`          - type: image
            file: shared/chart.png
            altText: "A labeled bar chart"
            width: 50`),
    );
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("warning:");
    expect(r.stdout).not.toContain("width");
  });

  it("still warns under --no-expand (raw source path also runs the lint)", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      studyYaml(`          - type: image
            file: shared/diagram.png`),
    );
    const r = await runCli(["--no-expand", join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("warning:");
    expect(r.stdout).toContain("altText");
  });

  it("lints a template-authored image once it expands into a concrete stage", async () => {
    // The image lives only in a template body — never scanned raw — but the
    // CLI validates the EXPANDED tree, so it surfaces once the invocation
    // becomes a real element. This is the wiring path study-repo CI relies on.
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      `templates:
  - name: imageStage
    contentType: stage
    content:
      name: stage1
      duration: 300
      elements:
        - type: image
          file: shared/diagram.png
        - type: submitButton
treatments:
  - name: study1
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - template: imageStage
`,
    );
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("warning:");
    expect(r.stdout).toContain("altText");
  });
});

// ---------------------------------------------------------------------------
// YouTube step/speed controls lint (#723): a YouTube `mediaPlayer` whose
// `controls` turn on `step` or `speed` is a WARNING (not an error). The lint
// lives inside `validateTreatmentSource`, which the CLI calls on both the
// expand path and `--no-expand`; these pin that it reaches the CLI surface.
// ---------------------------------------------------------------------------

describe("YouTube step/speed controls lint (#723)", () => {
  let dir: string;

  const study = `treatments:
  - name: t1
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - name: s1
        duration: 10
        elements:
          - type: mediaPlayer
            name: clip
            file: https://www.youtube.com/watch?v=QC8iQqtG0hg
            controls:
              speed: true
          - type: submitButton
`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-youtube-"));
    await writeFile(join(dir, "study.stagebook.yaml"), study);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("warns (but does not error) on the default expand path", async () => {
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0); // warning does not fail the build
    expect(r.stdout).toContain("warning:");
    expect(r.stdout).toContain("YouTube");
  });

  it("still warns under --no-expand", async () => {
    const r = await runCli(["--no-expand", join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("warning:");
    expect(r.stdout).toContain("YouTube");
  });
});

// ---------------------------------------------------------------------------
// Unsatisfiable-condition rule (#480): a condition reading a prompt's answer
// whose comparator can never match any value the prompt produces (dead gate)
// is flagged as an error, reading the referenced prompt's option domain from
// disk through the same expand-then-check pipeline the locale rule uses.
// ---------------------------------------------------------------------------

describe("unsatisfiable-condition rule", () => {
  let dir: string;

  function treatmentYaml(comparator: string, value: string): string {
    return [
      "treatments:",
      "  - name: t1",
      "    playerCount: 1",
      "    compatibleIntroSequences: []",
      "    gameStages:",
      "      - name: s1",
      "        duration: 10",
      "        elements:",
      "          - type: prompt",
      "            name: goal",
      "            file: prompts/goal.prompt.md",
      "          - type: submitButton",
      "            conditions:",
      "              - reference: self.prompt.goal",
      `                comparator: ${comparator}`,
      `                value: "${value}"`,
      "",
    ].join("\n");
  }

  const GOAL_PROMPT = [
    "---",
    "type: multipleChoice",
    "---",
    "What is your goal?",
    "---",
    "- Understand your partner's perspective",
    "- Find common ground",
    "",
  ].join("\n");

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-deadgate-"));
    await mkdir(join(dir, "prompts"));
    await writeFile(join(dir, "prompts", "goal.prompt.md"), GOAL_PROMPT);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("errors on a condition no option can satisfy", async () => {
    await writeFile(
      join(dir, "dead.stagebook.yaml"),
      treatmentYaml("includes", "joint solution"),
    );
    const r = await runCli([join(dir, "dead.stagebook.yaml")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("Unsatisfiable condition");
    expect(r.stdout).toContain("self.prompt.goal");
  });

  it("passes when at least one option satisfies the condition", async () => {
    await writeFile(
      join(dir, "live.stagebook.yaml"),
      treatmentYaml("includes", "common ground"),
    );
    const r = await runCli([join(dir, "live.stagebook.yaml")]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("Unsatisfiable condition");
  });
});

// ---------------------------------------------------------------------------
// Locale rule × template machinery — the ADR's single-source authoring
// pattern (contentType: treatment, ${locale} threaded into both the
// top-level locale: and the prompt paths), exercised end-to-end through
// real expansion. Plus the traversal acceptance condition via template
// fields, and the CLI contract pins (--no-expand, JSON shape).
// ---------------------------------------------------------------------------

describe("locale rule through template expansion", () => {
  let dir: string;

  const SINGLE_SOURCE_TEMPLATE = `templates:
  - name: study-body
    contentType: treatment
    content:
      name: study-\${locale}
      locale: \${locale}
      playerCount: 1
      compatibleIntroSequences: []
      gameStages:
        - name: s1
          duration: 10
          elements:
            - type: prompt
              file: prompts/\${locale}/q.prompt.md
treatments:
  - template: study-body
    fields:
      locale: en
  - template: study-body
    fields:
      locale: he
`;

  function promptMd(locale?: string): string {
    return [
      "---",
      "type: noResponse",
      ...(locale ? [`locale: ${locale}`] : []),
      "---",
      "# Question body",
      "",
    ].join("\n");
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-locale-tpl-"));
    await mkdir(join(dir, "prompts", "en"), { recursive: true });
    await mkdir(join(dir, "prompts", "he"), { recursive: true });
    await writeFile(join(dir, "study.stagebook.yaml"), SINGLE_SOURCE_TEMPLATE);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("single-source template fan-out passes when each arm's prompts match", async () => {
    await writeFile(join(dir, "prompts", "en", "q.prompt.md"), promptMd());
    await writeFile(join(dir, "prompts", "he", "q.prompt.md"), promptMd("he"));
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
  });

  it("flags the expanded arm when its prompt is untagged", async () => {
    await writeFile(join(dir, "prompts", "en", "q.prompt.md"), promptMd());
    await writeFile(join(dir, "prompts", "he", "q.prompt.md"), promptMd());
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(1);
    // The mismatch names the EXPANDED treatment (the he arm), not the en arm.
    expect(r.stdout).toContain('treatment "study-he"');
    expect(r.stdout).toContain('authored in locale "en"');
    expect(r.stdout).not.toContain('treatment "study-en"');
  });

  it("JSON output carries the mismatch with a null range", async () => {
    await writeFile(join(dir, "prompts", "he", "q.prompt.md"), promptMd());
    const r = await runCli([
      "--format=json",
      join(dir, "study.stagebook.yaml"),
    ]);
    expect(r.code).toBe(1);
    const parsed = JSON.parse(r.stdout) as {
      files: {
        diagnostics: { severity: string; message: string; range: unknown }[];
      }[];
      summary: { errors: number };
    };
    const mismatch = parsed.files[0]?.diagnostics.find((d) =>
      d.message.includes("authored in locale"),
    );
    expect(mismatch).toBeDefined();
    expect(mismatch?.severity).toBe("error");
    expect(mismatch?.range).toBeNull();
    expect(parsed.summary.errors).toBeGreaterThan(0);
  });

  it("a crafted locale field value is caught by the traversal gate post-fill", async () => {
    const crafted = SINGLE_SOURCE_TEMPLATE.replace(
      "      locale: he\n",
      '      locale: "../.."\n',
    );
    await writeFile(join(dir, "crafted.stagebook.yaml"), crafted);
    const r = await runCli([join(dir, "crafted.stagebook.yaml")]);
    expect(r.code).toBe(1);
    // Both the path traversal and the malformed locale are flagged on the
    // expanded arm.
    expect(r.stdout).toContain("parent-directory traversal");
    expect(r.stdout).toContain("BCP-47");
  });

  it("--no-expand skips the locale rule (post-hydration by design)", async () => {
    const literalMismatch = [
      "treatments:",
      "  - name: t1",
      "    locale: he",
      "    playerCount: 1",
      "    compatibleIntroSequences: []",
      "    gameStages:",
      "      - name: s1",
      "        duration: 10",
      "        elements:",
      "          - type: prompt",
      "            file: prompts/en/q.prompt.md",
      "",
    ].join("\n");
    await writeFile(join(dir, "mismatch.stagebook.yaml"), literalMismatch);
    await writeFile(join(dir, "prompts", "en", "q.prompt.md"), promptMd());
    const expanded = await runCli([join(dir, "mismatch.stagebook.yaml")]);
    const raw = await runCli([
      "--no-expand",
      join(dir, "mismatch.stagebook.yaml"),
    ]);
    expect(expanded.code).toBe(1);
    expect(raw.code).toBe(0);
  });

  it("an absolute prompt path is never read by the locale rule", async () => {
    const absTreatment = [
      "treatments:",
      "  - name: t1",
      "    locale: he",
      "    playerCount: 1",
      "    compatibleIntroSequences: []",
      "    gameStages:",
      "      - name: s1",
      "        duration: 10",
      "        elements:",
      "          - type: prompt",
      "            file: /etc/hosts.prompt.md",
      "",
    ].join("\n");
    await writeFile(join(dir, "abs.stagebook.yaml"), absTreatment);
    const r = await runCli([join(dir, "abs.stagebook.yaml")]);
    // The schema flags the path; the rule must not produce a second
    // (locale-mismatch) diagnostic for it — gate before the read.
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("relative path");
    expect(r.stdout).not.toContain("authored in locale");
  });
});

describe("locale rule — intro sequences", () => {
  let dir: string;

  function introYaml(locale: string): string {
    return [
      "introSequences:",
      `  - name: intro1`,
      `    locale: ${locale}`,
      "    introSteps:",
      "      - name: consent",
      "        elements:",
      "          - type: prompt",
      "            file: prompts/consent.prompt.md",
      "          - type: submitButton",
      "treatments:",
      "  - name: t1",
      "    playerCount: 1",
      "    compatibleIntroSequences: [intro1]",
      "    gameStages:",
      "      - name: s1",
      "        duration: 10",
      "        elements:",
      "          - type: submitButton",
      "",
    ].join("\n");
  }

  function promptMd(locale?: string): string {
    return [
      "---",
      "type: noResponse",
      ...(locale ? [`locale: ${locale}`] : []),
      "---",
      "# Consent",
      "",
    ].join("\n");
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-intro-"));
    await mkdir(join(dir, "prompts"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("flags an intro prompt that doesn't match the intro sequence's locale", async () => {
    await writeFile(join(dir, "study.stagebook.yaml"), introYaml("he"));
    await writeFile(join(dir, "prompts", "consent.prompt.md"), promptMd());
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('intro sequence "intro1"');
    expect(r.stdout).toContain('authored in locale "en"');
  });

  it("passes when the intro prompt matches the intro sequence's locale", async () => {
    await writeFile(join(dir, "study.stagebook.yaml"), introYaml("he"));
    await writeFile(join(dir, "prompts", "consent.prompt.md"), promptMd("he"));
    const r = await runCli([join(dir, "study.stagebook.yaml")]);
    expect(r.code).toBe(0);
  });
});

describe("placeholder overflow warning (#590)", () => {
  it.each(["\n", "\r\n", "\r"])(
    "reports the warning location for %j line endings without failing validation",
    async (eol) => {
      const source =
        `---\ntype: openResponse\nrows: 1\n---\nDescribe your experience.\n---\n> First hint\n> Second hint`.replaceAll(
          "\n",
          eol,
        );
      const result = await runCli(["--format=json", "--type=prompt", "-"], {
        stdin: source,
      });
      expect(result.code).toBe(0);
      const output = JSON.parse(result.stdout) as {
        summary: { errors: number; warnings: number; files: number };
        files: {
          diagnostics: {
            severity: string;
            message: string;
            range: { startLine: number };
          }[];
        }[];
      };
      expect(output.summary).toEqual({ errors: 0, warnings: 1, files: 1 });
      expect(output.files[0].diagnostics).toHaveLength(1);
      const [diagnostic] = output.files[0].diagnostics;
      expect(diagnostic.severity).toBe("warning");
      expect(diagnostic.message).toContain("Placeholder may overflow rows: 1");
      expect(diagnostic.range.startLine).toBe(6);
    },
  );
});

describe("shared prompt constraints (#668)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-shared-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  it("reports shared constraints with the prompt path and treatment location", async () => {
    await writeFile(
      join(dir, "study.stagebook.yaml"),
      `treatments:
  - name: t
    playerCount: 1
    gameStages:
      - name: s
        duration: 10
        elements:
          - type: prompt
            file: q.prompt.md
            shared: true
`,
    );
    await writeFile(
      join(dir, "q.prompt.md"),
      "---\ntype: openResponse\nminLength: 5\n---\nQuestion\n---\n>\n",
    );
    const result = await runCli(["--format=json", "study.stagebook.yaml"], {
      cwd: dir,
    });
    const parsed = JSON.parse(result.stdout) as {
      files: {
        path: string;
        diagnostics: { severity: string; message: string; range: unknown }[];
      }[];
    };
    const issue = parsed.files
      .flatMap((file) => file.diagnostics)
      .find(
        (diagnostic) =>
          diagnostic.message.includes("shared") &&
          diagnostic.message.includes("minLength"),
      );
    expect(result.code).toBe(1);
    expect(parsed.files[0].path).toContain("study.stagebook.yaml");
    expect(issue).toMatchObject({ severity: "error", range: null });
    expect(issue?.message).toContain("q.prompt.md");
    expect(issue?.message).toContain('treatment "t"');
  });
});

describe("shared numeric validation (#687)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "stagebook-cli-numeric-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const source = `treatments:
  - name: t
    playerCount: 1
    compatibleIntroSequences: []
    gameStages:
      - name: s
        duration: 10
        elements:
          - type: prompt
            name: x
            file: q.prompt.md
            shared: true
          - type: submitButton
            conditions:
              - reference: shared.prompt.x.isValid
                comparator: equals
                value: true
`;
  const diagnostics = (stdout: string) =>
    (
      JSON.parse(stdout) as {
        files: { diagnostics: { severity: string; message: string }[] }[];
      }
    ).files
      .flatMap((file) => file.diagnostics)
      .filter((issue) => issue.severity === "error");
  it.each(["required: true", "min: 18", "max: 99", "integer: true"])(
    "allows shared numeric %s plus a validity gate",
    async (fields) => {
      await writeFile(join(dir, "study.stagebook.yaml"), source);
      await writeFile(
        join(dir, "q.prompt.md"),
        `---\ntype: numericResponse\n${fields}\n---\nNumber\n`,
      );
      const result = await runCli(["--format=json", "study.stagebook.yaml"], {
        cwd: dir,
      });
      expect(diagnostics(result.stdout)).toEqual([]);
      expect(result.code).toBe(0);
    },
  );
  it("retains both nonnumeric constraint and known nonnumeric validity errors", async () => {
    await writeFile(join(dir, "study.stagebook.yaml"), source);
    await writeFile(
      join(dir, "q.prompt.md"),
      "---\ntype: openResponse\nminLength: 5\n---\nQuestion\n---\n>\n",
    );
    const result = await runCli(["--format=json", "study.stagebook.yaml"], {
      cwd: dir,
    });
    const issues = diagnostics(result.stdout);
    expect(result.code).toBe(1);
    expect(issues).toHaveLength(2);
    expect(issues.some((issue) => issue.message.includes("minLength"))).toBe(
      true,
    );
    expect(issues.some((issue) => issue.message.includes("isValid"))).toBe(
      true,
    );
  });
  it.each([
    ["openResponse", "numericResponse", 1],
    ["numericResponse", "openResponse", 0],
  ] as const)(
    "resolves shared %s independently of same-name player %s",
    async (sharedType, playerType, errors) => {
      const withPlayer = source.replace(
        "          - type: submitButton",
        `          - type: prompt
            name: x
            file: solo.prompt.md
          - type: submitButton`,
      );
      const promptSource = (type: string) =>
        `---\ntype: ${type}\n---\nQuestion\n${type === "openResponse" ? "---\n>\n" : ""}`;
      await writeFile(join(dir, "study.stagebook.yaml"), withPlayer);
      await writeFile(join(dir, "q.prompt.md"), promptSource(sharedType));
      await writeFile(join(dir, "solo.prompt.md"), promptSource(playerType));
      const result = await runCli(["--format=json", "study.stagebook.yaml"], {
        cwd: dir,
      });
      const allIssues = diagnostics(result.stdout);
      // The existing collision rule separately rejects repeated storage names.
      // This test pins scope-aware validity without changing that policy.
      expect(
        allIssues.filter((issue) =>
          issue.message.includes("Duplicate storage key"),
        ),
      ).toHaveLength(2);
      const issues = allIssues.filter((issue) =>
        issue.message.includes("isValid"),
      );
      expect(issues).toHaveLength(errors);
      expect(result.code).toBe(1);
      if (errors) {
        expect(issues[0].message).toContain("isValid");
        expect(issues[0].message).toContain("q.prompt.md");
      }
    },
  );
  it.each([null, "not a prompt"])(
    "skips cross-file conclusions for unreadable or malformed %j",
    async (prompt) => {
      await writeFile(join(dir, "study.stagebook.yaml"), source);
      await rm(join(dir, "q.prompt.md"), { force: true });
      if (prompt !== null) await writeFile(join(dir, "q.prompt.md"), prompt);
      const result = await runCli(["--format=json", "study.stagebook.yaml"], {
        cwd: dir,
      });
      expect(diagnostics(result.stdout)).toEqual([]);
      expect(result.code).toBe(0);
    },
  );
  it("keeps --no-expand structural-only, without guessing a referenced prompt type", async () => {
    await writeFile(join(dir, "study.stagebook.yaml"), source);
    await writeFile(
      join(dir, "q.prompt.md"),
      "---\ntype: openResponse\nminLength: 5\n---\nQuestion\n---\n>\n",
    );
    const result = await runCli(
      ["--format=json", "--no-expand", "study.stagebook.yaml"],
      { cwd: dir },
    );
    expect(diagnostics(result.stdout)).toEqual([]);
    expect(result.code).toBe(0);
  });
});

describe("authored positions in default mode (#762)", () => {
  async function validate(name: string, source: string, json = false) {
    const file = join(tmp, name + ".stagebook.yaml");
    await writeFile(file, source);
    return runCli(json ? ["--format=json", file] : [file]);
  }

  it("preserves comments, blank lines, and key token columns", async () => {
    const source =
      "# one\n# two\n\n" +
      MINIMAL_TREATMENT.replace(
        "duration: 10",
        "duration: 10\n        duraton: 10",
      ).replace(
        "          - type: submitButton",
        "          - type: image\n            file: x.png\n          - type: submitButton",
      );
    const r = await validate("comments", source);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("comments.stagebook.yaml:11:9: error:");
    expect(r.stdout).toContain("comments.stagebook.yaml:13:13: warning:");
  });

  const stage = `templates:
  - name: inner
    contentType: stage
    content:
      name: \${topic}
      duration: \${duration}
      elements:
        - type: submitButton
`;
  const study = MINIMAL_TREATMENT.split("      - name: s1")[0];

  it("follows nested fields back through a broadcast and keeps later siblings aligned", async () => {
    const r = await validate(
      "broadcast",
      stage +
        `  - name: outer
    contentType: stage
    content:
      template: inner
      fields:
        topic: \${title}
        duration: \${length}
` +
        study +
        `      - template: outer
        broadcast:
          d0:
            - title: first
              length: 10
            - title: second
              length: broken
      - name: last
        duration: invalid
        elements:
          - type: submitButton
`,
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("broadcast.stagebook.yaml:27:23: error:");
    expect(r.stdout).toContain("broadcast.stagebook.yaml:29:19: error:");
    expect(r.stdout).toContain("2 errors");
  });

  it("reports a repeated literal once in its transitive import, and supplied values at the caller", async () => {
    const dir = join(tmp, "modules762");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "wrapper.stagebook.yaml"),
      "imports: [stage.stagebook.yaml]\n",
    );
    await writeFile(
      join(dir, "stage.stagebook.yaml"),
      "# comment\n" +
        stage.replace(
          "      elements:",
          "      elements:\n        - type: image\n          file: x.png",
        ),
    );
    const source =
      "imports: [modules762/wrapper.stagebook.yaml]\n" +
      study +
      `      - template: inner
        fields:
          topic: first
          duration: wrong
      - template: inner
        fields: {topic: second, duration: 20}
`;
    const r = await validate("imported", source, true);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.stdout) as {
      files: {
        path: string;
        diagnostics: { message: string; severity: string; range: unknown }[];
      }[];
    };
    const imported = report.files.find(
      (file) => file.path === join(dir, "stage.stagebook.yaml"),
    );
    expect(imported?.diagnostics).toHaveLength(1);
    expect(imported?.diagnostics[0].message).toContain("altText");
    expect(imported?.diagnostics[0].range).toMatchObject({
      startLine: 8,
      startCol: 10,
    });
    const caller = report.files.find(
      (file) => file.path === join(tmp, "imported.stagebook.yaml"),
    );
    expect(
      caller?.diagnostics.find((d) => d.severity === "error")?.range,
    ).toMatchObject({ startLine: 9, startCol: 20 });
  });

  it("anchors a composite value at the invocation with the expanded path", async () => {
    const r = await validate(
      "composite",
      stage.replace("duration: ", "duration: prefix_") +
        study +
        `      - template: inner
        fields: {topic: first, duration: 10}
`,
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("composite.stagebook.yaml:14:9: error:");
    expect(r.stdout).toContain("treatments[0].gameStages[0].duration");
  });
});
