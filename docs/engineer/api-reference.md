# API Reference

## Schemas

All schemas use [Zod 4](https://zod.dev/) (`>=4.3.6 <5`). Use `.safeParse(data)` for validation or `.parse(data)` to throw on invalid input.

### Treatment File

| Export                  | Description                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `treatmentFileSchema`   | Top-level schema for `.stagebook.yaml` files                                             |
| `treatmentSchema`       | Single treatment (name, playerCount, compatibleIntroSequences, gameStages, exitSequence) |
| `stageSchema`           | Game stage (name, duration, elements, discussion)                                        |
| `elementSchema`         | Any element type (discriminated union on `type`)                                         |
| `promptSchema`          | Prompt element specifically                                                              |
| `discussionSchema`      | Discussion configuration                                                                 |
| `conditionSchema`       | Single condition (reference, comparator, value, position)                                |
| `conditionsSchema`      | Array of conditions                                                                      |
| `referenceSchema`       | Reference string validator (parses and validates `type.name.path`)                       |
| `introSequenceSchema`   | Intro sequence with named steps                                                          |
| `introExitStepSchema`   | Single intro or exit step                                                                |
| `consentArmSchema`      | Single consent arm (name, own locale, steps) — #481                                      |
| `consentSchema`         | Top-level `consent:` array of arms (names unique within the collection)                  |
| `templateSchema`        | Template definition (name, contentType, content)                                         |
| `templateContextSchema` | Template usage (template, fields, broadcast)                                             |

### Prompt File

| Export                                                                  | Description                                                                                                                                           |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `promptFileSchema`                                                      | Parses raw markdown → `{ metadata, body, responseItems, sliderPoints }` with full validation                                                          |
| `promptMetadataSchema`                                                  | Discriminated-union schema for the YAML frontmatter (one strict branch per `type:`)                                                                   |
| `metadataTypeSchema` / `metadataRefineSchema` / `metadataLogicalSchema` | Back-compat aliases for `promptMetadataSchema` (#243 — the parallel pre-refine pair was unified into one schema)                                      |
| `validateSliderLabels(metadata, items)`                                 | No-op shim retained for back-compat — slider points and labels share the same body lines after #243, so this check is structurally impossible to fail |

### Types

Every schema has a corresponding TypeScript type:

```typescript
import type {
  TreatmentFileType,
  TreatmentType,
  StageType,
  ElementType,
  DiscussionType,
  ConditionType,
  ConsentArmType,
  MetadataType,
  PromptFileType,
} from "stagebook";
```

## Utilities

### `compare(lhs, comparator, rhs?)`

Evaluate a comparator against one already-read value, using the expression evaluator's rules.

```typescript
import { compare, type Comparator } from "stagebook";

compare(5, "isAbove", 3); // true
compare(undefined, "doesNotEqual", "x"); // true (negation of a failed comparison)
compare(undefined, "equals", "x"); // false (Missing matches nothing)
compare("5", "isAbove", 3); // false (no numeric coercion)
compare(" YES ", "equals", "yes"); // true (normalized text equality)
compare("hello", "matches", "\\d+"); // false
```

**Returns:** `true` or `false`. Use `readReference` first for study references: it applies prompt-specific blank-answer normalization and preserves group seats. A list passed to `compare` is one value, not an implicit group quantifier.

**Comparators:** `exists`, `doesNotExist`, `equals`, `doesNotEqual`, `isAbove`, `isBelow`, `isAtLeast`, `isAtMost`, `hasLengthAtLeast`, `hasLengthAtMost`, `includes`, `doesNotInclude`, `matches`, `doesNotMatch`, `isOneOf`, `isNotOneOf`.

### `evaluateExpression(expression, options)` / `evaluateConditions(conditions, options)`

Both functions are React-free root exports. Pass an `EvaluateExpressionOptions` object with a `readReference(reference)` callback bound to a ready snapshot. It returns one value or Missing for a single position, or a seat-preserving list for `everyone`, using the [pure reference reader](#pure-reference-reads).

`evaluateExpression` returns a value or `Missing`. `evaluateConditions` returns a Boolean: only an exact `true` passes a supplied gate. An omitted (`undefined`) conditions field is unconstrained; an outer conditions array is implicit `all`. Empty arrays and null are invalid authored gates, not omissions. Use explicit `all`, `any`, `none`, or `countTrue` around an `everyone` comparator leaf.

Optional `onViolation` receives sanitized `{kind: "typeMismatch", reference, expected, actual}` diagnostics. Retain an optional `violationKeys: Set<string>` across evaluations to deduplicate them; without it, deduplication lasts for one evaluation. Wrong operand types become Missing. Snapshot-readiness failures and exceptions thrown by the host reader propagate.

### `getReferenceKeyAndPath(reference)`

Parse a DSL reference string into a storage key and nested path. The `StagebookProvider` uses this internally to convert DSL references into flat key lookups — **platforms don't need to call this for basic integration**. It remains exported for advanced tooling (e.g., state inspectors, debugging tools).

```typescript
import { getReferenceKeyAndPath } from "stagebook";

// Every reference string starts with a position selector — `self`,
// `shared`, `everyone`, or a non-negative integer seat.
// getReferenceKeyAndPath strips the position to return just the
// storage key and path; un-prefixed strings throw at parse time.

getReferenceKeyAndPath("self.qualtrics.exit.result.score");
// { referenceKey: "qualtrics_exit", path: ["result", "score"] }

getReferenceKeyAndPath("self.prompt.myQuestion");
// { referenceKey: "prompt_myQuestion", path: ["value"] }

getReferenceKeyAndPath("self.entryUrl.params.condition");
// { referenceKey: "entryUrl", path: ["params", "condition"] }
```

Supported namespaces: `submitButton`, `qualtrics`, `prompt`, `mediaPlayer`, `trackedLink`, `timeline`, `discussion`, `entryUrl`, `attributes`. (`survey` was removed with the `type: survey` element in #669; `urlParams` was renamed to `entryUrl` in #246; the `connectionInfo` / `browserInfo` / `participantInfo` bags were merged into a single flat `attributes` source in #473.) `entryUrl` references must use the `params` subpath, e.g. `self.entryUrl.params.condition` — bare `entryUrl.<key>` is rejected.

### `getNestedValueByPath(obj, path?)`

Traverse a nested object by path array.

```typescript
import { getNestedValueByPath } from "stagebook";

getNestedValueByPath({ a: { b: { c: 42 } } }, ["a", "b", "c"]); // 42
getNestedValueByPath({ a: 1 }, ["x"]); // undefined
getNestedValueByPath({ a: 1 }); // { a: 1 }
```

### `computeWatchedCoverage(ranges, options?)`

Compute distinct video seconds from closed `[start, end]` intervals. This pure
root export accepts `options: { startAt?: number; stopAt?: number; duration?: number }`
and returns `{ watchedSeconds: number; watchedFraction?: number }`.

```ts
import { computeWatchedCoverage } from "stagebook";

computeWatchedCoverage(
  [
    [0, 1],
    [3, 4],
  ],
  { duration: 4 },
);
// { watchedSeconds: 2, watchedFraction: 0.5 }
```

With known positive finite duration, the function clips to
`[startAt ?? 0, min(stopAt ?? duration, duration)]`, merges overlaps, and
preserves gaps. The end never exceeds the media duration, even if the authored
`stopAt` does. Without known positive finite duration, it returns seconds only:
an explicit `stopAt` still bounds the window, otherwise its upper bound is
open. The fraction also requires a positive window length. Inputs are not
mutated. Pass the result of
`computeWatchedRanges(events)` when reconstructing coverage from a saved log;
that walk understands `restored` boundaries. See [MediaPlayer records and
restoration](#mediaplayer-records-and-restoration) for save timing and host
integration.

### `fillTemplates({ obj, templates })`

Expand all template references in a structure.

```typescript
import { fillTemplates } from "stagebook";

const expanded = fillTemplates({
  obj: rawTreatments,
  templates: templateDefinitions,
});
```

Throws if any `${field}` placeholders remain unresolved.

Also exported: `expandTemplate`, `substituteFields`, `recursivelyFillTemplates` for lower-level control.

### `checkResponse(response, constraints?)`

Exported from the main `stagebook` entry point without a React dependency:

```ts
import { checkResponse } from "stagebook";

checkResponse("a", { required: true, minLength: 3, maxLength: 100 });
// { isValid: false, blank: false, failed: "minLength" }
```

For text and selected answers, constraints are
`{ required?: boolean; minLength?: number; maxLength?: number }`.
The result has `isValid: boolean`, `blank: boolean`, and an optional `failed`
value of `"required"`, `"minLength"`, or `"maxLength"`. Undefined, empty arrays,
and trim-empty strings are blank; `0` and `false` are not. Blank optional
answers skip length constraints. Nonblank strings use their untrimmed UTF-16
length. Prompt schemas limit length declarations to open responses.

Prompt calls this function on every player-scoped save, including dropdown
mount defaults, and adds `isValid`. Shared numeric saves include group validity;
shared nonnumeric saves omit the flag. Hosts that allowlist record fields must
retain `isValid`, and numeric `entry` and `numberFormat`.
The TextArea counter uses the same function against live text; the saved flag
can lag by one commit window. It is advisory browser state: recompute from the
answer and prompt constraints for analysis, payment and eligibility.

For numeric answers, pass raw `entry` and the numeric constraint discriminator:

```ts
checkResponse("25", {
  type: "numericResponse",
  numberFormat: { decimal: ".", grouping: "," },
  required: true,
  max: 20,
});
// { isValid: false, blank: false, failed: "max" }
```

Numeric constraints are `{ type: "numericResponse", numberFormat,
required?: boolean, min?: number, max?: number, integer?: boolean }`.
In addition to `"required"`, numeric failure codes are `"unfinished"`,
`"malformed"`, `"tooLong"`, `"tooManyDigits"`, `"integer"`, `"min"`, and `"max"`.
Blank optional entries pass; no bound or whole-number rule rounds or clamps a
parsed value. Passing a number instead of raw entry is a malformed response.

### Numeric entries and number formats

These functions and their types are exported from `stagebook` without React:

| Function                                                                | Result / behavior                                                                                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `parseNumericEntry(entry, numberFormat)`                                | `{ status: "parsed", value: number }`, or `{ status: "blank" \| "unfinished" \| "malformed" \| "tooLong" \| "tooManyDigits" }`; normalizes `-0` to `0` |
| `couldBecomeValidByAppending(entry, constraints, numberFormat)`         | Whether the entry already passes or appending allowed characters could make it pass; respects the entry and precision limits                           |
| `formatNumericPlain(value, numberFormat)`                               | Finite number as plain decimal text, without grouping or an exponent                                                                                   |
| `filterNumericInsertion({ entry, start, end, inserted }, numberFormat)` | `{ entry, selectionStart, selectionEnd, accepted, refused }`; filters a local insertion using UTF-16 selection offsets                                 |
| `numericInputMode(constraints)`                                         | `"numeric"` only with `integer: true` and `min >= 0`; otherwise `undefined` (omit the attribute)                                                       |
| `resolveNumberFormat(locale, overrides?)`                               | `{ decimal, grouping }`, with the same locale normalization, fallback, and message overrides as `resolveCatalog`                                       |

`NumberFormat` has `decimal: string` and `grouping: string`. `NumericConstraints`
has optional `required`, `min`, `max`, and `integer`. The parser accepts a trimmed
optional leading minus, Western digits, and one decimal separator with digits
after it; `.5` is valid. It rejects grouping, exponents, hex, over 100 characters,
and over 15 significant digits. The insertion filter drops unsupported inserted
characters but leaves a selection intact when nothing is accepted. Remote text
and collaborative undo bypass this filter. An over-cap shared document accepts
deletions and refuses insertions.

The bundled `en` and `he` formats use decimal `.` and grouping `,`. A host can
supply `messages: { numberFormat: { decimal: ",", grouping: "." } }`; partial
format overrides merge field by field. Each separator must be one character,
neither a digit nor `-`, and the two must differ. Decimal whitespace is rejected;
grouping may be ordinary space, U+00A0, or U+202F. Invalid formats warn and retain
the bundled pair. Parsing does not use browser `Intl`.

**Recomputing a trusted answer.** Treat the full browser record as client input.
Load metadata from the trusted prompt file, then resolve the session's format
from host configuration. The saved format is only a cross-check:

```ts
import {
  checkResponse,
  parseNumericEntry,
  promptFileSchema,
  resolveNumberFormat,
} from "stagebook";

const { metadata } = promptFileSchema.parse(promptMarkdown);
if (metadata.type !== "numericResponse" || typeof saved.entry !== "string") {
  throw new TypeError("Expected numeric metadata and a raw entry");
}
const hostFormat = resolveNumberFormat(sessionLocale, hostMessages);
const formatMismatch =
  saved.numberFormat?.decimal !== hostFormat.decimal ||
  saved.numberFormat?.grouping !== hostFormat.grouping;
const parsed = parseNumericEntry(saved.entry, hostFormat);
const recomputedValue = parsed.status === "parsed" ? parsed.value : undefined;
const verdict = checkResponse(saved.entry, {
  type: "numericResponse",
  numberFormat: hostFormat,
  required: metadata.required,
  min: metadata.min,
  max: metadata.max,
  integer: metadata.integer,
});
```

A format mismatch marks the record as suspect; it does not select the parser's
format. Use the recomputed value and verdict for analysis, eligibility, or
payment, according to the study's policy. Recompute from `entry`, not `value`:
a blank optional answer and malformed `3-4` both lack a value but have different
validity. A live shared document's saved-format pin ensures consistent display
across participants; it is not a trusted server-side format pin.

### `buildPromptRecord(input)`

Pure record construction, exported from `stagebook` without React. Prompt uses
this helper for its saves; hosts use it for a shared editor's final stage-end
snapshot. It performs no I/O and does not read a clock.

```typescript
import { buildPromptRecord } from "stagebook";

const record = buildPromptRecord({
  metadata: { type: "openResponse" },
  name: "group_notes",
  file: "prompts/group_notes.prompt.md",
  shared: true,
  body: "What did your group decide?",
  responses: [],
  value: mergedText,
  step: "discussion",
  stageTimeElapsed: 42,
});
```

Required inputs are `metadata`, `name`, `body`, and `responses`. Supply `value`
for a nonnumeric response. Numeric metadata requires raw `entry` and
`numberFormat`; the builder derives `value` itself and throws if either input
is missing. Optional inputs are `file`, `shared` (default `false`), `label`,
`debugMessages`, `pointerStats`, `fieldTiming`, `step`, and `stageTimeElapsed`. Supply the clock
and step at the commit boundary.
The result includes metadata, `name`, `file`, `shared`, `prompt` (the body),
`responses`, `value`, and `debugMessages`, plus supplied label and timing fields.
Player records include computed `isValid`; shared numeric records do too.
Supplied `pointerStats` is a sibling of `debugMessages` in solo records. Every
shared record uses empty `debugMessages` and omits `pointerStats` and `fieldTiming`; shared
nonnumeric records also omit `isValid`. `responses` should be the same display
order used by the prompt. The builder does not shuffle options.

`fieldTiming` is an optional sibling snapshot for solo `openResponse` and
`numericResponse` records only. The builder copies its flat object and omits it
for shared or other response types even when supplied. Authored metadata cannot
populate it. Omission preserves the legacy record shape; the builder reads no
clock and cannot reconstruct an earlier focus from commit-time context.

For numeric records, `entry` retains up to 1,000 raw characters and `numberFormat`
records the effective separators. Anything over the 100-character parsing cap
is already invalid, so the storage cap preserves that verdict. A parsed entry
includes a numeric `value` even when out of range; blank, unfinished, malformed,
and over-limit entries omit the property entirely. Clearing never becomes zero
or retains an earlier numeric value. Do not pass `value` as a substitute for
numeric `entry`.

See the [shared editor contract](integration-guide.md#shared-notepad) for the
callbacks that trigger browser commits and the host's final-pull example.

## Validation (`stagebook/validate`)

The `stagebook/validate` subpath exports the position-aware validators shared by the CLI, the VS Code extension, and the viewer: `validateTreatmentSource`, `validatePromptSource`, `loadAndMergeImports`, `expandAndValidateWithImports`, the `Diagnostic` type, and position-mapping helpers.

### `checkPairing(file, { introSequenceName }, treatmentNames)`

Launch-time guard for the treatment-level `compatibleIntroSequences:` declaration (#499). Hosts call it at batch launch — the point where batch config selects an intro sequence and a set of treatments.

```typescript
import { checkPairing, type Diagnostic } from "stagebook/validate";

const diagnostics: Diagnostic[] = checkPairing(
  expandedFile, // post fillTemplates / import merge
  { introSequenceName: "prolific_en" }, // or null for an intro-less launch
  ["negotiation_high_stakes", "control"],
);
```

**Returns:** `Diagnostic[]` — empty means the pairing is valid. Checks, in order:

1. The named intro sequence exists (when one is selected).
2. Every named treatment exists.
3. Every treatment **lists** the selected sequence in its `compatibleIntroSequences:` — or declares `[]` when launching without one. The declaration is a constraint, not just a data dependency: a treatment that references no intro data still may not run after a sequence it doesn't list.
4. Every reference in each treatment resolves under that specific sequence.

Expects **expanded** input (e.g. the output of `expandAndValidateWithImports` or the host's own hydration pipeline); an unresolved `${...}` placeholder in a selected treatment's declaration is reported as an error rather than guessed around. Diagnostics carry `range: null` — this is a runtime check with no source-position mapping, so hosts render messages only. Deliberately intro-only: consent arms have no pairing relationship, so there is no `consentName` parameter.

### `getRequiredServices(mergedFile, { loadPrompt })`

Host provisioning primitive (#508): walk an expanded treatment and report which external services it requires, so a host provisions exactly those and nothing more. One of the host-facing analysis family, alongside `getReferencedAssets` (→ asset mirror), `checkPairing` (→ intro pairing) and `getTreatmentDurations` (→ runtime bounds).

```typescript
import {
  getRequiredServices,
  mergeRequiredServices,
  type RequiredServicesReport,
} from "stagebook/validate";

const report: RequiredServicesReport = await getRequiredServices(
  expandedFile, // post fillTemplates / import merge
  { loadPrompt: (path) => readPromptFile(path) }, // same injection shape as loadAndMergeImports
);

// Whole-file default — provision for any arm the file could launch:
if (report.overall.coedit) spawnPairedCoeditPod();

// Or narrow to the selected launch (treatments × intro sequence — the
// same selection you pass to checkPairing — × consent arm) and provision
// precisely:
const needs = mergeRequiredServices(
  ...selectedTreatmentNames.map((t) => report.byTreatment[t]),
  report.byIntroSequence[selectedIntroSequenceName],
  report.byConsent[selectedConsentName],
);
if (needs.video) ensureDailyKeyForwarded();
if (needs.externalSurvey) requireQualtricsCreds();
```

**Returns:** `Promise<RequiredServicesReport>` — `{ overall, byTreatment, byIntroSequence, byConsent }`, where each value is a `RequiredServices` = `{ coedit, video, textChat, externalSurvey }` of booleans. `overall` is the whole-file union; `byTreatment` / `byIntroSequence` / `byConsent` are keyed by arm `name` (built with a null prototype, so a schema-valid but hostile arm name like `__proto__` stays an ordinary, enumerable key). Trigger → service mapping (walk of the expanded tree):

| Service          | Trigger                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| `coedit`         | `prompt` element, `shared: true`, referenced prompt file `type: openResponse` or `numericResponse` |
| `video`          | stage `discussion` block, `chatType: video` or `audio` (→ Daily / WebRTC)                          |
| `textChat`       | stage `discussion` block, `chatType: text`                                                         |
| `externalSurvey` | `type: qualtrics` element (prompt-module survey instruments need no external service)              |

Async because the coedit signal is **split across files**: `shared: true` lives in the treatment YAML but the `openResponse` / `numericResponse` type lives in the separate `.prompt.md`, so shared prompts' frontmatter is resolved via `loadPrompt` — the same loader-injection shape `loadAndMergeImports` uses (the host owns path resolution and I/O). `loadPrompt` is only called for prompts flagged `shared: true` (its `file:` path skipped if it still holds a `${...}` placeholder), and every referenced shared prompt is loaded at most once across all arms; loader errors propagate rather than silently under-provisioning.

Expects a **fully hydrated** tree — imports merged **and** templates expanded (`fillTemplates` run), e.g. `parseTreatmentSource(...).data` or your own hydration pipeline. A merely import-merged tree (`loadAndMergeImports().merged`) is not enough: it still carries `templates:` definitions and unsubstituted `${...}` fields. Service triggers are read only from real DSL positions (`elements:` items and a stage's `discussion:` block), so an element-shaped object sitting in an opaque config bag (e.g. a discussion layout feed's `options`) is never mistaken for an element.

**Keyed by arm.** A launch selects **(treatment set) × (one intro sequence) × (one consent arm)** — the treatment/intro axes are exactly `checkPairing`'s inputs; the top-level `consent:` collection (#481) is selected separately by `consentName`. A file that keeps pilot/control variants together can be provisioned for just the selected arms via `byTreatment` / `byIntroSequence` / `byConsent` + `mergeRequiredServices`, instead of the whole-file `overall` union (which over-provisions in the safe direction). `coedit`, `video` and `textChat` are game-stage-only, so they only ever surface under `byTreatment`; `externalSurvey` is the one need that can also come from an intro sequence or a consent arm (a Qualtrics consent/demographics step), which is why those are separate keyed axes. `overall` is a genuine whole-file walk (not merely the union of the maps), so stray or unnamed service-bearing content is still caught. `mergeRequiredServices(...services)` OR-combines any number of `RequiredServices` (skipping `undefined`, so an unknown arm key contributes nothing).

### `getTreatmentDurations(hydratedFile)`

Host bounds primitive (#585): **how long can this treatment run?** The fourth member of the host-facing analysis family. A host has bounds the design knows nothing about and must check the design against them, and nothing sums a treatment's stage durations for it unless it asks the design. Two consumers: the manager's **payment / total-participant-time estimate** (the game sum plus its own per-step estimate over the self-paced counts — a design fact, so it does not rot with the runtime), and a **per-game resource bound** — the runner creates a Daily room per game with a 24-hour `exp` (`ROOM_EXP_SECONDS` in its Daily provider). Daily's `exp` is a _join cutoff_, not a session cap: an in-progress call survives it (the runner does not set `eject_at_room_exp`), but no new connection succeeds after it, and a recovery reconnect is a new connection — so a game that outlasts the cutoff has a rejoin that fails even though the call itself would have survived (runner `VENDOR-BEHAVIOUR.md` D11/D12). Whether a design can reach that ceiling is a fact about the design, and this report is how a host learns it.

```typescript
import {
  getTreatmentDurations,
  mergeTreatmentDurations,
  type TreatmentDurationsReport,
} from "stagebook/validate";

const report: TreatmentDurationsReport = getTreatmentDurations(expandedFile);

// Narrowing looks arms up BY NAME, and an unreadable arm has no name to
// look up — so check this before trusting any narrowed merge, or a missing
// key silently merges to an all-zero, all-clear bound.
if (report.unnamedArms > 0) throw new Error("treatment is not hydrated");

// Narrow to the launch's selection (treatments × intro sequence × consent
// arm — the same selection you pass to checkPairing / getRequiredServices):
const bound = mergeTreatmentDurations(
  ...selectedTreatmentNames.map((t) => report.byTreatment[t]),
  report.byIntroSequence[selectedIntroSequenceName],
  report.byConsent[selectedConsentName],
);

// runner: size the call room to the game, plus slack, with the host's own
// cutoff as a floor so nothing regresses below what it provisions today
// (the floor is the host's constant — for the runner, its 24-hour join
// cutoff — not a fact about the DSL). Check the flag first — a non-zero
// unresolvedStages means gameSeconds is an under-count (see below).
if (bound.unresolvedStages > 0) throw new Error("treatment is not hydrated");
const roomExp =
  now + Math.max(ROOM_CUTOFF_SECONDS, bound.gameSeconds + SLACK_SECONDS);

// manager: participant time for payment estimation. The self-paced phases
// carry no duration in the DSL (see below), so the host applies its own
// per-step estimate to the counts. This consumes gameSeconds TOO, so it
// guards on the stage flag as well as the three step flags — guard every
// input the calculation actually reads.
if (
  bound.unresolvedStages +
    bound.unresolvedConsentSteps +
    bound.unresolvedIntroSteps +
    bound.unresolvedExitSteps >
  0
)
  throw new Error("treatment is not hydrated");
const participantSeconds =
  bound.gameSeconds +
  (bound.consentSteps + bound.introSteps + bound.exitSteps) * SECONDS_PER_STEP;
```

**Returns:** `TreatmentDurationsReport` — `{ overall, byTreatment, byIntroSequence, byConsent, unnamedArms }`. The first four hold a `TreatmentDurations`:

| Field                                                                     | Meaning                                                                                                                    |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `gameSeconds`                                                             | Sum of `gameStages[].duration` in scope — the number a per-game resource's lifetime must cover                             |
| `gameStages`                                                              | How many game stages are in scope                                                                                          |
| `unresolvedStages`                                                        | Game stages that contributed no seconds — **non-zero means `gameSeconds` is an under-count and the bound is unsafe**       |
| `consentSteps`                                                            | Self-paced steps in `consent[].steps`                                                                                      |
| `introSteps`                                                              | Self-paced steps in `introSequences[].introSteps`                                                                          |
| `exitSteps`                                                               | Self-paced steps in `treatments[].exitSequence` (debrief included — it's authored as the trailing exit steps, #481)        |
| `unresolvedConsentSteps` / `unresolvedIntroSteps` / `unresolvedExitSteps` | The same flag per phase — step positions whose contents couldn't be read. An absent (optional) `exitSequence:` is not one. |

**Upper bound, not a prediction.** A game stage ends early when every player submits, and a stage with `conditions:` may be skipped entirely — it still counts, because over-provisioning is the safe direction for a resource bound. Don't show these numbers to a participant as "how long this takes".

`gameSeconds` is always finite and JSON-safe: `durationSchema` sets no upper bound, so a schema-valid pair of enormous durations could otherwise sum to `Infinity` — which `JSON.stringify` hands a host as `null`, and `now + Infinity` is a nonsense expiry. Such a sum is clamped to `Number.MAX_SAFE_INTEGER` and flagged in `unresolvedStages` instead.

**Only game stages are timed.** `duration` exists on exactly one node in the DSL: a game stage. Intro, exit and consent steps are self-paced — `introExitStepSchema` has no duration field — so no honest number can be summed for them. Rather than report a structurally-zero "intro seconds" a caller would read as "the intro is instant", they're reported as **counts** and the per-step estimate is left to the host, the only layer that has one. (Element-level `displayTime` / `hideTime` / `timer.endTime` inside a self-paced step are ignored: an element that appears at `t=60` implies the step lasts _at least_ 60s, and mixing a lower bound into an upper bound yields neither.)

**Pure and synchronous** — unlike `getRequiredServices`, every duration is already in the treatment tree, so there is no loader to inject. Accepts `unknown`; a non-object yields a zero report.

**Un-hydrated input is flagged, never a silent zero.** Expects the same **hydrated** tree (imports merged **and** templates expanded) — but note that hydrated does _not_ mean fully resolved. `parseTreatmentSource` runs `fillTemplates({ allowUnresolved: true })` deliberately, so editor and preview surfaces can render a partially-authored file; its output is in-contract input here and may still carry `duration: "${stageLength}"`. That is why this **reports rather than throws** — refusing unresolved input would reject the recommended pipeline's own output — and why checking the flags is the caller's job rather than an optional nicety. The dangerous failure here is the quiet one: `altTemplateContext` wraps every arm collection, every step list and every stage, so a merely import-merged tree can hold a template _invocation_ at any of those levels — the whole collection (`treatments: {template: all_arms}`), one arm (`- template: std`), a list (`gameStages: {template: rounds}`), or a single position (`introSteps: [{template: checks}]`). A naive reader finds no durations, reports a clean zero, and lets a host compute `max(floor, 0 + slack)` — silently falling back to its own fixed constant, the stand-in for the design's number this primitive exists to replace (and pricing the game at nothing in a participant-time estimate). A `broadcast:` invocation compounds it, fanning one position out into several units. So **every position that can't be read counts as one unit and raises the `unresolved*` counter for its phase**; nothing is dropped in silence. Check the flag for the number you are about to use.

`unnamedArms` is the report-level counterpart, and a narrowing host must check it. The per-arm counters can't carry this warning: narrowing looks arms up by name, an unreadable arm has no name (`templateContextSchema` is `{ template, fields?, broadcast? }` — no `name`), so `byTreatment[selected]` is `undefined`, `mergeTreatmentDurations` skips it, and the narrowed bound comes back all-zero **and** all-clear. `overall` is unaffected — it covers every entry regardless of name — and `unnamedArms` is zero for any fully hydrated file, since every arm the schema accepts carries a `name`.

Those counters are split **per phase** rather than aggregated into one `unresolvedSteps`, for the same reason every other field is: consent, intro and exit run in _series_ for one participant, so maxing a single shared counter across them would report `1` where three phases each hid a position. Keeping every field per-phase is what makes the field-wise `max` below exact rather than approximate.

**Reads fixed positions, does not search.** Each arm collection has one shape, so this reads named fields off the arm root (`treatments[]` → `gameStages` + `exitSequence`, `introSequences[]` → `introSteps`, `consent[]` → `steps`) rather than hunting those key names through the subtree. That is load-bearing rather than stylistic: `discussion.layout.feeds[].options` is an open `z.record(z.string(), z.unknown())` bag **inside a game stage**, so an author-controlled key named `steps` there would otherwise be counted as consent steps. Reading fixed positions makes that structurally impossible — as it does for a `duration` in a config bag, a `mediaPlayer`'s `stepDuration`, or a `timer`'s `endTime` — and drops the tree recursion (and its stack-depth ceiling) with it.

**Keyed by arm, and merged with `max`.** `mergeTreatmentDurations(...durations)` takes the field-wise **maximum** (skipping `undefined`; no arguments yields zeros) — max rather than sum because a launch's arms are alternatives a participant is assigned between, not phases they run in series. That stays correct across phases only because each phase is its own field: a consent arm contributes `consentSteps` and nothing else, so maxing them together never lets one phase mask another. For the same reason `overall` is the field-wise max over every arm in the file (including unnamed ones the keyed maps drop), **not** the whole-file union `getRequiredServices.overall` is — summing two arms' game stages would describe a session nobody runs and inflate the bound by a factor of the arm count.

Two caveats for hosts, both shared with `getRequiredServices`: an unknown arm name merges as `undefined` (contributing nothing), which is indistinguishable from a real arm with no game stages — assert the key exists before merging if you need to tell those apart. And the keyed maps are built with a null prototype so a schema-valid but hostile arm name like `__proto__` stays an ordinary enumerable key; copying one with `Object.assign({}, map)` re-introduces the hazard (use `{...map}` or a JSON round-trip instead).

## React Components

### StagebookProvider

```tsx
import { StagebookProvider, type StagebookContext } from "stagebook/components";

<StagebookProvider value={context}>{children}</StagebookProvider>;
```

### Group-recording audio

The main `stagebook` entry exports `ChannelMappingEntry`, `ChannelLayoutDiagnostic`,
`ChannelLayoutError`, `ChannelProbeResult`, and
`checkChannelLayout({ mapping, probe? }): ChannelLayoutDiagnostic[]`.
Omit `probe` for server-side mapping validation; include it to check session
calibration as well. An empty array means the supplied layout is valid.

`StagebookContext.getChannelMapping?(file)` supplies the sidecar mapping for an
authored media file. Hosts must accept both group recording formats. Read
`sidecar.metadata.audio_channel_mapping` first (`compose_group` 4.0.0 and later),
then fall back to `sidecar.audio_channel_mapping` (3.x). Refuse the recording
if neither location supplies a mapping or the selected mapping is invalid.

`channelProbe?` supplies this session's calibration result.
The player uses these to order and label participant tracks and save group
Timeline selections by `position`. Ordinary media retains `track` row numbers.
See the [integration contract](integration-guide.md#supplying-participant-tracks-release-b)
for validation, refusal, restoration and rollout requirements.

`stagebook/audio-probe` exports `probeChannelOrder()`, which measures channel
order through playback and must start in a user gesture, and
`checkMultichannelDecode()`, which checks without a gesture that the browser
can decode multichannel Opus at all and reports no order. See the
[decode check](integration-guide.md#decode-check-capability-without-a-click).

### Pure reference reads

```ts
import { readReference, Missing } from "stagebook";

const answer = readReference("self.prompt.answer", get, {
  position,
  playerCount,
});
if (answer !== Missing) {
  // Use the present value after checking the type required by your consumer.
}
```

`readReference` is React-free. It accepts a dotted or structured reference, a host getter returning `[record]` or `[]`, and the snapshot's current position/roster size. A single-position read returns one value or Missing; `everyone.` returns one entry per seat, retaining Missing entries. An unknown roster cannot be supplied as an empty list. See the [host contract and breaking migration](platform-requirements.md#breaking-reference-read-migration-757).

### Hooks

| Hook                          | Returns                                                                         | Requires Provider |
| ----------------------------- | ------------------------------------------------------------------------------- | ----------------- |
| `useStagebookContext()`       | Host context plus bound `readReference`, `violationKeys`, and resolved messages | yes               |
| `useReadReference(reference)` | `unknown` (scalar, Missing, or seat list)                                       | yes               |
| `useSave()`                   | `save` function                                                                 | yes               |
| `useElapsedTime()`            | `number` (seconds)                                                              | yes               |
| `useTextContent(path)`        | `{ data, isLoading, error }`                                                    | yes               |

### Stage

```tsx
import { Stage, type StageConfig } from "stagebook/components";

<Stage stage={stageConfig} onSubmit={handleSubmit} scrollMode="host" />;
```

Requires StagebookProvider. Renders a complete stage: lays out elements with conditional rendering (time, position, conditions), handles two-column layout when a discussion is present, and shows a waiting message after submission. **This is the primary rendering API** — prefer `Stage` over manually rendering `Element` components.

`StageConfig` has: `name` (string), `duration?` (number), `elements` (ElementConfig[]), `discussion?` (DiscussionType), and `conditions?` (an expression or implicit-`all` array).

`scrollMode?: "internal" | "host"` (default `"internal"`) — controls who owns the scroll container around Stage's elements. `internal` keeps the existing `overflow: auto` wrapper + internal `<ScrollIndicator>`; `host` drops both, lets content flow naturally, and lets you mount your own scroll container with the publicly exported `useScrollAwareness` + `<ScrollIndicator>`. See [Page Chrome and Scroll Model](./integration-guide.md#page-chrome-and-scroll-model) in the integration guide for the host-mode setup pattern.

### Scroll Awareness

```tsx
import { useScrollAwareness, ScrollIndicator } from "stagebook/components";

const scrollRef = useRef<HTMLElement>(null);
const { showIndicator, dismissIndicator } = useScrollAwareness(scrollRef, {
  resetKey: stageId,
});

return (
  <main ref={scrollRef} style={{ overflow: "auto" }}>
    {/* … your stage … */}
    <ScrollIndicator visible={showIndicator} />
  </main>
);
```

`useScrollAwareness(containerRef, { threshold?, resetKey? })` watches the container for new content appearing below the viewport. If the user has scrolled and is near the bottom (within `threshold` px, default 120), it auto-"peeks" the new content into view; otherwise it sets `showIndicator` to `true` and clears it when the user scrolls to the bottom. Pointer, keyboard, touch, wheel, focus, and external scroll changes interrupt the animation; remaining content can still be indicated.

`resetKey` is an optional string or number identifying the current stage instance. A new key cancels pending work, immediately returns the container to the top, and clears the previous stage's scroll engagement. Keep it stable across response updates. Without a key, the hook leaves navigation positioning to the host. In internal scroll mode, `Stage` supplies `StagebookContext.stageId`, falling back to `stage.name`; hosts that reuse stage names should supply a distinct `stageId` for each instance.

`<ScrollIndicator visible>` is a `position: sticky; bottom: 0` chevron that pulses to draw attention. It auto-renders nothing when `visible` is false, so you can leave it mounted unconditionally.

These are the primitives Stage's `internal` mode uses internally; in `host` mode you mount them yourself against your own scroll container.

### Element Router

```tsx
import { Element, type ElementConfig } from "stagebook/components";

<Element element={elementConfig} onSubmit={handleSubmit} stageDuration={300} />;
```

Requires StagebookProvider. Dispatches to the appropriate element component based on `element.type`. Use this for lower-level control when `Stage` doesn't fit your needs.

### Error callout (standalone)

```tsx
import { ErrorCallout, type ErrorCalloutProps } from "stagebook/components";

<ErrorCallout
  title="This question couldn't load"
  details="The prompt file could not be loaded."
>
  Please contact the study team for help.
</ErrorCallout>;
```

Mount `ErrorCallout` when a failure occurs. It renders `role="alert"`, a
circle-alert icon, and a soft danger callout. `children` supplies the
explanation; `title` and plain-text `details` are optional. Details start
collapsed behind a keyboard-accessible disclosure with a 44px minimum row
height. Only pass diagnostics suitable for participant access, never secrets
or crash payloads. Omitting details omits the disclosure entirely.

No provider or stylesheet is required. A surrounding `StagebookProvider`
supplies the locale/direction and `errorTechnicalDetails` label; standalone
usage defaults to English/LTR. `dir`, `id`, and `data-testid` are optional.
The colors use `--stagebook-danger`, `--stagebook-danger-bg`, and
`--stagebook-danger-border` (all have inline defaults).

Stagebook uses it for prompt load/parse errors, invalid media URLs, and the
friendly element crash fallback. It is not a character counter or field
validation component.

### Form Components (standalone)

Required controls support `ariaRequired?: boolean` on `TextArea`, `NumericInput`,
`RadioGroup`, and `Select`; this forwards `aria-required` without native submit blocking.
`RadioGroup` and `CheckboxGroup` accept `ariaLabelledBy?: string`, and
`CheckboxGroup` accepts `ariaDescribedBy?: string` to associate its required
marker because role `group` does not support `aria-required`. Prompt sets these
associations and the localized `promptRequired` marker automatically.
`RadioGroup` and `CheckboxGroup` also accept `flush?: boolean`, which drops the
top margin and start indent that set the options under a question; Prompt sets
it for `body: none` prompts.

| Component       | Key Props                                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button`        | `onClick`, `children`, `primary?`, `disabled?`, `icon?`, `aria-label?` (required with `icon`), `title?`                                                                    |
| `Separator`     | `style?` (`"thin"`, `"regular"`, `"thick"`)                                                                                                                                |
| `RadioGroup`    | `options`, `value`, `onChange`, `label?`, `layout?`, `flush?`                                                                                                              |
| `CheckboxGroup` | `options`, `value`, `onChange`, `label?`, `layout?`, `flush?`                                                                                                              |
| `Select`        | `options`, `value`, `onChange`, `label?`, `placeholder?`, `disabled?`                                                                                                      |
| `TextArea`      | `value`, `onChange`, `rows?`, `minLength?`, `maxLength?`, `showCharacterCount?`, `onDebugMessage?`, `onTypingSnapshot?`, `onFieldTimingSnapshot?`, `getElapsedTime?`                                                    |
| `NumericInput`  | `entry?`, `numberFormat?`, `nextEditNumberFormat?`, `constraints?`, `prefix?`, `suffix?`, `onChange?`, `onDebugMessage?`, `onTypingSnapshot?`, `onFieldTimingSnapshot?`, `getElapsedTime?`, `ariaLabel?`, `ariaLabelledBy?`, `ariaRequired?` |
| `Slider`        | `min`, `max`, `interval`, `value?`, `onChange`, `labelPts?` (parallel to `labels?`, sourced from `promptFileSchema.parse(...).sliderPoints` after #243), `labels?`         |
| `ListSorter`    | `items`, `onChange`                                                                                                                                                        |
| `Markdown`      | `text`, `resolveURL?`                                                                                                                                                      |

**Native control themes.** Select, TextArea and Slider pin `color-scheme: light` on their native controls, including when `stagebook/styles` is omitted or a parent advertises a dark scheme. Forced-colors accessibility settings remain available. Select’s disclosure arrow uses `--stagebook-select-chevron` (`#6b7280`), independently of its text and border. The native select still owns keyboard and pointer interaction.

**Color hierarchy.** `--stagebook-text-muted` defaults to `#626977` for secondary labels, hints and counters. Unchecked radio/checkbox outlines use `--stagebook-choice-border` (`#858c99`), independently of the lighter `--stagebook-border` (`#d1d5db`) on fields and secondary buttons. `--stagebook-slider-tick` (`#6b7280`) colors both tick levels: major ticks are opaque and 16px high; minor ticks are 6px high at 0.7 opacity. Timeline ruler timestamps use `--stagebook-timeline-ruler-text` (`#737373`). These specific tokens replace those parts’ previous use of general border, muted-text or decoration tokens; set them explicitly when adapting a host theme. The normal timer fill uses `--stagebook-timer-fill`, defaulting to `--stagebook-primary`. See the [contrast hierarchy decision](../decisions/2026-09-contrast-hierarchy.md) for the approved defaults, including the deliberately light field border and the decorative minor ticks.

**Loading indicator.** `Loading` normally spins. With `prefers-reduced-motion: reduce`, it shows a static indicator and the localized loading label. Its accessible name uses the same message in both modes; the visible text is not announced a second time.

**`data-testid` placement.** Single-element controls (`Button`, `Select`) put the caller's `data-testid` on the interactive element itself, so `getByTestId(…)` can be driven directly — Playwright's `selectOption()` requires a real `<select>` and `inputValue()` a form control, so both throw on a wrapper `<div>`. Composite controls (`RadioGroup`, `CheckboxGroup`) put theirs on the group wrapper, since there is no single element to name, and tag inner parts with their own testids (`option`). `Slider` takes no caller testid at all — it exposes fixed ones (`slider` on the wrapper, plus `slider-track`, `slider-thumb`, `slider-value-badge`).

**Icon-only buttons.** `<Button icon aria-label="Refresh devices">` renders a square target with the same variants, tokens, focus halo and disabled treatment as the text button. Its box is a `Select`'s — line-height, padding and border, floored by `--stagebook-row-min-height` — so the two are the same height in a row and stay so when a host raises the token; when using a `label`, align the row to the control below it. `aria-label` is required: an icon has no text to name the button by (WCAG 4.1.2), so omitting it is a type error, and a `console.error` at runtime for JS consumers (an empty or whitespace-only string counts as missing). `title` is forwarded as the native tooltip and may repeat the label; it is never the name — a browser would fall back to it, but touch and screen-reader users don't get it — and disabled buttons retain pointer hit-testing so the browser can show it on hover. Native `disabled` semantics still prevent activation and keyboard focus, while hover/pressed fills apply only to enabled buttons. Mark the glyph `aria-hidden` so the name is the label alone, and draw it in `currentColor` so it inherits the variant's text colour, which clears 3:1 on both fills (WCAG 1.4.11). Both attributes are forwarded verbatim on every `Button`, so a text button with neither prop renders neither; an `aria-label` on a text button must contain its visible text (WCAG 2.5.3).

`ButtonProps` is a union of `TextButtonProps` and `IconButtonProps` (both exported). To type a wrapper, intersect or rest-destructure — `type MyProps = ButtonProps & { … }` — rather than `extends ButtonProps` (an interface can't extend a union) or `Omit<ButtonProps, …>` (which collapses the union and loses the `icon` ⇒ `aria-label` requirement).

**Row target size.** `--stagebook-row-min-height` defaults to `2.75rem` (44 px at a 16 px root size). It measures the total target height, including padding and borders, for radio/checkbox rows, Select triggers and customizable picker rows, and icon buttons. Wrapped labels may grow taller. ListSorter retains its existing 54 px minimum, while honoring larger shared-token values. Hosts that set this token should supply the desired total minimum; padding is no longer added on top. See the [row target size decision](../decisions/2026-09-row-target-size.md).

**`Select` spacing.** The standalone component adds no outer margin; its host owns spacing through the surrounding layout. The optional built-in `label` keeps its 0.5rem gap above the control. Dropdown study prompts preserve their existing 1rem gap below the prompt body.

**`Select disabled`.** Forwarded to the `<select>`; the control keeps rendering (options and placeholder included) but can't take focus or open, and its label takes the muted colour. An empty picker — `options={[]}` plus a `placeholder` carrying the state message — is otherwise an enabled control with nothing selectable; `disabled` is what makes it read as waiting.

**`Select` picker.** The options list is opted into the customizable select (`appearance: base-select`, #627). On engines that have it — Chrome and Edge 135+, Safari 27 — the picker is a top-layer popover in the page: anchored under the trigger, pinned to its width (long labels wrap into taller rows; the trigger itself stays one line), and painted with the same tokens as the rest of the control (`--stagebook-surface`, `--stagebook-border`, `--stagebook-text`, `--stagebook-hover-bg` on the hovered row, `--stagebook-primary` for the checked row's mark, `--stagebook-row-min-height` for row height, and an inset `--stagebook-focus-ring` on the row the keyboard walks to). The engine may flip it above the trigger when there is no room below (Chromium does; WebKit not dependably). It also no longer opens the OS's own picker on Android or iOS. The keyboard model, roles and names are still the native `<select>`'s: Space or an arrow key opens, arrows walk the rows without changing the value, Enter or a click commits, Escape closes and returns focus. One engine difference worth knowing when a `placeholder` is set: Chromium opens with the first _enabled_ row focused, so Space then Enter commits that row, while WebKit focuses the placeholder row and commits nothing. Engines without it (Firefox, until it ships) ignore the value and keep the native popup, so the trigger is identical on both paths and only the popup differs. `color-scheme: light` is pinned on the `<select>` itself as well as at `:root`, so a host that never loads `stagebook/styles` still gets a light popup where the OS draws one.

**`TextArea` and `NumericInput` typing stats.** `onDebugMessage` receives a `TypingStats` object on every real blur and a `PasteAttempt` for every blocked paste/drop. The optional `onTypingSnapshot(stats)` callback receives current cumulative statistics immediately before each existing `onChange`, including quiet-period, maximum-wait, blur, and drop commits. On blur, the debug message precedes the snapshot and response. Sampling does not count a blur or close the current focus interval. `Prompt` uses these snapshots for solo open and numeric responses, replacing the provisional snapshot until real blur finalizes it, while preserving earlier blur summaries and paste events. Standalone `TextArea.onChange(value)`, `NumericInput.onChange(entry, numberFormat)`, and `onDebugMessage` retain their existing contracts.

Snapshots add no saves or timers. Unmount still cancels pending work without flushing. During continued editing, text and statistics share the same checkpoint boundaries; idle focus time, cursor activity, and paste attempts after the last save can remain unsaved longer than five seconds. `TypingStats` counters accumulate for the component's lifetime, so use the last summary rather than adding entries together. Its timings are wall-clock, so they include time spent outside the field; only `focusedDurationMs` excludes that time. A remount resets the counters and subsequent saves replace the old history. See the [field-by-field definitions](../researcher/prompts.md#typing-statistics).

`totalKeystrokes`, `editingKeyCount` and the existing keystroke timings still come from `keydown`, and a key counts toward them only when `e.key` is a single character, Enter, Tab, Backspace or Delete (cursor keys go to `arrowKeyCount` instead). Input that reaches the field without such a keydown is invisible to them: Android virtual keyboards (`key: "Unidentified"`, keyCode 229, often Backspace too), IME composition in Chrome and Firefox (`"Process"`), dictation, and autocomplete insertions. Safari reports the underlying key during composition, so there IME presses count as raw keys rather than characters. On the missed paths `totalKeystrokes` and `editingKeyCount` undercount. The interval statistics, `firstKeystrokeDelayMs` and `totalTypingTimeMs` are distorted, because missed keys merge intervals and shift the first and last timestamps, or they come out `0`/`null`. These existing measurements remain unchanged (#692).

**Additive native-input statistics (#824).** Native DOM listeners observe `beforeinput`, `input`, composition, copy, and cut events independently of React's change detection. `beforeinput` supplies pre-edit context and counts attempted changes; only observed `input` events contribute to input-event and character totals. The new fields are optional in the exported `TypingStats` type for compatibility with older host code and records, but current controls populate all of them. Missing fields in older records must not be treated as observed zeroes.

| Fields | Contract |
| --- | --- |
| `beforeInputEventCount`, `inputEventCount` | Counts of the respective native events, never a combined count. Canceled attempts can produce only `beforeinput`. |
| `inputTypeCounts`, `charsInsertedByInputType` | Sparse maps of event counts and inserted UTF-16 units, keyed by a finite input-type allowlist; unknown/missing types use `other`. Missing buckets mean zero within an available map. Arbitrary browser strings never become new keys. |
| `charsInsertedTotal`, `charsDeletedTotal` | Gross UTF-16 insertion/removal footprints from observed native-input value changes before validation/filtering. Pre-edit selection identifies consistent replacements; otherwise a minimal contiguous value diff estimates them. These totals are not accepted answer length. |
| `maxSingleInsertionChars`, `largeInsertionCount` | Largest event insertion (`0` with none) and number of events inserting at least 20 UTF-16 units. |
| `largeInsertions` | First 10 large-insertion records. Each has `chars`, normalized `inputType`, `isTrusted`, `isComposing`, wall-clock `timestamp`, nullable `msSinceFirstFocus`/`msSinceLastFocus`/`msSinceLastKeydown`, and `precededByKeydown` (keydown gap at most 50 ms). |
| `untrustedInputEventCount`, `inputWithoutKeydownCount` | Input events with `isTrusted === false`, and events without any field keydown in the preceding 50 ms. The key correlation includes keys excluded from `totalKeystrokes`. |
| `inputEventsWithoutBeforeInput`, `inputEventsWithoutData`, `inputDiffFallbackCount` | Input events missing usable pre-edit context, lacking an input text payload, or measured by value-diff fallback. These overlap and indicate observation limits, not invalid input. |
| `firstInputDelayMs`, `totalInputTimeMs` | First-focus-to-first-input delay (`null` without input or prior focus), and first-to-last-input duration (`null` with fewer than two events). Pauses and time away are included. |
| `unidentifiedKeyCount`, `processKeyCount` | `Unidentified` keydowns (also key code 229 outside composition, counted once) and `Process` keydowns. |
| `compositionCount` | Completed observed composition start/end pairs, including cancellation; unfinished pairs are excluded. |
| `shortcutKeyCount` | Ctrl/Meta-modified keydowns included in the legacy `totalKeystrokes`; excludes modifier-only and cursor keys, so this is a subset of that total. |
| `copyCount`, `cutCount` | Observed field copy/cut events. Neither clipboard contents nor inserted text is persisted in telemetry. |

Snapshots copy the maps and sample records, so later activity cannot mutate a snapshot already handed to a host. The allowlist and ten-sample cap bound each added snapshot, not the entire history: earlier completed blur summaries still retain cumulative samples.

The native input observer runs before control validation. It can see text later rejected by `TextArea` or filtered by `NumericInput`. Conversely, a numeric `beforeinput` handler can cancel an insertion and apply an allowed subset without a native `input`; that attempt increments `beforeInputEventCount` but not character totals. Restored host values do not count as input. The fallback diff can undercount replacements of identical text when pre-edit context is missing. IME provisional replacements contribute gross edits, not counts of committed composition characters.

Browser event types and payload availability differ; dictation may use `insertText` or `insertReplacementText` rather than a distinct `insertFromDictation`. Trusted events can come from browser automation, while dictation, IME, switch access, and AAC can produce input without keydowns. These fields describe observation and must not be treated as a bot verdict. See [researcher interpretation guidance](../researcher/prompts.md#input-event-statistics).

**First-focus timing (#831).** `TextArea` and `NumericInput` accept optional
`getElapsedTime?: () => number` and
`onFieldTimingSnapshot?: (timing: FieldTiming) => void` props. `FieldTiming` is
exported from both `stagebook` and `stagebook/components`:

```typescript
interface FieldTiming {
  version: 1;
  firstFocusDelayMs: number | null;
  firstFocusStageTimeElapsed: number | null;
}
```

The callback receives a fresh snapshot immediately before each existing
`onChange`, including quiet-period, maximum-wait, blur, and drop commits.
`Prompt` attaches it to solo text/numeric records. No snapshot callback or save
is triggered by mount or focus, and no new timers or unmount flushes are added.

The delay uses `performance.now()` from the layout mount baseline to the first
observed focus. The host clock is read once at that focus, in seconds, never at
a later snapshot or save. Both fields are `null` before focus; an unavailable,
negative, nonfinite, or throwing host clock leaves only the stage marker `null`.
Focus before the mount baseline is established leaves the delay `null`.
Refocusing and callback changes preserve the first observation; an actual
control remount, including a new prompt/stage identity, resets it.

Host stage-clock jumps or fallbacks do not affect the local delay. Existing
typing durations, epoch-based pointer focus timestamps, and first-input
measurements are unchanged. Mounting does not establish visibility or attention,
and observed programmatic or assistive focus counts. See the
[record example and interpretation limits](../researcher/prompts.md#first-focus-timing).

**Pointer and focus snapshots (#827).** `Button`, `RadioGroup`, `CheckboxGroup`,
`TextArea`, and `NumericInput` accept an optional
`onPointerSnapshot(stats: PointerStats)` callback. Providing the callback enables
collection; without it, no pointer-telemetry listeners or geometry reads run.
It receives an initial zero snapshot and independent snapshots of local
observations; calling it is not a
response commit and does not perform host I/O. Hosts using these standalone
controls should retain the
latest snapshot and attach it to their existing saves. `Prompt` does this for
solo text, numeric, radio, and checkbox responses, and `SubmitButton` includes
`pointerStats` in its existing `submitButton_<name>` record.

Counts accumulate per component mount; the first 20 clicks and first 20 field
focuses are sampled, with fixed-vocabulary count maps. Remount resets them.
Removing the callback pauses collection and discards pending event provenance;
adding it again publishes the retained counts and samples, then resumes
collection. Replacing one callback with another does not restart the observer.
Geometry is read only for samples that can still be retained: pointerdown
geometry for field-focus samples, and click-time geometry for click samples.
Once the relevant cap is reached, counts continue without those layout reads.
Native observations precede the corresponding existing answer/submit callback
so its snapshot includes the current interaction. Label-forwarded activation is
not counted as another physical click. Pointer snapshots replace the previous
snapshot and are separate from the historical typing `debugMessages` list.
No extra timers, saves, or teardown flushes are introduced, and existing
`mouseClickCount` is unchanged. A click without an answer change or a focus-only
visit may never be saved.

Geometry uses unrounded normalized coordinates and CSS-pixel dimensions of the
stable control/label box, with an additional input-relative position for choice
labels. Missing pointer evidence produces no coordinates. The viewport-clipped,
floored center is a comparison reference, not an automation verdict. See the
[sample fields, focus definitions, and interpretation limits](../researcher/prompts.md#pointer-and-focus-statistics).
Trusted touch sequences retain their `touch` type when a browser emits a
compatibility mouse click with a different pointer ID; this match also requires
the same control and release coordinates within one CSS pixel and one second.

### Display Components (standalone)

| Component          | Key Props                                                                                                                                                                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WaveformTimeline` | `label`, `peaks` (one channel of interleaved min/max `Float32Array`, or `null`), `peaksVersion?` (bump when mutating in place), `duration`, `currentTime` (`null` hides the playhead), `height?` (total box height, default 48). Read-only waveform track with a playhead; no internal animation, the host drives `currentTime`. |

Peaks helpers exported alongside it: `createPeaksArrays(channelCount, bucketCount)` allocates sentinel-filled arrays for incremental capture (take `[0]` for a single-channel `WaveformTimeline`); `peaksFromSamples(channels, bucketCount)` folds decoded `AudioBuffer` channel data (all channels merged, clamped to ±1) into one array; `computeBucketCount(duration, bucketsPerSecond)` and `MAX_BUCKETS` bound the allocation.

### Element Components (pure props)

| Component       | Key Props                                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Prompt`        | `metadata`, `body`, `responseItems`, `name`, `save`, `value`, `entry?`, `numberFormat?`, `step?`, `getElapsedTime?`, `stageId?`                     |
| `Display`       | `reference`, `values`, `position?`                                                                                                                  |
| `SubmitButton`  | `onSubmit`, `name`, `save`, `getElapsedTime`, `buttonText?`                                                                                         |
| `AudioElement`  | `src`                                                                                                                                               |
| `ImageElement`  | `src`, `width?`                                                                                                                                     |
| `KitchenTimer`  | `startTime`, `endTime`, `getElapsedTime`, `warnTimeRemaining?`                                                                                      |
| `TrackedLink`   | `name`, `url`, `displayText`, `save`, `getElapsedTime`, `progressLabel`, `resolvedParams?`                                                          |
| `TrainingVideo` | `url`, `getElapsedTime`, `onComplete`                                                                                                               |
| `MediaPlayer`   | `name`, `url`, `save`, `getElapsedTime`, `initialRecord?`, `sourceId?`, `startAt?`, `stopAt?`, `playback?`, `autoplay?`, `controls?`, `onComplete?` |
| `Qualtrics`     | `url`, `resolvedParams?`, `stableParticipantId?`, `sampleId?`, `onContractViolation?`, `save`, `onComplete`                                         |

`Display.values` remains an array of display entries. Wrap a single-position
`readReference` result in `[value]`, including when that participant's answer is
itself a list. Pass an `everyone` result as its seat list without filtering or
flattening it. Missing entries render empty, with a newline between seats.
`Element` handles this conversion when rendering a `display` element.

For a directly rendered `Prompt`, pass `step` and `getElapsedTime` to include
commit-time context in its records. When reusing it across stages, pass the
host's `stageId`; changes cancel pending work from the old prompt lifetime.
Without `stageId`, `step` supplies that stage identity. `Element` forwards
these values from the provider. The identity is not an extra record field.
For numeric restoration, pass saved raw `entry` and saved `numberFormat` rather
than reconstructing the field from `value`; this preserves leading zeros and
unfinished text. Direct numeric callers still pass `value={undefined}` when
there is no parsed value; `value` remains a required Prompt prop. `Element`
forwards the stored value, entry, and format. It reuses a saved format only when
the complete pair satisfies the catalog separator rules; malformed pairs fall
back to the active catalog, including host overrides.

#### MediaPlayer records and restoration

`MediaPlayer.initialRecord` seeds the playback log once for the mounted media
source. `Element` supplies the participant's saved `mediaPlayer_<name>` record
automatically. Direct component consumers pass the saved record themselves.
The record must match the player's name, source, and clip bounds. `sourceId?`
is a stable source identity saved on the record. `Element` sets it to the
authored `file` path or asset URI, allowing `getAssetURL` to rotate signed
playback URLs without losing the log. When the player and record both have
`sourceId`, those identities must match; when either lacks it, the media URLs
must match instead. Legacy records therefore restore only while their URL
still matches. Direct callers can supply `sourceId` themselves. A record for
another source or window does not seed this log. Host data must be restored
before mounting. Subsequent prop updates are not a mechanism for replacing a
running log or merging another client's history.

The first subsequent playback-event save appends a `restored` marker before
the new event. In the range walk, that marker discards a pending open interval
from the previous mount; it does not close it at the new playhead position.
Earlier closed ranges and `firstPlay` / `firstEnd` are preserved. Mounting
alone causes no save. Reloading the same source's URL or recreating its
YouTube backend also starts a new segment at the next event. The log is
restored independently of transport:
`lastVideoTime` does not become a resume position, and `startAt`,
`syncToStageTime`, and `autoplay` retain their behavior. `playback: once`
continues to restrict one mounted player/source, not attempts across reloads.

`mediaPlayerRecordSchema` and `VideoPlaybackRecord` are root `stagebook`
exports. Records support optional `duration`, `watchedSeconds`, and
`watchedFraction` fields so older saved data remains readable. The current
player computes coverage on each existing event save, without extra progress
saves: distinct closed ranges in video seconds, clipped to
`[startAt ?? 0, min(stopAt ?? duration, duration)]` when duration is known and
positive. `duration` is included only when finite;
`watchedFraction` additionally needs positive duration and positive window
length. Unknown-duration media can have seconds without a fraction: an
explicit `stopAt` bounds those seconds, otherwise only the lower bound applies.
`watchedRanges` remains the raw merged log-derived intervals, including any
out-of-window playback. Preserve the `restored` event when persisting or
exporting logs so downstream reconstruction does not bridge mount boundaries.

Hosts must not treat the fraction as a live playback ticker: uninterrupted
playback contributes only when a closing event is saved. No implicit endpoint
or gap tolerance is applied. See [saved data](../researcher/elements.md#saved-data)
for record examples and [the ADR](../decisions/2026-10-media-coverage-restore.md)
for the first-slice scope of #719 and media-player portion of #728.

**Audio and page-state telemetry (#825).** New `play` events include `muted`
and normalized `volume` (`0`–`1`), with null for unavailable backend readings.
Historical events may omit these fields. Play and `volumechange` events include
`channelMuted?: boolean[]` once the player's channel graph is initialized, in
the channel-index order used by `PlaybackHandle.isChannelMuted` and Timeline.

Volume gestures settle after 500 ms of quiet, then remain queued in memory.
An observed change can also reflect newly available channel state when the
graph initializes; `volumechange` does not imply a manual participant action.
Existing playback saves also drain a pending gesture before its settle timer
fires. `fullscreenchange` carries a `fullscreen` boolean; native media can also
report `enterpictureinpicture` and `leavepictureinpicture`. These events do not
invoke `save`. The next existing transport-event save batches them with its
normal record; it still determines `lastVideoTime` and playback milestones.
Each of these four new event kinds retains its first 50 observations across
the restored log; further observations increment `mediaStateEventsDropped`.
Transport-event retention is unchanged.

`hiddenPlaybackSeconds`, `unfocusedPlaybackSeconds`, and
`visibilityChangesDuringPlayback` accumulate locally and ride on existing
saves. The durations are overlapping wall-clock intervals, measured with
`performance.now()` while actual playback is reported; they are independent
of playback rate and unique media coverage. HTML `playing` and YouTube PLAYING
start an interval; waiting/buffering, seeking, pause/end/error, and backend
replacement stop it. Buffered native seek completion can resume an interval
when playback was observed before the seek and the media is still ready,
unpaused, and not ended; this covers WebKit's lack of a new `playing` event
after some seeks. `play` retains its earlier request/start semantics.
Page state is read through `document.visibilityState` and `document.hasFocus()`.
Matching restore preserves valid totals without inferring downtime playback;
source replacement resets the measurement.
Missing totals in older records mean prior history was unmeasured, not that
hidden or unfocused playback was observed to be zero.

YouTube audio readings use the existing 250 ms poll, without adding a polling
loop. Its internal presentation-mode events may be inaccessible through the
cross-origin iframe. No new host saves or teardown flushes are introduced, so
an unsaved state-only tail can disappear on paused removal. Browser state is
descriptive and cannot establish device audibility, actual visibility, or
attention. See [measurement definitions and limits](../researcher/elements.md#audio-and-page-state-observations)
and the [implementation decision](../decisions/2026-11-media-state-telemetry.md).

### Render Slots (platform-provided)

| Slot                          | Config                                                                                  | When Used                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `renderDiscussion`            | Full `DiscussionType` config                                                            | Stage with `discussion` block                                                                                                                                                                                                                                                                                                                                     |
| `renderSharedNotepad`         | `{ padName, defaultText?, rows?, ariaLabelledBy, onLocalEdit, onRemoteChange, onBlur }` | `shared: true` open-response prompt. Each callback takes the latest merged text. `defaultText` is placeholder-only: hint text, never seeded into the shared document or saved value. Set `ariaLabelledBy` as the editor's `aria-labelledby`. See the [shared editor contract](integration-guide.md#shared-notepad) for timing and own-transaction classification. |
| `renderSharedNumericResponse` | `SharedNumericResponseConfig` (exported from `stagebook/components`)                    | `shared: true` numeric prompt. Its own optional slot; missing support renders an error and reports a contract violation. See [Shared numeric responses](integration-guide.md#shared-numeric-responses).                                                                                                                                                           |

### Conditional Components

| Component                     | Key Props                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `TimeConditionalRender`       | `displayTime?`, `hideTime?`, `getElapsedTime`, `children`                                |
| `PositionConditionalRender`   | `showToPositions?`, `hideFromPositions?`, `position`, `children`                         |
| `ConditionsConditionalRender` | `conditions`, `readReference`, `children`, `fallback?`, `onViolation?`, `violationKeys?` |
| `SubmissionConditionalRender` | `isSubmitted`, `playerCount`, `children`                                                 |

For custom condition wrappers inside a provider, pass its bound `readReference`,
`onContractViolation` as `onViolation`, and `violationKeys` from
`useStagebookContext()`. `Stage` already forwards these for element and discussion
visibility; its stage gate uses the same reader and evaluator.

## Viewer harness (`stagebook/viewer`)

The `stagebook/viewer` subpath is the reusable preview harness — the code behind the standalone viewer app, the VS Code extension's preview, and any external host embedding a participant-perspective preview over its own study files. It wraps the `stagebook/components` rendering contract (a `StagebookProvider` fed by a mock state store) and adds the dev chrome (treatment/intro pickers, stage navigation, position selector, timeline scrubber, state inspector). Peer-depends on React. The harness itself does no I/O — `PreviewHost`/`Viewer` read content only through host-supplied callbacks; the `createUrlContentFns` helper below is an optional fetch-backed convenience, while `createStaticContentFns` keeps the whole flow I/O-free.

**Rule of thumb: components render, validate diagnoses, viewer harnesses.**

Completing a consent, intro, or exit step advances directly to the next step,
matching those phases' per-participant flow. The last step leads to the unit's
existing transition page. Game-stage submission shows the simulated group wait
until the researcher selects **Next**. Researchers can revisit completed async
steps to inspect their saved responses or submit them again.

### `PreviewHost`

Batteries-included harness: give it a parsed treatment file plus two content callbacks and it owns template expansion, unresolved-`${field}` prompting, the mock state store, and the full dev chrome.

```tsx
import { PreviewHost, createStaticContentFns } from "stagebook/viewer";

const { getTextContent, getAssetURL } = createStaticContentFns({
  "prompts/q1.prompt.md": "# Your view\n\nWrite a sentence.",
});

<PreviewHost
  treatmentFile={parsedTreatment}
  getTextContent={getTextContent} // async (path) => Promise<string>; must be stable
  getAssetURL={getAssetURL} // sync (path) => string; must be stable
  selectedIntroIndex={0}
  selectedTreatmentIndex={0}
/>;
```

`getTextContent`/`getAssetURL` **must be referentially stable** (memoize them) or the harness re-fetches on every render.

#### Task parameter files

Pass `taskParameters` to let researchers preview a parameterized workflow against an Annotator task file: a **Load parameters…** bar appears above the preview, the researcher chooses a task, and `PreviewHost` previews the workflow narrowed to that task's treatment with its `fields` bound — JSON types intact, so `15.82` binds a number and `"15.82"` a string. The host owns the file I/O and the selection:

```tsx
<PreviewHost
  {/* …the props above… */}
  taskParameters={{
    source, // { name, text } | { name, readError } | null — re-read on refresh
    selectedKey, // the chosen entry's key, or null
    onSelect: setSelectedKey, // persist it so a refresh keeps the selection
    onLoad: openFilePicker, // read the chosen file into `source`
    onClear: () => { setSource(null); setSelectedKey(null); },
  }}
/>
```

- **Accepted files:** a JSON array of task entries (Annotator's task-file upload) or `{ "tasks": [...] }` (its `/api/v1` submission body). Each entry needs `treatment` and a `fields` object; `callerTaskId` identifies it. Deployment-only keys (`targetReplications`, `exportPath`, `metadata`, `_comment`) are ignored and never become bindings.
- **Selection keys:** `id:<callerTaskId>`, or `entry:<n>` (1-based position) for an entry without one, or for every copy of a repeated `callerTaskId` (each copy is flagged). Keep `selectedKey` across refreshes of the same file and reset it when a different file loads. When the selected entry is gone, the preview says so rather than showing another one.
- **Checks:** malformed JSON, a malformed entry, an unknown treatment, and a missing field are reported by entry and field; a field the treatment doesn't use is a non-blocking warning (Annotator rejects it on upload). Post-fill validation issues name the `${field}` that supplied the failing value.
- **Isolation:** switching tasks remounts the preview, so responses, media state, and manual field overrides never carry from one task to another. A refresh that leaves the task unchanged keeps its state, like a workflow refresh; one that changes the task's treatment or field values remounts too, so a manual override never outlives the value it replaced. When `onRefresh` is passed, the parameter bar offers it on screens that don't show the Viewer header (task problems, the task list, the field form).
- `source` should be referentially stable — a new object re-parses the file.

`parseTaskParameters(text)` and `resolveTaskParameterEntry(file, entry, hostFields?)` expose the same parsing and checks for hosts building their own UI.

### Content-fn helpers

| Helper                        | For                                                                                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createStaticContentFns(map)` | An in-memory `path → text` map (tests, fixtures, hosts holding files in memory). `getTextContent` rejects for an absent path; `getAssetURL` returns the path unchanged. |
| `createUrlContentFns(base)`   | Fetch-backed loading from a base URL (e.g. `raw.githubusercontent.com`), with per-path caching.                                                                         |

### Other exports

| Export                                                                                              | Purpose                                                                                        |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `Viewer`                                                                                            | The rendering component `PreviewHost` wraps — for hosts that resolve `${field}`s themselves.   |
| `ViewerStateStore` / `createViewerStateStore()`                                                     | The simulated response store (resettable), for custom harnesses.                               |
| `createViewerContext(opts)`                                                                         | Builds the mock `StagebookContext` bridging the store to `stagebook/components`.               |
| `flattenSteps`, `extractStageReferences`, `extractTimeBreakpoints`                                  | Structural introspection over a treatment (steps, references, timeline breakpoints).           |
| `expandTreatmentFile(file, fields?)`                                                                | Expand `templates:` and report unresolved `${field}`s (no import merge, no js-yaml).           |
| `parseTaskParameters(text)`, `resolveTaskParameterEntry(file, entry, hostFields?)`                  | Parse an Annotator task file; narrow a workflow to one entry's treatment and check its fields. |
| `StageNav`, `StateInspector`, `TimeScrubber`, `TreatmentPicker`, `FieldForm`, `SkeletonPlaceholder` | The individual dev-chrome components, for hosts assembling bespoke chrome.                     |
