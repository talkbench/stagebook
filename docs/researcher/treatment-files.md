# Writing Treatment Files

A treatment file is a YAML document (`.stagebook.yaml`) that defines the complete flow of an interactive experiment. It specifies when and to whom different elements are displayed, under what conditions, and in what sequence — but not the content itself. Content such as prompts, instructions, and surveys are written separately in Markdown files and referenced within the treatment file.

## File Structure

A Stagebook file may have any subset of these top-level sections:

```yaml
stagebook: "0.33" # optional — the Stagebook release this file was written for
imports: # optional — relative paths to other Stagebook files whose templates: should be merged in
templates: # optional — reusable blocks of structure
consent: # optional — named consent arms; the host shows one, selected by name
introSequences: # used as the entry point — pre-randomization onboarding steps
treatments: # used as the entry point — post-randomization experiment flows
```

A file with `treatments:` is a study **entry point** the runtime can launch. A file with only `templates:` (and optionally `imports:`) is a **module** — it can't be launched directly, but other files can `imports:` it to reuse its templates. The same file can play either role; there is no separate file type or extension.

Everything is validated after imports are resolved and templates are expanded. Unfilled `${field}` placeholders or unresolved template blocks are errors.

## Imports

Use `imports:` to pull templates defined in another Stagebook file into the current one. Paths are relative to the current file:

```yaml
imports:
  - ./surveys/tipi/tipi.stagebook.yaml
  - ./scoring/partisan-7pt/scoring.stagebook.yaml

templates:
  - name: extra_local_template
    contentType: elements
    content:
      - type: prompt
        file: extra.prompt.md

treatments:
  - name: my_study
    playerCount: 1
    compatibleIntroSequences: [] # this file defines no intro sequences
    gameStages:
      - name: intro
        duration: 60
        elements:
          - template: tipi_questions # defined in surveys/tipi/tipi.stagebook.yaml
          - template: extra_local_template
```

What gets pulled in: only the imported file's `templates:`. Any `treatments:` or `introSequences:` it declares are ignored — those are entry-point fields, not reusable building blocks.

What about file paths inside imported templates: when an imported template references a file (`file: q1.prompt.md`), Stagebook automatically prepends the import directory so the path resolves correctly relative to the importing file. So if `surveys/tipi/tipi.stagebook.yaml` declares a template with `file: q1.prompt.md`, the merged result has `file: surveys/tipi/q1.prompt.md`.

Nested imports (an imported file that itself has `imports:`) are supported. The same file imported via two paths is loaded only once.

Template names must be unique across the main file and every imported file. The convention for sharing the same name across modules is to prefix with the module's namespace (e.g., `tipi_q1` instead of `q1`).

## Stagebook version

The optional `stagebook:` field names the Stagebook release a file was written for:

```yaml
stagebook: "0.33"
```

It's a quoted `major.minor` string. The quotes matter: unquoted, YAML reads `0.30` as the number 0.3, so the validator rejects an unquoted value.

Some releases change what valid YAML means: the same file runs differently after an upgrade, with no error. The validator warns about each construct such a change affects, but only in files written for an older release. These are upgrade warnings; [Upgrading a Study](upgrading.md) lists them by release.

- **Without the field,** a file is treated as written before the first such change, so every upgrade warning applies.
- **With the field,** only the changes after that release apply. Once you've reviewed a file's warnings, set its field to the current release and the warnings stop.
- **A version newer than the validator** gets a warning: the file may rely on rules this validator doesn't know. Update the CLI package or the VS Code extension.
- **The runtime never reads the field.** A study always runs with the behavior of the Stagebook release it's deployed on. The field only decides which upgrade warnings the validator shows.

Every file declares its own version: the entry file, each imported file, and each prompt file (in its frontmatter). Nothing is inherited through `imports:`. A condition is judged by the version of the file that contains it; for a template, that's the file that defines it, and its warnings point at the definition.

A study's files should all be on one version. When the entry file declares a version, an imported file (direct or through another import) or a prompt file that declares an older version, or none, gets a warning at the reference that brings it in. Review that file and raise its field. A file on a newer version isn't flagged, so a prompt file shared between studies can be raised for one study without affecting the other. When the entry file declares no version, this check doesn't run.

