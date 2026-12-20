# Platform Requirements

This document describes everything a platform must provide to run Stagebook experiments. Stagebook handles the experiment description language and participant-facing rendering. The platform handles everything else: state management, orchestration, group formation, content delivery, and service integrations.

Not every platform needs every capability. A VS Code preview tool only needs content delivery and mock state. A solo survey tool doesn't need group formation or video calls. The sections below are marked as **required**, **required for multiplayer**, or **optional** accordingly.

---

## 1. State Management (required)

Stagebook components read and write experiment state through the `get()` and `save()` methods on the StagebookProvider. The platform must implement a state store that supports these operations.

### State Scopes

The platform needs two scopes of state:

**Player state** — key-value pairs private to each participant. Used for individual prompt responses (survey-instrument items included), submit button timing, tracked link events, named discussion metrics, and any other per-participant data.

**Shared state** — key-value pairs visible to all participants in the group. Used for shared prompts (where one participant's edits are visible to all).

### Key Patterns

Stagebook components write state under predictable keys:

| Key pattern           | Written by     | Value shape                                                    |
| --------------------- | -------------- | -------------------------------------------------------------- |
| `prompt_<name>`       | Prompt element | `{ value, stageTimeElapsed, ...metadata }`                     |
| `submitButton_<name>` | Submit button  | `{ time: elapsedSeconds }`                                     |
| `qualtrics_<name>`    | Qualtrics      | `{ surveyURL, surveyId, sessionId }`                           |
| `trackedLink_<name>`  | Tracked link   | `{ events: [...], totalTimeAwaySeconds, ... }`                 |
| `mediaPlayer_<name>`  | Media player   | `{ events: [...], watchedRanges, firstPlay?, firstEnd?, ... }` |

`Element` adds `step` and `stageTimeElapsed` to these completion records.
Submit buttons and Qualtrics elements use the progress label when `name` is
omitted. For a manually wired `SubmitButton`, supply `getElapsedTime` to record
`time`; for a manually wired `Qualtrics`, supply `name` to write the named
completion record.

Qualtrics also writes the same completion metadata to `qualtricsDataReady`, the
existing host trigger for fetching survey responses, before submitting. Keep
handling that trigger if your platform fetches Qualtrics data. The named record
contains completion metadata only: full responses, scores, and other derived
fields still require host writes. Hosts that store fetched data under
`qualtrics_<step>` enrich the unnamed element's record; they must explicitly
write to `qualtrics_<name>` to enrich a researcher-named record. The existing
collision guard for multiple Qualtrics elements remains in place because they
still share the `qualtricsDataReady` trigger.

### Read Patterns

`get(key, scope)` must:

1. Look up the key in the appropriate state scope
2. Return a **singleton array** containing the latest raw stored value (exactly what was passed to `save()`), or `[]` when the key has no record

Stagebook handles DSL reference parsing and nested path extraction internally — the platform does not need to import `getReferenceKeyAndPath()` or understand the reference syntax. The platform's `get()` is a flat key-value lookup.

The `scope` parameter determines whose state to read:

| Scope                    | Behavior                                       |
| ------------------------ | ---------------------------------------------- |
| `"player"` or omitted    | Current participant's player state             |
| `"shared"`               | Shared/game state                              |
| `"0"`, `"1"`, `"2"`, ... | Specific participant by slot index (as string) |

The host no longer implements an `"all"` scope. The shared React-free `readReference(reference, get, {position, playerCount})` function builds `everyone.` results by calling `get(key, "0")` through `get(key, String(playerCount - 1))`. It returns one entry per seat in numeric seat order, including a dedicated `Missing` sentinel for absent answers. A `self` read uses its assigned numeric seat when known, otherwise the host's `"player"` scope before assignment. Single-position references return the value itself, not the host's transport array.

Reference reads normalize `null` / `undefined` to `Missing`. Blank prompt `.value` answers (`""`, whitespace-only strings, `[]`) also become Missing using the shared blank-answer rule. Stored records and validity flags are unchanged; non-prompt empty lists remain present. Conditions, Display, URL parameters, dispatch, and viewer inspection all use this boundary.

Stored list values have a normalization budget of 10,000 visited values and a nesting limit of 128. An oversized value becomes Missing; Stagebook stops before copying an oversized array or continuing an exhausted traversal. This applies separately to each seat's stored value, so an `everyone.` result retains every roster slot. Whole records are not recursively copied, and stored data is never rewritten.

### Ready snapshots

Mount and evaluate Stagebook only once required state and the roster are ready. A known roster does not require every participant to have answered. `playerCount` must be a known nonnegative integer before an `everyone.` read; unknown size is a contract/precondition error, not an empty group. Never represent unloaded records as Missing. Host subscriptions must trigger rerenders after data changes; the pure read and expression functions do not subscribe or persist data.

### Breaking reference-read migration (#757)

Replace `context.resolve(reference)` and `useResolve(reference)` with `context.readReference(reference)` and `useReadReference(reference)`. The hook remains in `stagebook/components`; the pure `readReference` and `Missing` are available from `stagebook` without React. Remove code that unwraps a single read with `[0]` or filters missing group entries. Distinguish the outer `everyone.` seat list from one participant's array-valued answer using the reference's position. Display preserves group order and leaves missing seats empty.

Remove the host adapter's `"all"` branch; all group reads now use numeric seats. Replace authoring `all.` references with `everyone.` and explicit comparator quantifiers, following the [researcher migration guide](../researcher/conditions.md#upgrading-group-conditions). This change lands with the new expression evaluator, not against the old answered-participants-only evaluator.

Expression type mismatches call `onContractViolation` with `{kind: "typeMismatch", reference, expected, actual}`. Do not read `message` unconditionally: the earlier `missingStableParticipantId` / `missingSharedNumericResponse` variants still include it, while a type mismatch reports only sanitized type/reference metadata. A provider deduplicates expression violations across its consumers and rerenders. The offending operand becomes Missing and evaluation continues under the ordinary expression rules; it is not a separate error state.

### Reactivity

State changes must trigger React re-renders. When participant A writes a value, participant B's components that read that value should update. The mechanism varies by platform:

- **WebSocket-based**: Server broadcasts mutations to all connected clients (Empirica model)
- **Polling**: Client periodically fetches latest state
- **Firebase/Supabase**: Real-time database subscriptions
- **Local-only**: React state (for preview/testing tools)

### Persistence

State must survive page refreshes. If a participant disconnects and reconnects, their previous responses should still be present. For multiplayer experiments, other participants' state must also be available after reconnection.

### Saved-record conformance in host CI

Import `checkHostRecord` from `stagebook` to check the records your host returns
after a fixture has gone through its real state adapter and persistence path.
Pass the reference source (`"timeline"`), not a storage key
(`"timeline_annotations"`). The result is Zod's standard `{ success, data }`
or `{ success, error }`; `error.issues` includes the failing field paths.
Use synthetic fixtures for these CI checks. Zod issues can include rejected
values, so do not forward them as production contract-violation telemetry.

For example, after setting up a fixture participant in a host integration test:

```ts
import { checkHostRecord } from "stagebook";

const attributes = host.get("attributes", "player")[0];
const result = checkHostRecord("attributes", attributes);
if (!result.success) {
  throw new Error(JSON.stringify(result.error.issues));
}
```

The exported `hostRecordSchemas` map lists the supported sources. Individual
schemas are also available from the same React-free entrypoint:

| Source         | Export                     | Stored shape                                                                                     |
| -------------- | -------------------------- | ------------------------------------------------------------------------------------------------ |
| `attributes`   | `attributesSchema`         | Existing participant-attributes contract, including required `stableParticipantId`               |
| `timeline`     | `timelineRecordSchema`     | A bare array of ranges (`start`, `end`) or points (`time`), with optional `track` (ordinary media) or `position` (group recording), never both; `[]` is valid |
| `trackedLink`  | `trackedLinkRecordSchema`  | `name`, `url`, `displayText`, `events`, `totalTimeAwaySeconds`, and optional last-event fields   |
| `submitButton` | `submitButtonRecordSchema` | Required numeric `time`, in elapsed stage seconds                                                |
| `mediaPlayer`  | `mediaPlayerRecordSchema`  | Playback event log, watched intervals, last video time, and optional first-play/end events       |
| `presence` | `presenceRecordSchema` | Live per-seat states and uninterrupted durations |
| `stage` | `stageMetricsSchema` | Per-seat measurements within one named game stage |
| `discussion`   | `discussionMetricsSchema`  | Optional Boolean `discussionFailed` and nonnegative `cumulativeSpeakingTime` in seconds          |

Tracked-link events use `type: "click"`, `"blur"`, or `"focus"`, with numeric
`timestamp` (Unix milliseconds), `stageTimeSeconds`, and optional
`timeAwaySeconds`, plus a string `stage`. `trackedLinkEventSchema`,
`timelineRangeSchema`, and `timelinePointSchema` are exported for hosts that
also need to check individual entries.

Object records may include the `step` and `stageTimeElapsed` metadata added by
`Element`. Those fields are optional for standalone components; when present,
their types are checked. Presence and stage summaries accept only declared measurement fields.
Discussion extensions require a declaration. Other records allow extra fields. The record schemas
require finite numbers and do not coerce strings. They check record shape, not
timeline bounds, selection ordering, or consistency of tracked-link totals.

Unsupported sources (including `prompt`, `qualtrics`, and `entryUrl`) return a failure; this helper does not claim to
validate their records. Checks run only when the host calls the helper and do
not change participant behavior. `submitButtonRecordSchema` describes the
click-time contract fixed in [#750](https://github.com/talkbench/stagebook/issues/750):
older submit records without `time` fail it. The helper does not migrate stored
data.

### Declaring host fields

Use `createHostRecordSchemas` to declare additional fields on `attributes` or
`discussion`. It returns an isolated schema registry; it does not mutate global
configuration, rewrite stored records, or add another reference resolver.
Built-in fields cannot be redefined. Use ordinary Zod field schemas; unknown or
transformed output types retain gradual-type warnings.

```ts
import { z } from "zod";
import { createHostRecordSchemas, checkHostRecord } from "stagebook";
import { validateTreatmentSource } from "stagebook/validate";

const hostSchemas = createHostRecordSchemas({
  attributes: { cohort: z.string().optional() },
  discussion: { turnCount: z.number().int().nonnegative().optional() },
});
const diagnostics = validateTreatmentSource(source, { hostSchemas });
const recordCheck = checkHostRecord("discussion", savedRecord, { hostSchemas });
```

Pass the same `hostSchemas` to `checkExpressionTypes` (third argument),
`checkExpressionTypesWithLoader`, `validateResolvedTreatmentFile`,
`safeParseResolvedTreatmentFile`, `validateTreatmentWithDiff`, and the options of `expandAndValidate` /
`expandAndValidateWithImports`, as applicable. The standalone CLI and VS Code
extension use the built-in registry. A host using custom discussion metrics
must supply its registry when validating studies; the standalone tools cannot
discover a host's JavaScript declarations. Undeclared `attributes` fields
continue to warn rather than reject the study.

A named discussion's host writes observations to `discussion_<name>` through
the ordinary participant save adapter. An unnamed discussion makes no promise
of a referenceable metrics record. Write `discussionFailed: true` when failure
is observed, before advancing the stage; leave unmeasured metrics absent. If
one client terminates a discussion for multiple participants, update each
affected participant's record. Preserve previously observed fields. Never
derive `cumulativeSpeakingTime` from elapsed call duration. Hosts that do not
measure speaking time leave it absent. Shared notepads continue to use the
prompt file's declared answer type and saved prompt-record shape; no new host
declaration is needed for them.

### Presence snapshots and stage records

Implement the [measurement contract](../decisions/2026-12-participant-presence.md)
for treatments using [presence or stage references](../researcher/conditions.md#live-presence-and-stage-measurements).
The host owns observation, clocks, persistence and export. No background
timer or browser monitoring starts when Stagebook parses a reference.

- Serve `presence` and `stage_<name>` through the normal per-seat `get(key, scope)`
  adapter. Return an array containing one authorized summary, or an empty
  array for an absent record. Omit unknown fields. Keep a complete assigned
  roster even when someone leaves. Wait for snapshot readiness before rendering.
- Sample one time for all reads in an evaluation. Supply a **new provider
  value** when observations change and on clock ticks while durations run.
  For instance, derive durations from transition timestamps on a one-second
  tick and refresh on resume. Verify that a 60-second reminder appears
  between the 59- and 60-second snapshots without a connection event.
  Recheck deadlines on the server before taking consequential action.
- Use server connection events and the [page-state helpers](#time-away-from-the-page).
  Observe state changes before applying export caps or episode thresholds.
  Close and reopen stage totals at group boundaries without resetting live
  streaks. A disconnected seat is inactive even with unknown page state.
  Preserve gaps and coverage in private exports. Never infer a browser state
  from a stale observation or add overlapping inactive intervals twice.
- At group entry elapsed totals are zero, counts depend on current state,
  and the fraction and terminal disconnection are absent. For a skipped
  stage discard any provisional snapshot. Freeze records for all seats
  before evaluating game-end rules, including on early termination. Use
  the same frozen records at batch closure.
- Keep raw event histories private. Authorize summaries by recipient and
  field before sending them to a client. Treat any client-readable data as
  visible to that participant, including through displays and outbound URL
  parameters. Evaluate server-only criteria on the server.

### Platform-Populated State

Some reference namespaces require the platform to collect and store data that Stagebook components don't produce. If your treatment files use conditions or displays referencing these namespaces, the platform must populate them in player state during onboarding:

**`attributes.*`** — everything the participant arrives with, stored under a single key `attributes` as one flat nested object (#473). The platform populates it during consent/onboarding and keeps it current (values may change mid-study, e.g. screen width on resize). Internally, Stagebook's `readReference("self.attributes.country")` calls `get("attributes", scope)` for the current participant and traverses `.country`.

This single bag replaces the former `connectionInfo`, `browserInfo`, and `participantInfo` keys. References to those legacy sources are now rejected by validation — migrate them to `attributes.*`.

Identity fields (special):

- **`attributes.stableParticipantId`** — anonymized, stable across sessions, the release-safe id used to link the participant's exported data. **Required for studies that use it.** Stagebook never blocks on it and does not check it eagerly at mount (most studies never touch it). It's checked lazily at the one place stagebook consumes it — the Qualtrics `stableParticipantId` URL-param injection (the survey's participant-linkage field; replaces the legacy `deliberationId` param) — where a missing id would silently orphan the survey response; there it surfaces the violation loudly (`console.error` + the optional `onContractViolation` callback) and renders anyway. Enforce presence upstream: a host CI integration test (assert `hasStableParticipantId(get("attributes","player")[0])`), a batch-start preflight, and a readiness gate that doesn't mount Stagebook until identity is available. (Do **not** put the recruitment-platform id here — keeping recruitment PII out of the referenceable surface is the privacy guarantee.)
- `attributes.sampleId` — the per-assignment data-row id. Optional; it does not exist until the game phase (assigned at game-stage start), so it's absent during intro/groupComposition, and validation flags pre-game reads.

Onboarding / connection / browser fields (all optional):

- `attributes.name` — nickname entered during onboarding
- `attributes.country` — ISO country code (e.g., from IP geolocation)
- `attributes.timezone` — IP-based timezone
- `attributes.isKnownVpn` — whether the IP is on a known VPN list
- `attributes.screenWidth`, `attributes.screenHeight` — screen resolution
- `attributes.language` — browser language (e.g., `en-US`)
- `attributes.userAgent` — raw user-agent string

Example stored object: `{ stableParticipantId: "d3f1…", name: "alice", country: "US", screenWidth: 1280 }`. The bag is open — the platform may add further fields a treatment references; the exported `attributesSchema` (zod) is the authoritative shape.

If a field is not populated in a ready snapshot, `readReference` returns `Missing`. Positive comparisons needing that field are false, and their negations are true; there is no "can't determine yet" state. This applies to every `attributes` field, including `stableParticipantId` when a study doesn't use it. The Qualtrics use site separately reports a missing stable ID as described above. An unloaded attributes record must not be presented as an absent field; wait for snapshot readiness before mounting or evaluating Stagebook.

**Privacy boundary — `entryUrl.params`.** Keeping recruitment PII out of the referenceable surface is the reason `attributes` deliberately omits the recruitment-platform id. That guarantee covers `attributes` only — `entryUrl.params.<key>` still exposes whatever the host put in the participant's landing URL (e.g. a Prolific PID), and a treatment can route any such value into an outgoing Qualtrics/`trackedLink` `urlParams`. So a host that wants the guarantee to hold end-to-end must not place participant PII in the entry URL (and reviewers should watch for treatments that forward `entryUrl.params.*` PII into external links). Stagebook can't enforce this — it's a host responsibility.

### Browser Compatibility

Stagebook components are tested against modern browsers. The platform should verify browser compatibility during onboarding, before loading the experiment. Minimum supported versions:

- Chrome >= 93
- Edge >= 93
- Firefox >= 92
- Safari >= 15.4
- Opera >= 79

This floor is the oldest version on which everything Stagebook ships actually works, derived from the features the participant-facing code relies on (September 2026, #624). What sets it:

- `:focus-visible` — every focus indicator (see the [focus-indicator ADR](../decisions/2026-09-focus-indicator.md)). Chrome 86, Firefox 85, Safari 15.4. Below that a control shows no focus ring at all.
- `Object.hasOwn` — in the exported markdown image-reference helper. Chrome 93, Firefox 92, Safari 15.4.
- The compiled output targets ES2022 and is not down-levelled; the syntax it uses (optional chaining, nullish coalescing, class fields) is older than any of the above.

Two things degrade rather than break below newer versions: `color-mix()` (Chrome 111, Firefox 113, Safari 16.2) sits behind a feature query in `styles.css`, and in the Timeline's blocked-range pulse an unsupported value only drops the tint; the scroll indicator's `backdrop-filter` is cosmetic.

The component suite runs on current Chromium, WebKit and Firefox under Playwright, so the floor is derived from feature support rather than exercised directly. A long-term policy — a rolling window, and a compat check in CI so this list cannot drift from the code again — is tracked in #625. The runner states the same floor in its getting-started overview and enforces it in its onboarding gate; the three move together.

Mobile devices are not supported for interactive experiments with video/audio. The platform should detect and block mobile browsers during onboarding.

### Callback Stability (recommended)

The methods the platform provides on `StagebookContext` — `get`, `save`, `getTextContent`, `getAssetURL`, `getElapsedTime`, `submit`, and the optional `render*` slots — are safest when their identities are stable across renders.

Stagebook internally protects against unstable callback identities (it stores these references in refs so effects and event listeners aren't torn down and re-registered each render). But stable callbacks still help in a few ways:

- Prompt components that read state via `get()` re-run resolution whenever the context identity changes. A stable context object (same `get` identity across renders) lets React skip work.
- Platform-side React devtools and profiling are easier to read when the context value isn't churning.
- If a future Stagebook component is written without the defensive ref pattern, stable callbacks are what keeps it correct.

The simplest way to get stable references is to wrap each method in `useCallback` (or define it outside the render, or on a class) and memoize the final context object with `useMemo`:

```tsx
const save = useCallback(
  (key, value, scope) => {
    /* ... */
  },
  [
    /* store deps */
  ],
);
const get = useCallback(
  (key, scope) => {
    /* ... */
  },
  [
    /* store deps */
  ],
);
const getTextContent = useCallback((path) => fetch(resolve(path)), []);

const ctx = useMemo<StagebookContext>(
  () => ({
    get,
    save,
    getTextContent,
    getAssetURL,
    getElapsedTime,
    submit,
    progressLabel,
    playerId,
    position,
    playerCount,
    isSubmitted,
  }),
  [get, save, getTextContent /* ... */],
);

return <StagebookProvider value={ctx}>{children}</StagebookProvider>;
```

This is a recommendation, not a hard requirement — Stagebook will behave correctly either way.

---

## 2. Stage Orchestration (required)

The platform manages the progression through intro steps, game stages, and exit steps.

### Intro Steps (asynchronous, solo)

Each intro step displays its elements and waits for the participant to click a submit button (or complete a Qualtrics survey, or finish a video). There is no timer — participants proceed at their own pace.

The platform must:

- Track which intro step the participant is currently on
- Provide a `submit()` function that advances to the next step
- Track the start time of each step (for `getElapsedTime()` — use `Date.now()`)
- Set `progressLabel` to a unique identifier (e.g., `"intro_0_consent"`)

### `progressLabel` Uniqueness (required)

`progressLabel` must be **unique across every step of the experiment** (intro steps, every game stage, exit steps). Two distinct responsibilities rely on it:

1. **Saved-record metadata.** Stagebook stamps `step: progressLabel` onto every value written via `save()`, so downstream analysis can attribute a response to the step where it was produced.
2. **Auto-generated storage keys.** When a `prompt` element has no explicit `name`, Stagebook derives a storage key of the form `prompt_<progressLabel>_<file-metadata-name>`. Two steps sharing the same `progressLabel` will therefore derive the same storage key for a given prompt file — the second participant response silently overwrites the first with no error surfaced to the participant.

Recommended schemes:

- `"intro_<index>_<slug>"` for intro steps
- `"game_<stageIndex>_<slug>"` for game stages
- `"exit_<index>_<slug>"` for exit steps

Collisions are difficult to detect after the fact because the saved-record metadata also gets overwritten, so treat `progressLabel` uniqueness as a hard invariant in the platform.

### Game Stages (synchronous, group)

All participants in a group move through game stages together. Each stage has a `duration` in seconds.

The platform must:

- **Start a server-authoritative timer** when the stage begins
- **Auto-advance** when the timer expires, regardless of submission status
- **Track submissions**: when a participant calls `submit()`, record their readiness
- **Advance early** if all participants have submitted before the timer expires
- **Provide synchronized elapsed time** via `getElapsedTime()` — all participants should see approximately the same elapsed time (within ~1 second)
- After a participant submits, set `isSubmitted = true` so Stagebook shows a waiting message

**Timer synchronization** is critical for multiplayer. The server must be the authority on when stages start and end. Client-side display of elapsed time can use a local clock corrected for server offset:

```
serverOffset = serverTime - clientTime  (computed once at connection)
correctedElapsed = (Date.now() + serverOffset) - stageStartTime
```

### Exit Steps (asynchronous, solo)

Same as intro steps, but occur after the game. Participants proceed at their own pace. The platform may have access to multiplayer state (for showing what other participants wrote).

### Phase Transitions

The platform controls the transition between phases:

1. Participant completes all intro steps → enters lobby/waiting room
2. Group is formed → game begins (stage 0)
3. Game completes all stages → exit sequence begins
4. Participant completes exit steps → study complete

### Handling Disconnection

When a participant disconnects during a game stage:

- The timer continues (stages don't pause)
- On reconnection, the participant resumes at the current stage with the correct elapsed time
- If a video element was playing, it should resume at the correct position

### Stage-level Conditions (#183)

Treatment files may declare `conditions` on a stage, intro step, or exit step. When any condition evaluates to false, stagebook asks the host to advance the stage via two optional context fields:

- **`advanceStage?(): void`** — called when stagebook decides the stage should end (either at mount for skip-at-load, or mid-stage for early termination).
- **`stageId?: string`** — opaque per-stage identifier. Stagebook uses it to reset its internal advance latch cleanly when the stage changes, so hosts that reuse the provider across stages don't need to key-remount.

Both are optional. If `advanceStage` is missing, stagebook falls back to `submit()` and logs a one-time dev-mode warning.

#### Single-participant hosts

`advanceStage` is a thin wrapper over whatever you do for submit:

```ts
advanceStage: () => submit(),
```

`stageId` can be omitted — stagebook uses the conditions array identity as a fallback key.

#### Multi-participant hosts

Two responsibilities that only the host can handle:

1. **Submit for every player, not just self.** A dropout whose client never fires the advance call would otherwise hang the stage until the duration timer expires. Recommended:

   ```ts
   advanceStage: () => {
     const target = currentStageId;
     players.forEach((p) => {
       if (p.stage?.id === target && !p.stage.get("submit")) {
         p.stage.set("submit", true);
       }
     });
   };
   ```

2. **Ensure condition data is hydrated consistently across clients before the provider mounts.** Stagebook evaluates conditions from `context.get()` results; if client A sees the data and client B doesn't, they'll make different advance decisions. Hosts with staged-attribute stores (e.g., Tajriba) should gate the `<StagebookProvider>` mount on full hydration and show a host-level loading UI during transitions.

#### What stagebook handles vs. what the host handles

|                                                   | Stagebook | Host |
| ------------------------------------------------- | --------- | ---- |
| Evaluating conditions                             | ✅        |      |
| Latching so `advanceStage` fires once per stage   | ✅        |      |
| Submitting for every player                       |           | ✅   |
| Cross-client stage-ID coordination during advance |           | ✅   |
| Force-submit for disconnected players             |           | ✅   |
| Hydration sentinel / atomic store snapshot        |           | ✅   |

#### Recording the advance reason (auditability)

For experiments where "why did this stage end?" matters — IRB protocols,
participant compensation, data interpretation — record the advance reason
alongside your host's own per-stage timing (the `submitButton_<name>` value
from the [Key Patterns](#key-patterns) table, plus whatever stage-duration
field your export records). Stagebook does **not** emit this record; the host
stamps it, because all three reasons already arrive on channels the host
controls:

| Reason      | How the host sees it                                                                      |
| ----------- | ----------------------------------------------------------------------------------------- |
| `condition` | `advanceStage()` fired — deliberately a distinct callback from `submit()`                 |
| `submit`    | a `submitButton` element fired `submit()` (leaves a `submitButton_*` value)               |
| `timer`     | the host's own stage-duration timer elapsed — stagebook never auto-advances on `duration` |

Because these are separate channels, the host can label each advance without
stagebook re-deriving anything. A minimal record — e.g.
`player.stage.set("advanceRecord", { stageId, reason, stageElapsed })` — flows
through to the JSONL export next to the host's other per-stage fields.

> One caveat: if you do **not** implement `advanceStage`, stagebook falls back
> to `submit()`, and a condition-driven advance becomes indistinguishable from
> a user submit. Hosts that record the advance reason should always implement
> `advanceStage` so the `condition` channel stays distinct.

Stagebook intentionally owns none of this: at this granularity it knows nothing
the host doesn't. (The richer "which condition fired, with what resolved
values" record — the one thing only stagebook could compute — was scoped out;
see talkbench/stagebook#199.)

---

## 3. Group Formation (required for multiplayer)

The platform must assign participants to groups (treatments) and positions within those groups.

### Inputs

From the treatment file:

- `treatments[].playerCount` — how many participants per group
- `treatments[].groupComposition[].conditions` — eligibility criteria for each position (optional)

From the batch configuration (platform-specific):

- Which treatments to run
- Which intro sequence participants complete first — must be one that every selected treatment lists in its `compatibleIntroSequences:`; validate the pairing at batch launch with `checkPairing` from `stagebook/validate` (see the [integration guide](./integration-guide.md#launch-time-pairing-guard))
- Which consent arm participants see (when the file declares top-level `consent:`) — selected by name via a `consentName`-style config field; consent has no pairing with treatments, so the only launch-time check is that the name exists (see [Consent and Debrief Placement](./integration-guide.md#consent-and-debrief-placement))
- Payoff weights (for optimizing assignment across treatments)

### The Assignment Problem

Given a pool of waiting participants who have completed intro steps, the platform must:

1. **Check eligibility**: For each treatment and position, determine which participants satisfy the conditions. Conditions reference data collected during intro (survey results, URL parameters, etc.).

2. **Form valid groups**: A valid group has exactly `playerCount` participants, one per position, each satisfying that position's conditions.

3. **Optimize**: If there are multiple valid assignments, prefer the one that maximizes some objective (e.g., balanced treatment assignment, payoff optimization).

4. **Handle failures**: If no valid group can be formed (insufficient eligible participants), participants wait. If a timeout is reached, they exit with an appropriate code.

### Lobby/Waiting

Between intro completion and game start, participants wait in a lobby. The platform should:

- Show a waiting indicator
- Periodically run the assignment algorithm as new participants complete intro
- Debounce the algorithm (don't run on every arrival — wait a few seconds for the cohort to stabilize)

### Position Assignment

Once a group is formed, each participant is assigned a position (0, 1, 2, ...). This position is:

- Stored in player state (`position`)
- Available via `StagebookContext.position`
- Used by `showToPositions`, `hideFromPositions`, and `groupComposition` throughout the game
- Immutable for the duration of the treatment

---

## 4. Content Delivery (required)

Stagebook components load prompt markdown files, images, and audio by path. **All paths in treatment files are relative to the treatment file's location.** The platform must resolve these paths and implement `getAssetURL(path)` and `getTextContent(path)` on the StagebookProvider.

For example, given this file structure:

```
my-study/
  study.stagebook.yaml
  consent.prompt.md
  prompts/
    question.prompt.md
  images/
    diagram.png
```

The treatment file references `file: consent.prompt.md`, `file: prompts/question.prompt.md`, `file: images/diagram.png`. The platform resolves these relative to `my-study/`.

### `getAssetURL(path: string): string`

Returns a URL that the browser can use to display an image, play audio, or embed a video. The platform resolves the path relative to the treatment file location:

- **CDN**: Resolve relative to treatment file dir, prepend CDN base URL
- **Local development**: Resolve relative to treatment file, return local server URL
- **VS Code extension**: Resolve to webview URI
- **Bundled**: Return an import path or data URI

**Synchronous contract.** Stagebook calls `getAssetURL` inline during render (e.g., to set `<img src=...>` or an audio source). The platform must return a renderable URL without `await`. If your storage layer is async-only (signed URLs, blob URL creation, async workspace URI lookup), pre-resolve a path-to-URL map before mounting `<StagebookProvider>`, or memoize the resolution so subsequent calls are sync. Doing async work inside the callback produces visible flicker, broken images on first render, or React render-loop warnings.

### `getTextContent(path: string): Promise<string>`

Returns the text content of a file (typically prompt markdown). The platform handles:

- **Resolution**: Resolve path relative to treatment file location
- **Fetching**: HTTP request, filesystem read, or bundled import
- **Caching**: Prompt files don't change during a study — cache aggressively
- **Retries**: Network requests may fail transiently
- **Error handling**: Return a rejected promise with a descriptive error

---

## 5. Pre-Game Infrastructure (recommended)

These features are not required by Stagebook's rendering layer but are necessary for running real experiments.

### Platform Consent

Before any experiment interaction, participants must provide informed consent. The platform should:

- Display an IRB-approved consent form appropriate to the participant's jurisdiction
- Record consent with a timestamp
- Allow the researcher to specify custom consent addenda
- Exit participants who decline

When the treatment file declares top-level `consent:` arms (#481), the platform renders the selected arm's steps as the first thing participants see — before its own equipment and attention checks — using the ordinary intro-step provider shape. Responses ride the normal state store and export; the saved responses are the consent record, so no separate audit artifact is needed. Debrief content is authored as the trailing steps of the treatment's `exitSequence` (there is no separate `debrief:` field); the platform renders the exit sequence **before** its own wrap-up (QC survey, completion code), so the completion code stays gated behind the debrief (the exit sequence's trailing steps). See [Consent and Debrief Placement](./integration-guide.md#consent-and-debrief-placement). The bullets above remain the fallback for studies that don't declare `consent:`.

**The consent gate is hard.** Advancing past the consent steps _is_ the recorded act of consent — it authorizes everything downstream. The platform must not render any later phase until the consent step's advancement has fired, and must treat consent as a mandatory, non-skippable precondition (stronger than ordinary intro steps, which may be conditionally skipped). A participant who doesn't complete consent does not enter the study. (Mid-study withdrawal is a separate concern outside this contract.)

### Equipment Checks

For studies involving video or audio:

- Request camera/microphone permissions
- Verify video quality (sufficient resolution, frame rate)
- Verify audio input (microphone produces signal) and output (speakers/headphones work)
- Optionally detect headphone use
- Exit participants who fail required checks with an appropriate message

### Browser Compatibility

Check that the participant's browser meets minimum requirements. Stagebook's `BrowserConditionalRender` component can block unsupported browsers, but the platform may want to check earlier (before loading the full experiment).

Studies that present group recordings, with one audio channel per participant, also need the channel-order probe. Call `probeChannelOrder()` from `stagebook/audio-probe` inside the start-session click and store its result with the session. It measures the order this browser decodes those channels in, and its verdict says whether the browser can present them. Safari currently fails it. See [Channel-Order Probe for Group Recordings](./integration-guide.md#channel-order-probe-for-group-recordings).

### Participant Identity

Collect or verify a participant identifier:

- Self-reported nickname (for display during discussions)
- Platform-assigned ID (from URL parameters, e.g., `PROLIFIC_PID`)
- Custom ID instructions (platform-specific onboarding)

---

## 6. Service Integrations (optional)

Stagebook uses render slots for elements tightly coupled to external services. The platform provides the actual implementation via the StagebookProvider.

### Video Calls

Required for stages whose `discussion` block has `chatType: "video"` or `"audio"`.

The platform must:

- Create a call room when a discussion stage starts
- Connect all participants in the group (or subsets, for breakout rooms)
- Handle custom layouts (grid-based feed placement per position)
- Support muting controls (audio/video toggles)
- Track speaking time (for talk meter)
- Handle disconnection/reconnection (participant rejoins the same room)
- Optionally record the call

**Services used in deliberation-empirica**: Daily.co

Provide via: `renderDiscussion(config)` on StagebookProvider.

### Text Chat

Required for stages whose `discussion` block has `chatType: "text"`.

The platform must:

- Provide a real-time message feed visible to all group participants
- Support emoji reactions (configurable set)
- Display sender nicknames or positions
- Persist messages for the stage duration

Provide via: `renderDiscussion(config)` on StagebookProvider (same slot as video — dispatch on `config.chatType`).

### Shared Notepad

Required for `shared: true` open-response and numeric-response prompts. (The standalone `sharedNotepad` element type was removed in #250 — shared prompts are the single path now.)

The platform must:

- Provide a collaborative text editor
- Sync edits in real-time across all participants
- For open-response prompts, render `defaultText` as **placeholder text only** — grey hint text that disappears once anyone types, matching non-shared open-response prompts. Do not seed it into the shared document; it must never appear in the saved/exported value.
- Persist content for the stage duration
- Report the participant's own transactions through `onLocalEdit(text)`, remote
  merges through `onRemoteChange(text)`, and focus loss through `onBlur(text)`.
  Pass the current merged text in every callback. Stagebook owns the 2-second
  quiet / 5-second maximum commit cadence and saves with scope `shared`.
- Keep a final stage-end pull and build its record with the main-entry
  `buildPromptRecord` helper, matching browser commits.

**Services used**: Etherpad (deliberation-empirica); Yjs/CodeMirror coedit service (TalkBench runner)

Provide open-response editing via `renderSharedNotepad(config)` on StagebookProvider.

Shared numeric prompts require their own `renderSharedNumericResponse` slot,
using Stagebook's bound filtering and feedback helpers. They save numeric
`value` when parsing succeeds, raw `entry`, `numberFormat`, and the group's
`isValid`. Preserve all of these fields in storage. The live shared format
stays pinned across edits; trusted final snapshots recompute from merged text
with the host's current configured format. Missing numeric-slot support is a
contract violation with a visible error, not a free-text fallback. See
[Shared numeric responses](integration-guide.md#shared-numeric-responses).

See the [shared editor contract](integration-guide.md#shared-notepad) for
pending-local blur behavior, bounded corrections after late merges, and the
host's responsibility for save-delivery ordering.

---

## 7. Data Export (recommended)

Stagebook does not define a data export format, but experiments need to produce analyzable data. The platform should export:

### Per-Participant Science Data

All state written by Stagebook components during the experiment:

- Prompt responses (with timestamps and metadata)
- Survey results
- Submit button timing
- Tracked link events
- Discussion metrics

Plus platform-collected data:

- Consent records
- Equipment check results
- Connection history (online/offline events)
- Browser and network metadata
- Time away from the page (see below)

### Time away from the page

Hosts that record when a participant leaves the page should use Stagebook's
definition of "away", so their record agrees with the media player's
(`mediaPlayer` `pauseWhen`, #844). It is exported from the React-free
`stagebook` entry point
([#845](https://github.com/talkbench/stagebook/issues/845)):

| Export                          | What it is                                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `AWAY_TRIGGERS`                 | The two ways of being away: `hidden` (the page is not visible) and `unfocused` (it lacks focus)      |
| `readPageState(doc)`            | `{ hidden, focused }` from `visibilityState` and `hasFocus()`                                        |
| `awayReason(page, triggers?)`   | `"hidden"`, `"unfocused"` or `null`. A hidden page is reported as `hidden`                           |
| `watchPageState(doc, onChange)` | Calls `onChange(page, event)` whenever visibility or focus may have changed; returns a stop function |
| `AWAY_LOG_THRESHOLD_MS`         | 1000. Absences shorter than this are counted but not logged                                          |

Read focus from `document.hasFocus()`, not from which event fired. Clicking
into a frame on the page, such as a YouTube player's controls, fires the
window's `blur`, but the page still has focus. Engines also differ on whether
that shows in `hasFocus()` during the `blur` itself, so `watchPageState`
reads the state a task later. A host that sets up its own listeners instead
should do the same.

These helpers report state only. Building episodes and totals, the cap,
saving, an episode still open when the tab closes, and the export are the
host's. The Runner's session record is specified in
[talkbench/runner#1361](https://github.com/talkbench/runner/issues/1361).
Treatments cannot reference this record. It is participant behaviour data:
`unfocused` also covers a participant using another window beside the page,
not only switching tabs, so mention focus and visibility logging wherever
your platform discloses what it records.

### Per-Group Data

- Treatment assigned (the full object, for reproducibility)
- Position assignments
- Stage timing (actual start/end times)
- Chat transcripts
- Video recordings (if applicable)

### Per-Batch Rollup

- Total participants at each stage (arrived, completed intro, entered game, completed)
- Treatment assignment distribution
- Timing statistics (median intro duration, game duration, etc.)
- Demographic breakdown (country, language, browser)

### Export Format

JSONL (newline-delimited JSON) is recommended for streaming compatibility. Each participant produces one JSON object containing all their data. Include timestamps as ISO 8601 strings.

---

## 8. Pre-Registration (optional)

For pre-registered studies, the platform should:

- Snapshot the treatment configuration at game start (before any participant interaction)
- Include a hash of the treatment for integrity verification
- Push to a pre-registration repository before the experiment begins
- Separate pre-registration data from science data (different repos or directories)

---

## Platform Complexity by Use Case

| Feature             | Solo survey tool | VS Code preview | Full multiplayer platform  |
| ------------------- | ---------------- | --------------- | -------------------------- |
| State management    | React state      | Mock state      | Distributed reactive store |
| Stage orchestration | Step sequencing  | Step sequencing | Timer + sync + submission  |
| Group formation     | N/A              | N/A             | Constraint satisfaction    |
| Content delivery    | Local files      | Workspace files | CDN                        |
| Consent             | Optional         | N/A             | Required                   |
| Equipment checks    | N/A              | N/A             | Required for video         |
| Video calls         | N/A              | N/A             | Required                   |
| Text chat           | N/A              | N/A             | Required                   |
| Data export         | Simple JSON      | N/A             | JSONL + GitHub push        |
| Pre-registration    | N/A              | N/A             | Recommended                |

A minimal Stagebook integration (solo, no video, local content) requires only: React state for `get`/`save`, step sequencing for `submit`, `Date.now()` for `getElapsedTime`, and local file reading for `getTextContent`. Everything else is additive.