## Experiment Lifecycle

Each study follows a three-phase structure:

![Recruitment flows into an asynchronous intro sequence that is the same for all participants, then randomization splits participants into groups assigned to different treatments for synchronous game stages, then an asynchronous exit sequence — game and exit both vary by treatment.](../images/study_phases.jpg)

### 1. Intro Sequence (asynchronous, solo)

Completed individually before group assignment. Typically includes consent, setup checks, and researcher-defined surveys or prompts. You can define multiple intro sequences, but each batch uses exactly one — and each treatment declares which sequences it may follow (see [Pairing Treatments with Intro Sequences](#pairing-treatments-with-intro-sequences)).

### 2. Game Stages (synchronous, group)

The live portion where participants move through stages simultaneously. A treatment defines a deterministic path through this portion _after_ randomization, at the level of the **group** — the `playerCount` participants who move through the experiment together. Members of a group may interact directly (for example, in conversation) or indirectly (by viewing or responding to one another's input); a group can be a dyad paired for a single discussion, or a larger set — say four participants who each hold a series of dyadic conversations with different partners. You can host video or text conversations, insert prompts between discussions, show different content to different [positions](#positions), and include timers and submit buttons.

### 3. Exit Sequence (asynchronous, solo)

Post-game follow-up at each participant's pace: surveys, quality checks, debriefing. Defined per-treatment, so different conditions can have different exit flows.

One optional bookend sits outside the three phases: study-level [`consent:`](#consent) runs before everything. It's additive — a file without it gets the host platform's existing consent behavior. Debrief content is authored as the trailing steps of the exit sequence — there is no separate `debrief:` field (see [Debrief](#debrief)).

## Complete Example

```yaml
imports:
  - ./surveys/tipi/tipi.stagebook.yaml # defines the `tipi_questions` prompt module

introSequences:
  - name: default
    introSteps:
      - name: Consent
        elements:
          - type: prompt
            file: intro/consent.prompt.md
          - type: submitButton

      - name: Pre-Survey
        elements:
          - template: tipi_questions # a prompt module imported from surveys/tipi/tipi.stagebook.yaml
            fields:
              prefix: preTIPI
          - type: submitButton

treatments:
  - name: two_player_discussion
    notes: Simple two-player video discussion
    playerCount: 2
    compatibleIntroSequences: [default]

    gameStages:
      - name: Discussion
        duration: 300
        discussion:
          chatType: video
          showNickname: true
          showTitle: false
        elements:
          - type: prompt
            file: game/discussion_prompt.prompt.md
          - type: submitButton
            buttonText: Leave Discussion

      - name: Post-Discussion Survey
        duration: 120
        elements:
          - type: prompt
            file: game/post_discussion.prompt.md
          - type: submitButton

    exitSequence:
      - name: Debrief
        elements:
          - type: prompt
            file: exit/debrief.prompt.md
          - type: submitButton
            buttonText: Finish
```

## Pairing Treatments with Intro Sequences

Every treatment must declare which intro sequences it may follow, via a required `compatibleIntroSequences:` field:

```yaml
treatments:
  - name: two_player_discussion
    playerCount: 2
    compatibleIntroSequences: [default]
```

Names resolve against the top-level `introSequences:` collection (after imports are merged) — arm names are per-collection namespaces, so a treatment and an intro sequence may share a name without conflict. Use `compatibleIntroSequences: []` for a treatment that runs without an intro sequence; the host may then only launch it intro-less. Omitting the field is an error — the pairing must be explicit.

Why declare it? Treatments consume data participants produce during intro steps (`self.prompt.<name>`, `self.qualtrics.<name>...`). Without the declaration, a reference was accepted if _any_ intro sequence in the file provided the key — even when the batch ran a different one, where the reference silently never resolves and the participant gets stuck. With it:

- Every game/exit/`groupComposition` reference to intro-provided data must resolve in **every** listed sequence (unless an earlier stage in the treatment itself produces the key). If a reference's key exists only in a sequence you didn't list, the error hints at adding that sequence.
- A name that doesn't match any defined intro sequence is an error (the message lists the defined names); listing the same name twice is a warning.
- Storage-key collision checks between intro sequences and treatments run only for declared pairs — a key shared with a sequence the treatment never follows isn't a collision any participant can experience.
- At batch launch, the host verifies the selected intro sequence is one that every selected treatment lists (see `checkPairing` in the [engineer docs](../engineer/integration-guide.md)).

Listing multiple sequences is normal when different recruitment pathways feed the same treatments — references must then resolve in all of them:

```yaml
compatibleIntroSequences: [prolific_en, prolific_es] # refs must resolve in BOTH
```

`${field}` placeholders work here the same way they do in `groupComposition` — the whole field or individual items can be placeholders, filled at template-expansion time:

```yaml
compatibleIntroSequences: ${sequences} # whole field
compatibleIntroSequences: [${pathway}_onboarding] # per item
```

## Consent

Consent used to be platform-owned content, outside the treatment file. Declaring `consent:` makes it a first-class part of the study — version-controlled with everything else, localizable, varied per jurisdiction, and interactive (comprehension-gated consent). The field is **additive**: a file without `consent:` gets the host platform's existing consent behavior.

`consent:` is a top-level array of named **arms**, a sibling of `introSequences:` and `treatments:`:

```yaml
consent:
  - name: consent-en
    locale: en
    steps:
      - name: consent-info
        elements:
          - type: prompt
            file: consent/en/study_information.prompt.md
          - type: prompt
            file: consent/en/acknowledge.prompt.md
            name: acknowledge
          - type: submitButton
            buttonText: I consent
            conditions:
              - reference: self.prompt.acknowledge
                comparator: includes
                value: I have read and understood the information above
```

- **The host selects one arm by name** (a `consentName`-style batch-config field). Arm names must be unique within `consent:` only — collection namespaces are separate, so a consent arm, an intro sequence, and a treatment may all be named `default`.
- **Arms declare their own locale.** Consent runs before treatment assignment, so it can't inherit a treatment's locale — same as intro sequences. Two arms may share a locale (e.g., different jurisdictions in the same language). For single-source localized consent, see [the `consentArm` template pattern](templates.md#single-source-localized-consent).
- **Consent is study-level, not per-treatment.** It's an IRB artifact, invariant across manipulations — which is why there's no pairing field like `compatibleIntroSequences:`. Consent's only obligation to the rest of the study is negative: don't collide. Storage keys in consent arms are collision-checked against **every** intro sequence and **every** treatment; reusing a key across two arms is fine (a participant only ever sees one arm).
- **Consent steps follow the intro-step rules**: each step needs an advancement element, no `shared` prompts, no position fields (consent runs pre-assignment, for a single participant).

### The gated-submit pattern

The example above uses a separate `select: multiple` acknowledgement prompt, with a checkbox whose option text is exactly `I have read and understood the information above`. The "I consent" submit button is conditioned on that option in the same step. Element conditions re-evaluate live against in-memory responses, so the button appears as soon as the acknowledgement is selected — no extra machinery. Multi-step arms work the same way: a later consent step may reference responses from an earlier step in the same arm.

> **`exists` suits a single-choice acknowledgement** (the default for `multipleChoice`). If the acknowledgement is a `select: multiple` checkbox list, gate on `includes` with the option text instead: a box that is checked and then unchecked leaves an empty list, which still `exists`, so the button would stay available with nothing acknowledged.

**Recommended: make the consent text the acknowledgement prompt's body.** The example above keeps the consent information and the acknowledgement in two prompt files. The recommended variant folds them into one `multipleChoice` prompt whose body _is_ the full consent text and whose single option is the acknowledgement, with the submit gated on that prompt's key:

```yaml
consent:
  - name: consent-en
    locale: en
    steps:
      - name: consent
        elements:
          - type: prompt
            file: consent/en/consent_acknowledge.prompt.md # the consent text IS this prompt's body
            name: consentAcknowledgement
          - type: submitButton
            buttonText: I agree
            conditions:
              - reference: self.prompt.consentAcknowledgement
                comparator: exists
```

```markdown
---
type: multipleChoice
name: consentAcknowledgement
---

# Consent to participate

(The full consent text: purpose, procedures, risks and benefits,
confidentiality, contact details.)

---

- I have read the information above and agree to take part
```

For a complete example validated in CI, see the [annotated walkthrough](../../examples/annotated-walkthrough/README.md#consent-acknowledgement), its [consent arm](../../examples/annotated-walkthrough/walkthrough.stagebook.yaml), and its [combined consent prompt](../../examples/annotated-walkthrough/prompts/consent.prompt.md).

Two things follow from the single-prompt layout:

- **Active acknowledgement.** The option renders only alongside the text, and the button appears only once it is selected, so a reflexive click can't advance the step.
- **Provenance.** A prompt's saved record carries its body next to the response, so the exact text the participant agreed to is stored with the acknowledgement — [the responses are the record](#the-responses-are-the-record), with nothing extra to keep in sync.

This is a recommendation, not a requirement: nothing enforces it, and the two-prompt form above is equally valid. The same `exists`-versus-`includes` note applies: a single-choice acknowledgement gates on `exists`, a `select: multiple` one on `includes`.

### Consent responses are audit-only

Consent responses join the same flat key namespace as everything else and ride the normal save/export machinery — but they are a **closed scope**. Referencing a consent key from anywhere outside consent (intro, game, exit, `groupComposition`) is a validation error. Within-arm references are legal (that's the gating pattern), and consent steps can't reference later-phase data (consent runs first). If a decision downstream should depend on something a participant tells you, ask it in an intro step, not in consent.

### The responses are the record

There is no separate consent-audit artifact. The consent content is version-controlled in the study repo, the batch records which version it ran, and the saved responses carry timestamps — together, (repo version + responses + timestamps) reconstructs exactly what was shown and what was agreed to.

### Author consent in its own file, pulled in via `imports:`

Consent is a **site parameter, not part of the reproducible instrument**: a replicator at another institution must swap it, because their IRB owns and verifies that language. What stagebook makes reusable is the consent _machinery_ (localization, gating, storage, validation) — the text is meant to be swapped. So package it to be swapped cleanly:

- Keep the `consent:` arms (or the templates that generate them) in their **own file**, and pull them into the study with one `imports:` line — not inline in the treatment file. `imports:` resolves at hydration, so imported consent still gets the schema slot, per-locale arms, and every collision and audit-only check; a replicator repoints one line at their institution's consent module and touches nothing else in the study.
- **Consent modules are per-institution.** Institutions maintain their own importable modules (e.g. `imports: [@your-inst/consent-gdpr]`) carrying their jurisdiction/IRB language; a study composes those plus a study-specific addendum. Module authors should use distinctive prompt names — a collision with a study key is a design-time validation error either way.
- **Checking that the consent covers what the study does**: point an LLM at the consent text plus the treatment file and ask whether they're compatible. There is deliberately no tag/capability validator for this — natural-language review handles free-text IRB prose better than a controlled vocabulary would (see the [ADR](../decisions/2026-07-consent-debrief.md#alternatives-considered)).

## Debrief

Debrief content — the study's purpose, any dehoaxing, and (where the IRB calls for it) a "may we use your data?" withdrawal choice — is authored as the **trailing steps of [`exitSequence`](#3-exit-sequence-asynchronous-solo)**. There is no separate `debrief:` field. The host renders the exit sequence before the completion code, so the trailing exit steps are the debrief and the code stays gated behind them — a participant can't grab the completion code and leave before seeing the debrief.

The full exit order the host runs is: your `exitSequence` (whose trailing steps are the debrief) → the host's quality-control (QC) survey → the completion/return code. The completion code is the terminal "you're done" signal. Folding debrief into the exit sequence lets the QC survey measure the participant's post-debrief exit state, and drops a redundant construct that every consumer (viewer, host, validators) would otherwise carry.

Because the exit sequence is per-treatment, **per-condition debriefs are just different treatment arms** — a deception arm's exit sequence ends with a full-disclosure debrief the control arm doesn't need. For **per-participant** variation within a treatment, gate a trailing exit step with `conditions:`:

```yaml
treatments:
  - name: deception_arm
    playerCount: 2
    compatibleIntroSequences: []
    gameStages:
      - name: main_task
        duration: 300
        elements:
          - type: prompt
            file: game/task.prompt.md
          - type: submitButton
    exitSequence:
      - name: post_survey
        elements:
          - type: prompt
            file: exit/distress_check.prompt.md
            name: distress_check
          - type: submitButton
      # Trailing steps are the debrief — rendered before the completion code:
      - name: full-disclosure
        elements:
          - type: prompt
            file: exit/full_disclosure.prompt.md
          - type: submitButton
      - name: extra-support
        conditions: # per-participant: only shown to those who reported distress
          - reference: self.prompt.distress_check
            comparator: equals
            value: "Yes"
        elements:
          - type: prompt
            file: exit/support_resources.prompt.md
          - type: submitButton
            buttonText: Finish
```

The debrief steps are ordinary exit steps, so their references may read data from any earlier phase — game, an earlier exit step, or intro (intro references are subject to the [pairing rule](#pairing-treatments-with-intro-sequences), and consent keys stay off-limits per the audit-only rule). What a debrief step collects is exit-phase data like anything else in the exit sequence — nothing in an earlier phase may reference it, which would be a forward reference.

## Stages

Each game stage has:

| Field        | Type    | Required | Description                                                                       |
| ------------ | ------- | -------- | --------------------------------------------------------------------------------- |
| `name`       | string  | yes      | Identifier for logging (not shown to participants)                                |
| `duration`   | integer | yes      | Stage length in seconds (minimum 5)                                               |
| `discussion` | object  | no       | Video/text chat configuration (see [Discussions](discussions.md))                 |
| `elements`   | array   | yes      | UI elements displayed during the stage                                            |
| `notes`      | string  | no       | Researcher-facing rationale, citations, or design decisions (see [Notes](#notes)) |

Each stage in a treatment's `gameStages` must have a unique name after
[template expansion](templates.md). You can reuse a stage name in a different
treatment. Intro steps, exit steps and discussions are outside this check.

If two stages are named `feedback`, rename them to reflect their roles, for
example `feedback_practice` and `feedback_final`. For a repeated stage
template, use a name such as `feedback_${round}` and pass a distinct `round`
value in each call or broadcast row. The error lists both positions in
`gameStages`, counting from zero.

Intro and exit steps have `name` and `elements` but no `duration` (they are untimed).

## Notes

Any treatment, stage, intro/exit step, element, template, consent arm, or introSequence can carry a `notes` field. Notes are **researcher-facing metadata** — they're visible in the viewer and to authoring tools. Platforms must publish the sanitized output from Stagebook's [runtime parsing API](../engineer/integration-guide.md#treatment-hydration-pipeline) to remove notes from the study data sent to participants. Validation alone does not remove notes from the original object.

This does not make the source files private: a study file hosted at a public URL can still be read directly, including its notes and YAML comments. The same applies to prompt files: participants' browsers load each `.prompt.md` file as written, so `notes` in a prompt file's frontmatter reach them unchanged.

Use YAML's block scalar syntax (`|`) for multi-line markdown:

```yaml
- name: story_ratings
  duration: 180
  notes: |
    Adapted from the narrative engagement scale (Busselle & Bilandzic, 2009).

    We use 5 items instead of the original 12 to reduce participant fatigue.
  elements:
    - type: prompt
      file: task/story_well_told.prompt.md
```

> `notes` replaces the old `desc` field. Treatment files that still use `desc` will fail validation — rename them to `notes`.

## Positions

When players join a group, each is assigned a zero-based position index (0, 1, 2, ...). Use positions to control what each participant sees:

```yaml
elements:
  - type: prompt
    file: game/democrat_instructions.prompt.md
    showToPositions: [0]
  - type: prompt
    file: game/republican_instructions.prompt.md
    showToPositions: [1]
```

Positions are consistent for the entire treatment. Use `showToPositions` and `hideFromPositions` on elements and discussions.

## Group Composition

Optionally define requirements for who fills each position:

```yaml
treatments:
  - name: cross_partisan
    playerCount: 2
    compatibleIntroSequences: [onboarding] # the sequence that asks the partyAffiliation prompt (a 0–100 slider)
    groupComposition:
      - position: 0
        title: "Democrat"
        conditions:
          - reference: self.prompt.partyAffiliation
            comparator: isBelow
            value: 50
      - position: 1
        title: "Republican"
        conditions:
          - reference: self.prompt.partyAffiliation
            comparator: isAbove
            value: 50
```

(Reference strings start with a position selector — `self` for the participant being checked against this slot, plus `shared`, `all`, or a numeric index for other reads. See [conditions](conditions.md) for the full rules; #298 made the prefix mandatory.)

Positions must be unique and cover 0 through `playerCount - 1`.

## Media and asset references

Elements that point at media (`mediaPlayer.file`, `image.file`, `audio.file`, `prompt.file`, `mediaPlayer.captionsFile`) accept three reference forms. Pick based on who owns the asset.

### 1. Relative path — bundled with the treatment

```yaml
- type: mediaPlayer
  file: shared/training.mp4
```

The file lives in the treatment's own directory (or a sibling directory like `shared/`) and ships to the platform alongside the YAML. Use this for public, stable assets that are appropriate to commit to the repo.

### 2. Full URL — hosted at a fixed, public endpoint

```yaml
- type: mediaPlayer
  file: https://youtu.be/QC8iQqtG0hg
```

`http://` or `https://`. The browser fetches the URL directly; the platform doesn't rewrite it. Use this for CDN links, YouTube embeds, or any asset whose public URL won't change.

### 3. `asset://` — platform-provided

```yaml
- type: mediaPlayer
  # Video is sensitive and can't live in the repo. Each platform
  # supplies the URL at task time (S3 presigned URL, local file server,
  # CDN — implementation is host-specific).
  file: asset://group_recordings/session_001.mp4
```

`asset://path/to/file` means _the platform will resolve this_. Stagebook passes the URI through `getAssetURL()`, and each host (annotator, viewer, VS Code extension) implements its own resolution strategy. `asset://` references are explicitly excluded from `getReferencedAssets()` — they aren't repo files.

Use `asset://` for:

- **Sensitive media** — recordings, identifiable audio, or anything that shouldn't sit in version control.
- **Large binaries** — files that would bloat the repo or exceed git/LFS limits.
- **Host-specific storage** — an S3 bucket you own, a Box folder, a local dev server's asset directory.
- **Swappability** — swap the underlying file without editing the treatment.

### `${field}` placeholders — per-task variable media

Distinct from `asset://`: use a field when the asset _varies from task to task_.

```yaml
- type: mediaPlayer
  # Each participant gets a different recording (their partner's
  # previous-round video). Filled in from the task CSV / API call.
  file: ${partnerVideoUrl}
```

The task definition supplies the value at creation time. The value itself can be any of the three forms above (relative path, full URL, or `asset://`).

#### Previewing tasks from a task file

To see the workflow the way a particular task will, load the task file into the preview instead of typing each field by hand. In the VS Code preview or the web viewer, choose **Load parameters…**, pick the JSON task file you upload to Annotator, and choose a task. The preview runs that task's treatment with its fields filled in:

```json
[
  {
    "callerTaskId": "clip-01",
    "treatment": "clip_review",
    "fields": {
      "clipUrl": "asset://solo_recordings/session_01_listener.mp4",
      "clipStartAt": 15.82,
      "clipStopAt": 16.436,
      "transcript": "Mhm"
    },
    "targetReplications": 1
  }
]
```

- Values keep their JSON types: `15.82` is a number, `"15.82"` is text. A `startAt` given as text is reported, naming the field, rather than quietly converted.
- Only `treatment` and `fields` affect the preview. `targetReplications`, `exportPath`, and `metadata` are for deployment and are ignored.
- Annotator's `/api/v1` body (`{ "tasks": [...] }`) works too. Entries without a `callerTaskId` are listed as "Entry 1", "Entry 2", … by position.
- The preview reports a treatment the workflow doesn't define, a field the task leaves out, and a field the treatment doesn't use (Annotator rejects those on upload).
- Switching tasks starts the preview over. In VS Code, refresh re-reads the workflow, its prompts, and the task file, and keeps the task you chose. If the task's values changed, the preview starts over with them.
- Loading a task file only reads it. It doesn't change the file or create anything in Annotator.

The preview binds any JSON value, but Annotator itself currently accepts only text, numbers, and `null` as field values. See [`examples/task-parameters`](../../examples/task-parameters/) for a small workflow and task file to try.

### Choosing between the three

| Asset is the same every task? | Asset is in the repo? | Reference form |
| ----------------------------- | --------------------- | -------------- |
| yes                           | yes                   | relative path  |
| yes                           | no — public URL       | full URL       |
| yes                           | no — host storage     | `asset://…`    |
| no (varies per task)          | —                     | `${fieldName}` |

## Naming Rules

Names (for stages, elements, treatments, etc.) must be:

- 1 to 64 characters
- Letters, numbers, spaces, `_`, `-`
- May include template placeholders like `${fieldName}`

## Validating

The same validator the VS Code extension uses is available as a CLI you can run on any treatment or prompt file. It works without an `npm install` in your study repo — `npx` fetches the package on demand:

```bash
npx --package=stagebook stagebook validate study.stagebook.yaml
```

Dispatches by suffix: `.stagebook.yaml` → treatment validator, `.prompt.md` → prompt validator. Multiple files and globs both work:

```bash
npx --package=stagebook stagebook validate \
  'stagebook/**/*.stagebook.yaml' \
  'prompts/**/*.prompt.md'
```

### Flags

| Flag                       | Effect                                                              |
| -------------------------- | ------------------------------------------------------------------- |
| `--format=json`            | Machine-readable output (see schema below)                          |
| `--type=treatment\|prompt` | Required when reading from stdin (`-`)                              |
| `--no-expand`              | Skip template expansion + import resolution; checks raw syntax only |
| `--allow-empty`            | Exit 0 when a glob matches no files (default: exit 2)               |
| `-h, --help`               | Print usage                                                         |

### Exit codes

| Code | Meaning                                                                     |
| ---- | --------------------------------------------------------------------------- |
| `0`  | No errors (warnings OK, or nothing to report)                               |
| `1`  | At least one error in at least one file                                     |
| `2`  | A file couldn't be read, YAML was unparseable, or a glob matched zero files |

### JSON output schema

```json
{
  "files": [
    {
      "path": "study.stagebook.yaml",
      "diagnostics": [
        {
          "severity": "error",
          "message": "Game-stage conditions must use a cross-client position prefix…",
          "range": {
            "startLine": 353,
            "startCol": 14,
            "endLine": 353,
            "endCol": 18
          }
        }
      ]
    }
  ],
  "unreadable": [
    { "path": "missing.stagebook.yaml", "message": "could not read: ENOENT…" }
  ],
  "summary": { "errors": 1, "warnings": 0, "files": 1 }
}
```

Positions are **0-based** in JSON (LSP convention; same shape as the `Diagnostic` type exported from `stagebook/validate`). The default text output formats positions as **1-based** for editor jump-to-location.

### Pre-commit hook in study repos

If your study repo uses pre-commit hooks, add a stagebook-validate step. For [pre-commit](https://pre-commit.com):

```yaml
- repo: local
  hooks:
    - id: stagebook-validate
      name: Validate Stagebook files
      entry: npx --package=stagebook stagebook validate
      language: system
      files: '\.(stagebook\.yaml|prompt\.md)$'
      pass_filenames: true
```

### Adding the agent-facing instruction to your study repo

If your repo has a `CLAUDE.md` (or any agent-instruction file), add this block so agents validate their own work before declaring a task done:

> ## Treatment authoring
>
> After editing any `.stagebook.yaml` or `.prompt.md` file, run:
>
> ```bash
> npx --package=stagebook stagebook validate <file>
> ```
>
> Resolve all errors. For machine-readable output use `--format=json`; the JSON schema is documented [here](https://github.com/talkbench/stagebook/blob/main/docs/researcher/treatment-files.md#json-output-schema). Exit codes: `0` clean, `1` schema errors, `2` couldn't read.

Without this hook agents can edit treatment files but have no way to check their own work — the only signal that something is wrong reaches them after you open VS Code, read the Problems panel, and paste the error back.
