# Integrating Stagebook into Your Platform

This guide explains how to add Stagebook as a dependency and implement the platform-specific backend that powers Stagebook's rendering components. Stagebook provides the experiment description language (schemas + validation) and the rendering layer (React components). Your platform provides the state management, content delivery, and service integrations.

## Installation

```bash
npm install stagebook
```

Peer dependencies (install if not already present):

```bash
npm install "zod@>=4.3.6 <5" react react-dom
```

Stagebook develops and tests against Zod 4.3.6. Upgrade first-party host schemas to Zod 4 before composing them with Stagebook schemas; see [Zod 4 package boundary](zod4-migration.md) for packed-candidate verification and coordinated adoption.

## Package Structure

Stagebook's main entry points:

```typescript
// Schemas, validators, and utilities — no React dependency
import { treatmentFileSchema, compare, fillTemplates } from "stagebook";

// React components — requires React 18+
import {
  StagebookProvider,
  Element,
  Markdown,
  Button,
} from "stagebook/components";

// Session-start channel-order probe for group recordings — no React dependency
import { probeChannelOrder, CAPABILITIES } from "stagebook/audio-probe";
```

See [Channel-Order Probe for Group Recordings](#channel-order-probe-for-group-recordings).

## Validating Treatment Files

The most basic integration is validation. Use this in build tools, CI pipelines, or editor extensions:

```typescript
import { safeParseTreatmentFile, fillTemplates } from "stagebook";
import { load as loadYaml } from "js-yaml";
import { readFileSync } from "fs";

// Load and parse
const raw = loadYaml(readFileSync("study.stagebook.yaml", "utf-8"));

// Expand templates
const templates = raw.templates ?? [];
const { result: expanded } = fillTemplates({
  obj: raw,
  templates,
});

// Validate
const result = safeParseTreatmentFile(expanded);

if (!result.success) {
  for (const issue of result.error.issues) {
    console.error(`${issue.path.join(".")}: ${issue.message}`);
  }
}
```

Prefer `safeParseTreatmentFile` over `treatmentFileSchema.safeParse` directly — it's a thin wrapper that rewrites Zod's `unrecognized_keys` issues with rich "Unrecognized key 'X'. Did you mean 'Y'? Valid keys: …" messages and splits multi-key issues so each squiggle lands on the specific bad key.

### Strict validation (recommended for editor / pre-deploy)

`treatmentFileSchema` is strict-by-default as of v0.10 (see #283 + #334): the `superRefine` already catches cross-treatment reference leaks, forward-references between stages, storage-key collisions across phases, and references to keys produced in uninvoked templates. There's no separate "strict" mode to opt into.

For editor tooling and pre-deploy CI, the only extra step is the pre-hydration semantic check, which surfaces specific messages for the bugs that would otherwise fail mid-expansion with a generic "Template expansion failed" error:

```typescript
import {
  safeParseTreatmentFile,
  fillTemplates,
  parseTreatmentYaml,
  resolveImportPath,
  resolveImports,
  collectPreHydrationIssues, // template-name resolution + circular invocations
  type ParsedFile,
} from "stagebook";
import { load as loadYaml } from "js-yaml";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";

const yamlPath = "study.stagebook.yaml";
const raw = loadYaml(readFileSync(yamlPath, "utf-8")) as ParsedFile;

// 1. Resolve `imports:` — load each imported file and merge its
//    `templates:` into one flat list. `importedTemplates` is the
//    post-merge list of just the *imported* template definitions.
const rootDir = dirname(yamlPath);
const loaded = new Map<string, ParsedFile>();
const queue = (raw.imports ?? []).map((p) => resolveImportPath(yamlPath, p));
while (queue.length > 0) {
  const importPath = queue.shift()!;
  if (loaded.has(importPath)) continue;
  const importedRaw = readFileSync(resolve(rootDir, importPath), "utf-8");
  const { parsed, imports } = parseTreatmentYaml(importedRaw);
  loaded.set(importPath, parsed as ParsedFile);
  for (const next of imports) {
    queue.push(resolveImportPath(importPath, next));
  }
}
const mergedTemplates = resolveImports({ main: raw, files: loaded });
const rootCount = (raw.templates ?? []).length;
const importedTemplates = mergedTemplates.slice(rootCount);

// 2. Pre-hydration semantic — catches "Template 'foo' is not defined"
//    and "Templates form an invocation cycle" before hydration would
//    throw a generic error.
const preHydration = collectPreHydrationIssues({
  root: raw,
  importedTemplates,
});

// 3. Hydrate.
const { result: expanded } = fillTemplates({
  obj: raw,
  templates: mergedTemplates,
  allowUnresolved: true,
});

// 4. Schema validation. The schema's superRefine catches cross-
//    treatment reference leaks, storage-key collisions across phases,
//    forward references, and references into uninvoked templates.
const schemaResult = safeParseTreatmentFile(expanded);
```

If your file doesn't use `imports:`, the resolve step is a no-op (`importedTemplates = []` and `mergedTemplates = raw.templates ?? []`). The example above runs end-to-end for either case.

### Diff orchestrator (for live editor diagnostics)

The VS Code extension runs the same pipeline plus a [diff orchestrator](https://github.com/talkbench/stagebook/issues/321) that distinguishes "real bug in both source and hydrated form" from "templating artifact that disappears after expansion." If your tooling needs the same fine-grained diagnostic routing (e.g., to display templating artifacts as warnings instead of errors), use `runValidationDiff`:

```typescript
import { runValidationDiff } from "stagebook";

const sourceText = readFileSync(yamlPath, "utf-8");
const diff = runValidationDiff({
  source: sourceText,
  importedTemplates, // computed above
});
// diff.hydrationError — YAML-parse or hydration failure (string | null)
// diff.sourceIssues   — schema issues from the source-pass run
// diff.hydratedIssues — schema issues from the hydrated-pass run
// diff.matched        — issues appearing in BOTH passes — real bugs
// diff.sourceOnly     — issues only in the source pass — templating artifacts
// diff.hydratedOnly   — issues only in the hydrated pass — revealed by expansion
```

For build-time and pre-deploy checks the simpler "imports + pre-hydration + schema" sequence above is usually enough — the diff orchestrator pays for two schema runs to enable the artifact/real-bug distinction, which only matters when you're surfacing diagnostics live to an author.

## Validating Prompt Files

```typescript
import { promptFileSchema } from "stagebook";

const markdown = readFileSync("prompts/question.prompt.md", "utf-8");
const result = promptFileSchema.safeParse(markdown);

if (result.success) {
  const { metadata, body, responseItems } = result.data;
  // metadata: parsed YAML frontmatter
  // body: markdown text
  // responseItems: response options (prefix-stripped)
} else {
  for (const issue of result.error.issues) {
    console.error(issue.message);
  }
}
```

## Treatment Hydration Pipeline

Before passing treatment data to Stagebook's rendering components, the platform must **hydrate** it — resolve any `imports:`, expand templates, validate, and resolve all placeholders. Stagebook components expect fully resolved data with no template contexts or `${field}` placeholders remaining.

```typescript
import {
  safeParseTreatmentFile,
  safeParseResolvedTreatmentFile,
  fillTemplates,
  parseTreatmentYaml,
  resolveImportPath,
  resolveImports,
} from "stagebook";

// 1. Parse the entry-point file. Stagebook bundles a safe YAML
//    parser; surface `imports:` separately so the host can load them.
const { parsed: root, imports: rootImports } =
  parseTreatmentYaml(rootYamlString);

// 2. Host-owned loading loop: read every (transitively) imported
//    file. The host owns sync vs async, error handling, and any
//    extra path canonicalization (symlinks, case folding); stagebook
//    owns syntactic path normalization via `resolveImportPath`.
const loaded = new Map();
const queue = rootImports.map((p) => resolveImportPath(rootPath, p));
while (queue.length > 0) {
  const path = queue.shift();
  if (loaded.has(path)) continue; // dedup — prevents cycles
  const text = await loadFile(path); // host's loader
  const { parsed, imports } = parseTreatmentYaml(text);
  loaded.set(path, parsed);
  queue.push(...imports.map((p) => resolveImportPath(path, p)));
}

// 3. Stagebook merges templates + path-rewrites file references in
//    imported templates so they resolve relative to the entry-point
//    file's directory. After this step imported templates are
//    indistinguishable from inline templates.
const mergedTemplates = resolveImports({ main: root, files: loaded });

// 4. Strip imports from root, attach merged templates, expand. The
//    walker handles `introSequences` and `treatments` together;
//    `fillTemplates` returns `{ result, unresolvedFields }`.
const { imports: _, ...rest } = root;
const merged = { ...rest, templates: mergedTemplates };
const { result: hydrated } = fillTemplates({
  obj: merged,
  templates: mergedTemplates,
});

// 5. Validate the expanded result. Prefer `safeParseTreatmentFile`
//    over `treatmentFileSchema.safeParse` for rich unrecognized-key
//    messages with did-you-mean suggestions.
const result = safeParseTreatmentFile(hydrated);
if (!result.success) throw new Error(result.error.message);

// 6. Check the post-fill contract and obtain participant-safe data.
//    This also checks placeholder leaks and expression types; calling a
//    resolved Zod schema directly does not run all of those checks.
const participantResult = safeParseResolvedTreatmentFile(hydrated);
if (!participantResult.success) {
  throw new Error(
    participantResult.issues.map((issue) => issue.message).join("\n"),
  );
}

// 7. Publish ONLY this data to participants (including intro and consent).
//    Never publish `hydrated` or the authoring parse result above: those
//    still contain researcher notes. Add host-owned runtime fields after
//    this projection, since unknown fields are stripped by the schemas.
const participantData = participantResult.data;
// Pass participantData.treatments/... to the host's client-state boundary.
```

`safeParseResolvedTreatmentFile` returns `{ success: true, data, issues: [] }`
on success, or `{ success: false, issues }` without data on failure. It removes
authoring `notes` from study-tree nodes and drops file-level `imports` and
`templates`, while preserving supported runtime fields and arbitrary application
records such as discussion feed options. It does not mutate the input.

Pass `promptFiles` and custom `hostSchemas` when available, just as with
`validateResolvedTreatmentFile`, to enable the same expression-type checks.
The existing validator remains a diagnostics-only API; its `skipUnresolved`
option is for authoring previews. The strict parser never honors that option,
even when supplied by an untyped caller, and never returns data on a failed check.
This projection does not restrict access to separately hosted source files.

If your study doesn't use `imports:`, steps 2-3 are no-ops (`rootImports` is empty, `mergedTemplates` is just `root.templates`). The pipeline above accommodates both shapes.

**Hosts that prefer their own parser** (JSON, TOML, DB-backed) can skip `parseTreatmentYaml` and feed already-parsed objects to `resolveImports` directly — just extract the `imports:` array yourself before recursing.

**Important:** The `<Stage>` component and `<Element>` component expect **hydrated** data. If you pass a stage that still contains `{ template: "..." }` objects or `${field}` placeholders, rendering will fail. Always run `fillTemplates()` before passing data to components.

The hydration step also resolves broadcast expansion — a single template with `broadcast: { d0: [...], d1: [...] }` may produce multiple stages or elements via cartesian product. This happens during `fillTemplates()`, not during rendering.

## Launch-Time Pairing Guard

Every treatment declares which intro sequences it may follow (`compatibleIntroSequences:` — required; `[]` means "runs without one"). The host picks the actual pairing at batch launch: batch config selects an `introSequenceName` and a set of treatment names. That's where to call `checkPairing` — after hydration, before creating the batch:

```typescript
import { checkPairing } from "stagebook/validate";

const diagnostics = checkPairing(
  hydrated, // the expanded file from the pipeline above
  { introSequenceName: batchConfig.introSequenceName ?? null },
  batchConfig.treatmentNames,
);
if (diagnostics.length > 0) {
  // Refuse to launch. Diagnostics carry `range: null` (runtime check,
  // no source positions) — render the messages.
  throw new Error(diagnostics.map((d) => d.message).join("\n"));
}
```

Pass `introSequenceName: null` for a batch that launches without an intro sequence — only treatments declaring `compatibleIntroSequences: []` may run that way (map any host-side `"none"` sentinel to `null` before calling). The check verifies that the selected sequence and treatments exist, that every selected treatment lists the selected sequence (the declaration is a constraint — even a treatment that references no intro data may not run after a sequence it doesn't list), and that every reference in each treatment resolves under that specific sequence. Design-time validation checks every _declared_ pairing; `checkPairing` guards that the pairing the batch actually runs is one of them.

## Consent and Debrief Placement

Treatment files declare first-class consent content (#481): a top-level `consent:` array of named arms. Debrief content is **not** a separate field — author it as the trailing steps of `exitSequence` (see below). Stagebook labels and provides the content; the host decides placement and attaches behavior. The seam is the same one you already use for intro and exit steps — the host wraps its own steps around the extracted stagebook steps:

```
[consent] → host checks (attention, equipment) → [introSteps] → [gameStages] → [exitSequence (trailing steps = debrief)] → host wrap-up (QC survey, completion code)
```

- **Consent renders first**, before the host's own onboarding checks. The host selects which arm to render by **name** — a `consentName`-style batch-config field resolved against the top-level `consent:` collection. There is no pairing to validate: consent arms have no treatment-level link (consent is invariant across manipulations), which is why `checkPairing` deliberately takes no `consentName` parameter. Verify only that the configured name exists in the expanded file.
- **Host contract: consent completion is the proof of consent.** Advancing past the consent steps **is** the recorded act of consent, and it authorizes everything downstream (intro, game, exit). The final advancement in the consent steps is the consent gate — reaching/activating it is the consent event, and the saved responses plus that advancement are the proof. That final gated "I consent" submit carries the weight of the whole study's consent; its conditions gating is not cosmetic.
  - **No consent, no proceed.** The host must not render any downstream phase until the consent step's advancement has fired. A participant who doesn't — or can't — complete consent does not enter the study; there is no "partial consent → continue anyway."
  - **Consent is a mandatory, non-skippable precondition** — stronger than ordinary intro/exit steps (which may be conditionally skipped). Treat the consent gate as hard.
  - Consent _withdrawal_ mid-study and granular opt-out are a separate, out-of-scope concern; this contract covers only the entry gate.
- **The debrief is the tail of the exit sequence.** There is no separate `debrief:` field: author debrief content (study purpose, dehoaxing, any "may we use your data?" withdrawal choice) as the final steps of `exitSequence`. The host renders the whole exit sequence **before** its QC survey and completion code, so the completion code stays gated behind the debrief — a participant can't collect the code and leave before finishing the exit sequence. Placing the QC survey after the exit sequence also lets it measure the participant's post-debrief exit state.
- **Responses ride the normal path.** Consent steps save through the same `save()` / `get()` machinery as every other step and flow into the normal export. There is **no separate consent-audit artifact** to produce: the study repo's version plus the saved responses (with their timestamps) are the consent record — the host only needs to keep recording which content version each batch ran. Note that consent keys are audit-only by policy — design-time validation already rejects references to them from any other phase, so nothing downstream can depend on them.
- **Consent is optional.** A file without `consent:` gets the host's existing behavior (its own consent markdown); keep that fallback. A treatment whose `exitSequence` has no debrief steps simply has no debrief — the host may still show its own closing / thank-you screen alongside the completion code.

Consent steps run pre-assignment for a single participant — render them with the same provider shape as intro steps (`position` / `playerCount` undefined, `Date.now()`-based elapsed time).

## Implementing a StagebookProvider

To render Stagebook elements, your platform must implement the `StagebookContext` interface and wrap your component tree with `<StagebookProvider>`.

### The Interface

```typescript
import type { StagebookContext } from "stagebook/components";

const context: StagebookContext = {
  // Look up raw stored values by storage key.
  // Returns the latest raw saved value in a singleton transport array.
  // "scope" is "player" (before assignment), "shared", or a numeric seat string.
  // Return [latestRecord] or []; Stagebook assembles group reads per seat.
  // Stagebook handles DSL reference parsing internally.
  get(key: string, scope?: string): unknown[] {
    // Look up `key` in your state store for the given scope.
  },

  // Write participant data under a DSL-derived key.
  save(key: string, value: unknown, scope?: "player" | "shared"): void {
    // scope "player" = individual state, "shared" = group-visible state
  },

  // Seconds elapsed since the current step started.
  getElapsedTime(): number {
    // Game stages: use your synchronized server timer
    // Intro/exit steps: use Date.now() relative to step start
  },

  // Advance to the next step.
  submit(): void {
    // Intro/exit: call your next() function
    // Game stages: signal readiness, wait for all participants
  },

  // Resolve an asset path to a renderable URL.
  // Paths in treatment files are relative to the treatment file's location.
  // The platform resolves them to actual URLs based on where assets are stored.
  getAssetURL(path: string): string {
    // CDN: resolve relative to treatment file dir, prepend CDN base URL
    // Local dev: resolve relative to treatment file, return local server URL
    // VS Code: resolve to webview URI
  },

  // Fetch text content by path (relative to treatment file).
  // Platform handles resolution, caching, retries, error handling.
  getTextContent(path: string): Promise<string> {
    // CDN: resolve and fetch from CDN
    // Local: resolve and read from filesystem
    // Test: return fixture string
  },

  // Identity and progress
  progressLabel: "game_0_discussion",  // unique step identifier
  playerId: "abc123",
  position: 0,                          // undefined in intro steps
  playerCount: 3,                       // undefined in intro steps
  isSubmitted: false,

  // Optional: platform-provided renderers for service-coupled elements
  renderDiscussion: (config) => <YourVideoComponent {...config} />,
  renderSharedNotepad: (config) => <YourNotepadComponent {...config} />,
};
```

### Wiring It Up

Stagebook provides a `Stage` component that handles all element layout, conditional rendering, and discussion placement. The platform just provides the context and the hydrated stage config:

```tsx
import { StagebookProvider, Stage } from "stagebook/components";
import type { StagebookContext } from "stagebook/components";

function GameStage({ stageConfig, onSubmit }) {
  const context = useYourPlatformContext(); // your platform's hooks

  const scoreContext: StagebookContext = {
    get: (key, scope) => yourLookup(key, scope, context),
    save: (key, val, scope) => yourSave(key, val, scope, context),
    getElapsedTime: () => context.timer.elapsed,
    submit: onSubmit,
    getAssetURL: (path) => `${context.cdnBase}/${path}`,
    getTextContent: (path) =>
      fetch(`${context.cdnBase}/${path}`).then((r) => r.text()),
    progressLabel: context.progressLabel,
    playerId: context.player.id,
    position: context.player.position,
    playerCount: context.playerCount,
    isSubmitted: context.player.isSubmitted,
    renderDiscussion: (config) => <YourVideoComponent {...config} />,
  };

  return (
    <StagebookProvider value={scoreContext}>
      <Stage stage={stageConfig} onSubmit={onSubmit} />
    </StagebookProvider>
  );
}
```

The `Stage` component handles:

- Laying out elements top-to-bottom with appropriate spacing and max-widths
- Two-column layout when a discussion is present (discussion left, elements right)
- Wrapping each element in time, position, and condition-based conditional rendering
- Showing a "waiting for others" message after submission

If you need lower-level control, you can use the `Element` component directly to render individual elements, or the pure element components (e.g., `Prompt`, `Display`) with manual prop wiring.

### The Three Phases

The same `StagebookContext` interface works across all three experiment phases. The platform adapts its implementation:

|                       | Intro (async, solo)       | Game (sync, group)    | Exit (async, solo)       |
| --------------------- | ------------------------- | --------------------- | ------------------------ |
| `position`            | `undefined`               | `0`, `1`, `2`, ...    | same as game             |
| `playerCount`         | `undefined`               | group size            | group size               |
| `get`                 | single-player values only | multi-player values   | multi-player values      |
| `save(..., "shared")` | not available             | writes to group state | writes to group state    |
| `getElapsedTime`      | client-side `Date.now()`  | server-synced timer   | client-side `Date.now()` |
| `submit`              | advance to next step      | signal readiness      | advance to next step     |

Components don't need to know which phase they're in.

## Host Platform Responsibilities

Stagebook draws a deliberate line between **measurement instruments** (its job) and **the page around them** (the host's job). Stage focuses on rendering elements consistently across platforms; everything about how `<Stage>` _sits in your page_ — the surrounding chrome, the scroll model, where assets and state actually live — belongs to the host. This section gathers those responsibilities in one place so the next consuming platform doesn't have to rediscover them.

The boundary table at the end of this section is the canonical summary; the subsections below explain the tricky cases.

### Page chrome

Stagebook does not render page-level chrome. The host is responsible for:

- **Headers, branded backgrounds, footers, navigation.** Render these around `<Stage>`, not inside.
- **In-page progress indicators** (step counters, "stage X of Y" bars). The host knows the global progression; Stage only knows the current step.
- **Layout context.** `<Stage>` doesn't assume anything about its parent's height or scroll model. The host picks: a fixed-height column with internal scroll, or a min-height page that scrolls naturally.

### Page scroll and bottom spacing

`<Stage>` accepts a `scrollMode` prop:

- **`scrollMode="internal"` (default).** Stage owns its own `overflow: auto` wrapper and renders a `<ScrollIndicator>` inside it. Convenient for hosts that want a fixed-height column with internal scroll out of the box.
- **`scrollMode="host"`.** Stage drops the internal scroll container, the bottom padding, and the indicator. Content flows naturally; the host decides what scrolls (the page, a `<main>` element, a custom shell) and is free to mount the publicly exported `useScrollAwareness` + `<ScrollIndicator>` against its own ref.

For most hosts, **`host` mode is the better default** — it lets the page flow naturally and integrates with whatever surrounding chrome you already have. Use `internal` only when you genuinely need Stage to be a fixed-height column.

In `host` mode, the host is also responsible for **bottom-of-stage breathing room**: a small spacer below the stage so participants get a visual cue they've reached the end. Without it, long stages end at a hard scroll-stop and participants have no signal there isn't more content. ~6–8rem is typical; size to your own footer / page chrome.

#### Recommended host setup (host mode)

```tsx
import { useRef } from "react";
import {
  Stage,
  StagebookProvider,
  ScrollIndicator,
  useScrollAwareness,
} from "stagebook/components";

function HostedStage({ stageConfig, context, onSubmit }) {
  // Whatever element scrolls in your layout — could be <main>, the
  // window (pass `null`/document.scrollingElement), or a custom shell.
  // Match `useScrollAwareness`'s `RefObject<HTMLElement | null>` param.
  const scrollRef = useRef<HTMLElement | null>(null);
  const { showIndicator } = useScrollAwareness(scrollRef, {
    resetKey: context.stageId ?? stageConfig.name,
  });

  return (
    <main ref={scrollRef} style={{ overflow: "auto" }}>
      <StagebookProvider value={context}>
        <Stage stage={stageConfig} onSubmit={onSubmit} scrollMode="host" />
      </StagebookProvider>

      {/* Bottom-of-stage breathing room. ~6–8rem is typical; size to
          your own footer / page chrome. Without this, long stages end
          at a hard scroll-stop and participants have no signal they've
          reached the end. */}
      <div aria-hidden="true" style={{ height: "8rem" }} />

      {/* Sticky-bottom indicator that auto-shows when content grows
          off-screen and auto-dismisses when the user scrolls to bottom.
          Position-sticky inside the scroll container, no extra wiring. */}
      <ScrollIndicator visible={showIndicator} />
    </main>
  );
}
```

`scrollMode` defaults to `"internal"`, so existing integrations are unaffected. Migrate at your own pace: add a host-side scroll container + spacer + `<ScrollIndicator>`, then flip the prop.

Pass a stable stage-instance identifier as `resetKey` when the host scroll container survives navigation. Changing it cancels any pending auto-peek and starts the new stage at the top, even when the container has CSS smooth scrolling. Response updates within the same stage should retain the key and the reader's position. If a study repeats stage names, use the host's unique stage ID rather than the name. Internal scroll mode applies this contract using `context.stageId ?? stageConfig.name` automatically.

### Resource resolution (`getAssetURL` and `getTextContent`)

All paths in treatment files are relative to the treatment file's location. Stagebook never resolves them itself — the host's `getAssetURL` and `getTextContent` are the only window into where resources actually live (CDN, local filesystem, VS Code workspace, bundled imports). Two important contract details:

- **`getAssetURL` is synchronous.** Stagebook calls it inline during render (e.g., to set `<img src=...>`, audio source URLs). The host must be able to return a renderable URL without `await` — pre-resolve any async work (signed URL generation, blob URL creation, workspace URI lookup) before mounting the provider, or memoize the resolution so subsequent calls are sync.
- **`getTextContent` is async.** Returns a `Promise<string>`. This is where prompt files, transcripts, and other text content are loaded; the host owns fetching, caching, retries, and error handling.

The asymmetry matters: a host that does async work inside `getAssetURL` (e.g., calling a signed-URL service mid-render) will produce visible flicker, broken images on first render, or React render-loop warnings. If your storage layer is async-only, hydrate a path-to-URL map ahead of provider mount.

See [platform-requirements.md §4 Content Delivery](./platform-requirements.md#4-content-delivery-required) for the full description of both methods.

### State persistence

Stagebook's `save` / `get` are the host's mailbox — Stagebook writes participant data to keys it derives from the treatment file, and reads them back for cross-element resolution and conditional rendering. The host decides what each store actually is:

- **What's local-only vs. server-synced.** Single-player tools may keep everything in React state; multiplayer platforms persist to a server-authoritative store and broadcast mutations to all connected clients.
- **What survives a reload.** State should survive page refreshes — if a participant disconnects and reconnects, their previous responses should still be present. For multiplayer experiments, other participants' state must also be available after reconnection.
- **What's player-scoped vs. shared.** For writes, `save(key, value, scope)` is limited to `"player"` or `"shared"`, and the host routes the write to the appropriate store. For reads, `get(key, scope)` accepts the same two plus a numeric participant seat as a string. `everyone.` reads are assembled by Stagebook from those seats, retaining Missing entries; the host no longer provides an `"all"` scope. See [platform-requirements.md §1 State Management](./platform-requirements.md#1-state-management-required) for the full scope semantics and storage-key patterns.

See the [breaking reference-read migration](./platform-requirements.md#breaking-reference-read-migration-757) for replacing `resolve` / `useResolve`, handling scalar versus group results, and the expanded contract-violation callback. Gate rendering on a ready snapshot and known roster before evaluating `everyone.` references.

Stagebook handles DSL reference parsing internally — the host's `get(key, scope)` is a flat key-value lookup. The host doesn't need to understand reference syntax or nested-path traversal; it only needs to return whatever was last `save()`d under that key.

### What the host owns vs. what Stage owns

|                                                        | Host | Stage |
| ------------------------------------------------------ | ---- | ----- |
| The scroll container (`overflow`)                      | ✅   | —     |
| Bottom-of-stage breathing room                         | ✅   | —     |
| Page header / branded chrome / footers                 | ✅   | —     |
| In-page progress indicators (step counter, etc.)       | ✅   | —     |
| Layout context (fixed-height vs. min-height page)      | ✅   | —     |
| Asset URL resolution (`getAssetURL`, **synchronous**)  | ✅   | —     |
| Text content fetching (`getTextContent`, async)        | ✅   | —     |
| State store (`get` / `save`, scoping, persistence)     | ✅   | —     |
| Storage-key routing (player vs. shared vs. by index)   | ✅   | —     |
| Group formation and position assignment                | ✅   | —     |
| Stage timer and submission coordination                | ✅   | —     |
| Element rendering (prompts, separators, etc.)          | —    | ✅    |
| Per-element max-widths and spacing                     | —    | ✅    |
| Conditional rendering (time / position / conditions)   | —    | ✅    |
| DSL reference parsing and nested-path traversal        | —    | ✅    |
| Submission overlay ("waiting for others")              | —    | ✅    |
| Discussion two-column layout when `discussion:` is set | —    | ✅    |

For the deeper specs behind each row, see [platform-requirements.md](./platform-requirements.md).

## Using Standalone Components

Form components work without StagebookProvider. Use them anywhere in your app:

```tsx
import { Markdown, Button, Separator } from "stagebook/components";

function ConsentPage({ consentText, onAccept }) {
  return (
    <div>
      <Markdown text={consentText} resolveURL={(path) => `/assets/${path}`} />
      <Separator />
      <Button onClick={onAccept}>I Agree</Button>
    </div>
  );
}
```

Components that display images or reference external files accept an optional `resolveURL` prop for path resolution. Inside the experiment flow, the `Element` router passes `getAssetURL` from the provider automatically.

## Utilities Without React

Use schemas and utilities in Node.js, build tools, or server-side code — no React needed:

```typescript
import {
  treatmentFileSchema,
  promptFileSchema,
  compare,
  getReferenceKeyAndPath,
  fillTemplates,
} from "stagebook";

// Validate a treatment
treatmentFileSchema.safeParse(config);

// Evaluate a condition
compare(playerResponse, "isAtLeast", 0.75);

// Parse a reference string
const { referenceKey, path } = getReferenceKeyAndPath(
  "self.prompt.familiarity",
);

// Expand templates
const expanded = fillTemplates({ obj: treatments, templates });
```

## Channel-Order Probe for Group Recordings

A group recording carries one audio channel per participant: multichannel Opus, mapping family 255. Browsers don't agree on the order they decode those channels in. Some permute them by channel count, and which browsers do has changed between versions. So stagebook measures the order in the participant's own browser instead of looking it up ([#663](https://github.com/talkbench/stagebook/issues/663)).

`probeChannelOrder()` from `stagebook/audio-probe` plays seven short calibration assets, one per channel count from 2 to 8, through the path a recording takes: a media element into Web Audio. Each asset's channels carry markers in a known order, so the order they arrive in is the mapping. The probe is silent and usually takes 1 to 3 seconds. Every wait in it is time-limited, so even when the audio stack never responds it settles within about 30 seconds.

**Call it from your start-session click handler.** Browsers start audio only from a user gesture. The probe creates and resumes its `AudioContext` synchronously, before its first `await`, so call it directly in the handler and not after an `await` of your own:

```typescript
import { probeChannelOrder, CAPABILITIES } from "stagebook/audio-probe";

startButton.addEventListener("click", () => {
  void probeChannelOrder().then((probe) => {
    // Store verdict, mappings and detail with the session.
    saveSessionField("channelProbe", probe);
    // Gate on probe.verdict according to your mode (see CAPABILITIES below).
  });
});
```

It never rejects. A browser that can't run the probe gets `verdict: "fail"`, and `detail` says why. Call it once per session, and disable the button while it runs: each call opens its own `AudioContext`, and some browsers cap how many a page may hold.

Any click works, not only a dedicated one: the participant's first click in the session (consent, an intro "Next") can start the probe in the background while they read on. `createChannelProbe()` shares one probe across the session; see [Waiting for the probe](#waiting-for-the-probe).

| Field              | Meaning                                                                                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verdict`          | `"pass"` only if, at every count, each decoded channel carried its marker and nothing else                                                                                                                                                          |
| `mappings`         | Keyed by channel count, 2 to 8. `mappings[C][d]` is the source channel this browser delivers on decoded channel `d` of a C-channel recording. `null` for a count that failed. Never apply one count's mapping to a recording with a different count |
| `detail`           | Keyed by channel count: `asset` (the calibration asset's `artifactId` and `sha256`), `failure` (`reason`, `message` and, when particular channels are at fault, `channels`; or `null`), and `report` (what was measured on each channel, or `null` if the asset never finished playing)                 |
| `stagebookVersion` | The stagebook release that measured it                                                                                                                                                                                                              |
| `elapsedMs`        | Time from the call to the verdict                                                                                                                                                                                                                   |

Failure reasons: `unsupported` (no Web Audio or AudioWorklet, not a secure context, or the worklet blocked by your CSP), `playback` (the asset couldn't play, including when your CSP blocks `blob:` media, or when the probe wasn't started from a user gesture), `timeout` (the audio context never started, as with no output device, or an asset didn't finish within 10 seconds), `channel-count`, `marker-missing`, `extra-signal` and `coincident-markers`.

Measured verdicts (October 2026): Chrome, Chromium and Firefox pass. Safari fails, because it plays a recording's stereo AAC fallback track instead of its multichannel Opus track.

**Store `verdict`, `mappings` and `detail` with the session.** Then the order used to present each recording can be audited later, against the browser and the stagebook release that measured it. The result is reported by the participant's browser, so validate it on your server before you store it or rely on it. Check that `verdict` is `"pass"` or `"fail"`, that the keys are 2 to 8, that each non-null mapping is a permutation of `0` to `C − 1`, and that the size is bounded.

**`CAPABILITIES` describes the bundled release**, so key your gate mode on it rather than on a flag of your own. In this release it is `{ channelProbe: true, perSpeakerTracks: true }` (Release B). Hosts serving group recordings must enforce a passing verdict before starting annotation. Release A (v0.34.0) exposed the probe with `perSpeakerTracks: false` for a record-only rollout; upgrading requires the mapping and gate integration below.

**Requirements:**

- **A secure context.** AudioWorklet is available only over HTTPS or on `localhost`. Elsewhere the probe fails with `unsupported`.
- **Content-Security-Policy.** If you set one, allow `blob:` in `media-src`, because the assets play from blob URLs. The probe's AudioWorklet module is a script: either serve it as a file and pass `workletUrl`, or allow `blob:` scripts. See [AudioWorklet modules under a Content-Security-Policy](#audioworklet-modules-under-a-content-security-policy).
- **No network access.** The assets are embedded in the `stagebook/audio-probe` bundle (about 185 kB of base64), so nothing is fetched. The main and `stagebook/components` bundles don't include them.

### Decode check: capability without a click

`checkMultichannelDecode()` from `stagebook/audio-probe` answers a narrower question than the probe: can this browser decode a group recording's multichannel Opus track at all? It decodes the same seven calibration assets with `decodeAudioData` in an `OfflineAudioContext`, and judges the decoded channels with the probe's own analysis. It needs **no user gesture**, so a host can run it as soon as a participant arrives and turn away a browser that can't present per-speaker tracks before anything is reserved for them ([#840](https://github.com/talkbench/stagebook/issues/840)).

```typescript
import { checkMultichannelDecode } from "stagebook/audio-probe";

const decode = await checkMultichannelDecode();
if (decode.verdict === "fail") showUseChromeOrFirefox(decode);
```

Nothing plays, so it is silent. It loads no AudioWorklet, so it needs no Content-Security-Policy setup, and it never rejects.

The result has `verdict`, `detail`, `stagebookVersion` and `elapsedMs`, shaped like the probe's, and **no `mappings`**. It does not measure channel order: decoding and playback are separate code paths in a browser, and only playback measures the order a recording will be heard in. So keep using `probeChannelOrder()` for the order. A decode result passed as `channelProbe` counts as no probe, because it has no mappings.

Its failure reasons are the probe's, plus `decode` (`decodeAudioData` rejected an asset). Measured on 2026-11-13: Chromium 147 and Firefox 148 pass. WebKit 26.4 fails, because it decodes the stereo AAC fallback track: at 2 channels the channel count matches, so it fails on `marker-missing`, and at 3 to 8 on `channel-count`. A check that only counted channels would let WebKit's 2-channel decode through, which is why the markers are checked.

### AudioWorklet modules under a Content-Security-Policy

Stagebook loads two AudioWorklet modules:

| Module                                      | Loaded by                                                               | How you pass its URL                                |
| ------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------- |
| `stagebook/worklets/channel-count.js`       | Every `mediaPlayer` with a linked `timeline`, and every group recording | `channelCountWorkletUrl` on your `StagebookContext` |
| `stagebook/worklets/channel-order-probe.js` | `probeChannelOrder()`                                                   | `probeChannelOrder({ workletUrl })`                 |

If you pass no URL, each module loads from a `blob:` URL built in the page. That needs no setup, and it is what happens on a page with no Content-Security-Policy.

A policy changes this. A worklet module is a script, so the directive that governs scripts applies (`script-src-elem` if you set it, else `script-src`, else `default-src`), and it refuses `blob:` unless you list it. The result does not look like a policy problem. Every timeline shows "This recording's speaker tracks cannot be presented reliably", and the probe fails with `unsupported`. The `ChannelLayoutError` passed to `onElementError` and the probe's `failure.message` both say how the module was loaded and what to change.

**Serve the files and pass their URLs.** Then `script-src 'self'` is enough. With Vite:

```typescript
import channelCountWorkletUrl from "stagebook/worklets/channel-count.js?url&no-inline";
import probeWorkletUrl from "stagebook/worklets/channel-order-probe.js?url&no-inline";

const context: StagebookContext = { ...rest, channelCountWorkletUrl };

startButton.addEventListener("click", () => {
  void probeChannelOrder({ workletUrl: probeWorkletUrl }).then(saveProbe);
});
```

- **Keep `no-inline`.** Vite turns a file this small into a `data:` URI, which your policy refuses just as it refuses `blob:`.
- **Without a bundler that emits assets,** copy the two files from `node_modules/stagebook/dist/worklets/` into your static files at build time and pass their paths.
- **Take the files from the installed package** on every build. They belong to the release you render with; don't keep a hand-made copy.
- **Use plain URLs, with no token or signature.** A URL you pass appears in failure messages, including the probe result you store with the session.
- **If you serve them from another origin,** add that origin to the script directive and send CORS headers for the files. Browsers fetch worklet modules with CORS.

The alternative is to allow `blob:` in the script directive. That lets any blob your origin creates run as a script, so weigh it if you keep a strict policy.

Both modules also need a secure context: AudioWorklet is available only over HTTPS or on `localhost`. A media player with no timeline and no channel mapping loads no worklet.

### Supplying participant tracks (Release B)

Group recordings move to the new sidecar format as they are recomposed. Hosts must accept both formats. Read `sidecar.metadata.audio_channel_mapping` first (`compose_group` 4.0.0 and later), then fall back to `sidecar.audio_channel_mapping` (3.x). The entries (`index`, `role`, `position`) and their order are unchanged.

The host validates the mapping and supplies two `StagebookContext` fields:

```typescript
import { checkChannelLayout } from "stagebook";
import type { StagebookContext } from "stagebook/components";

// At task construction, read the sidecar belonging to the exact served MP4.
const mapping =
  sidecar.metadata?.audio_channel_mapping ?? sidecar.audio_channel_mapping;
if (mapping == null) throw new Error("Missing group channel mapping");
const diagnostics = checkChannelLayout({ mapping });
if (diagnostics.length) throw new Error(JSON.stringify(diagnostics));

const audioContext: Pick<
  StagebookContext,
  "getChannelMapping" | "channelProbe"
> = {
  getChannelMapping: (file) =>
    file === "asset://room/recording.mp4" ? mapping : undefined,
  channelProbe: session.channelProbe,
};
```

`file` is the authored `mediaPlayer.file`, before URL resolution or path encoding. Return `undefined` only for ordinary media. Pass the session's actual probe result; do not synthesize identity permutations. Keep the mapping and probe immutable while the recording is presented. Stagebook does not fetch sidecars or store session-level calibration itself.

`checkChannelLayout({ mapping })` is React-free and can run on the server. The mapping must have 1–8 entries, indices exactly 0..C−1, only `participant` roles, distinct non-negative integer positions, and non-empty strings for supplied labels. Legacy `mix_left` / `mix_right` roles fail with a re-compose diagnostic. Including a `probe` property, even `undefined`, additionally requires a passing verdict and a permutation for this recording's count when C ≥ 2. A single participant needs no probe in the player; the host's session admission policy remains its responsibility.

Stagebook widens the splitter to C channels and uses the count-specific calibration to put tracks in ascending participant-position order. All channels play into both ears at 1/C each, including when no Timeline is present. Each track uses its supplied label or a localized “Track 1…N”; raw positions are never default labels. `timeline.trackLabels` is ignored for group recordings.

With `selectionScope: track`, group Timeline records use **`position`**, not `track`. For example, if the participant positions are 0 and 5, marking the second row saves `{ time: 1.2, position: 5 }`. All-track marks have neither field. Ordinary media continues to save row-number `track`. On restoration, group marks are located by position; legacy row-number marks and positions absent from the recording are discarded, never guessed or reassigned. Migrate older annotations explicitly if they must be restored.

**Refusal boundaries:**

1. At task construction, the host must refuse a group recording if neither sidecar location supplies a mapping or if the selected mapping fails validation. Bind the validated mapping to the exact media served.
2. Before presenting a group recording, the session needs a passing probe, stored with the session. Either enforce it at session start, or check capability without a click at entry (`checkMultichannelDecode()`) and let the player wait for the probe ([Waiting for the probe](#waiting-for-the-probe)).
3. In the renderer, invalid group layouts or calibration replace the player and Timeline with a localized error and prevent Timeline writes. `onElementError` receives a `ChannelLayoutError` whose `diagnostics` contains stable codes and developer-facing messages; `errorInfo.componentStack` is empty because this is a controlled refusal.

As a backstop, any MediaPlayer with an attached Timeline observes the decoded channel count through an AudioWorklet, even when `showWaveform: false`. More than two decoded channels without a mapping are refused. This also refuses ordinary surround audio used with a Timeline. The check runs once audio signal reaches the worklet; it cannot identify an omitted mapping on mono/stereo recordings, or a browser's stereo fallback. **The host's missing-mapping check is essential.** Monitor setup failures also refuse annotation. Group playback checks that the observed count matches the supplied mapping.

### Waiting for the probe

A host doesn't have to finish the probe before a group recording renders ([#841](https://github.com/talkbench/stagebook/issues/841)). Make one runner per session with `createChannelProbe()`, start it from the participant's first click, and give it to the context as `requestChannelProbe`:

```typescript
import { createChannelProbe } from "stagebook/audio-probe";

const runProbe = createChannelProbe({ workletUrl: probeWorkletUrl });

// The participant's first click anywhere in the session.
document.addEventListener(
  "click",
  () => void runProbe().then(saveSessionProbe),
  { once: true, capture: true },
);

const context: StagebookContext = {
  ...rest,
  channelProbe: session.channelProbe, // updated by saveSessionProbe
  requestChannelProbe: () => {
    const pending = runProbe();
    void pending.then(saveSessionProbe);
    return pending;
  },
};
```

Each call to the runner returns the probe still running if there is one, the passing result once one has passed, and otherwise starts a new probe inside the caller's click.

**Store every result `requestChannelProbe` delivers**, as the wrapper above does. The player presents the recording from the result it receives, so annotations made on it depend on that probe even if the host never passes it back as `channelProbe`. The promise must also settle: one that never does leaves the player waiting. `createChannelProbe()` always settles, because every step of the probe has a time limit.

When a group recording with two or more channels renders before `channelProbe` has passed, and the host supplied `requestChannelProbe`, the player shows a short notice and a **Prepare audio** button in place of the refusal. A linked Timeline shows that speaker tracks will appear once the audio is ready, and saves nothing until then (`PlaybackHandle.annotationPending`). Then:

- If the host's `channelProbe` passes in the meantime, the player appears without a click.
- Otherwise the button's click calls `requestChannelProbe()`, which joins the running probe or starts a new one, and the player appears when it passes.
- If that result fails, or the promise rejects, the player shows the usual channel-layout refusal. It doesn't offer another try, though a later passing `channelProbe` still replaces the refusal. This is per player: another group recording on the same stage that hasn't asked yet still offers **Prepare audio**.

Without `requestChannelProbe`, a recording with no passing probe is refused as before. One-channel recordings and ordinary media never wait.

The player-side channel check needs a secure context, as the probe does. Under a Content-Security-Policy it also needs `channelCountWorkletUrl` or permission for `blob:` scripts; see [AudioWorklet modules under a Content-Security-Policy](#audioworklet-modules-under-a-content-security-policy). Ordinary playback without a Timeline does not start this check. A silent or audio-free source provides no signal from which to verify its count.

Store the probe result, channel mapping and recording identity alongside annotations in the host. See [annotator #338](https://github.com/talkbench/annotator/issues/338) and [#226](https://github.com/talkbench/annotator/issues/226). The player cannot establish which file a structurally valid sidecar originally described.

## Render Slots for Service-Coupled Elements

Some elements depend on external services or platform-specific libraries. Stagebook validates the config, manages layout and conditional rendering, and handles data storage — but your platform supplies the actual component via render props on the provider.

### Survey instruments — no slot

> **Breaking change ([#669](https://github.com/talkbench/stagebook/issues/669)).** The `renderSurvey` slot and the `type: survey` element it served are gone. Delete any `renderSurvey` implementation from your `StagebookContext` — the field no longer exists on the type, so a leftover implementation is a compile error. Stagebook no longer writes `survey_<name>` storage keys, and `<position>.survey.*` references fail validation. Studies pinned to earlier releases are unaffected: each study runs one Stagebook version, and stored survey results from those studies need no conversion.

Survey instruments are now prompt modules: a `.stagebook.yaml` of `contentType: elements` templates whose items are ordinary `prompt` elements, imported with `imports:` and invoked with `template:`. Stagebook renders them through the `prompt` path, stores each item under `prompt_<name>`, and exposes them to conditions and `display` elements as `<position>.prompt.<name>` — nothing for the host to implement, and the same instrument renders identically on every host. See [Survey instruments](../researcher/elements.md#survey-instruments) for the authoring side and the migration table. Composite scores that a survey library used to compute inside `onComplete` are the subject of [#299](https://github.com/talkbench/stagebook/issues/299).

### Discussion

Video calls and text chat are tightly coupled to external services (Daily.co, Twilio, etc.). Stagebook handles the two-column layout, position-based visibility, and breakout room config, but the platform provides the actual communication component.

```typescript
const context: StagebookContext = {
  renderDiscussion: (config) => {
    if (config.chatType === "video") {
      return <DailyVideoCall {...config} />;
    }
    return <TextChat {...config} />;
  },
};
```

The `config` parameter is the full `discussion` object from the treatment YAML, including `chatType`, `showNickname`, `showTitle`, `rooms`, `layout`, etc. Your component receives all the configuration and implements the service integration.

### Shared Notepad

Collaborative text editors (e.g., a Yjs-backed CodeMirror, or Etherpad) are used by `shared: true` open-response prompts. (The standalone `sharedNotepad` element type was removed in #250.)

```typescript
const context: StagebookContext = {
  renderSharedNotepad: ({
    padName,
    defaultText,
    rows,
    ariaLabelledBy,
    onLocalEdit,
    onRemoteChange,
    onBlur,
  }) => (
    <YourCollaborativeEditor
      padName={padName}
      placeholder={defaultText}
      rows={rows}
      aria-labelledby={ariaLabelledBy}
      onLocalEdit={onLocalEdit}
      onRemoteChange={onRemoteChange}
      onBlur={onBlur}
    />
  ),
};
```

`ariaLabelledBy` is the id of the element that names the prompt: its visible body, or for a `body: none` prompt a hidden element holding its `ariaLabel`. Set it as the `aria-labelledby` of the element that receives focus (for CodeMirror, the content element via `EditorView.contentAttributes`), so the editor has an accessible name.

`defaultText` carries the prompt file's `> ` placeholder lines and is **placeholder-only**: render it as ephemeral hint text (e.g. a CodeMirror `placeholder()` extension) that disappears once anyone types. Do not seed it into the shared document — it is never part of the saved/exported value, matching how non-shared open-response prompts treat placeholder text.

Implement these callbacks in the collaborative editor's update listener:

- `onLocalEdit(text)`: report this participant's own document transactions only,
  passing the current merged text, including an empty string after deletion.
- `onRemoteChange(text)`: report remote document changes with the current merged
  text. For Yjs/CodeMirror, classify `yCollab`-annotated sync transactions as
  remote; never report them as local edits.
- `onBlur(text)`: report the latest merged text when the editor loses focus.

Stagebook owns the commit timing and calls
`save("prompt_<name>", record, "shared")`. A local batch commits after 2 seconds
quiet or 5 seconds maximum wait. Remote updates refresh that batch's text
without restarting either deadline, so a delayed timer reads the latest merge.
Blur flushes a pending local edit immediately; an idle blur saves nothing.
Unmount cancels pending work without flushing. Shared records have empty
`debugMessages`; shared open-response records omit `isValid`.

A participant who has never edited does not write in response to remote changes.
After a local commit, a late merge can reveal that the saved snapshot was stale.
Stagebook then schedules a corrective batch with the same 2-second quiet and
5-second maximum cadence. Further remote changes coalesce into that batch;
they do not cause a save per keystroke. This correction is the exception to
remote changes only refreshing pending text. Several prior typists can each
produce a correction; their merged snapshots may be duplicates. A local edit
during correction becomes a local batch and keeps the existing maximum deadline.
Blur alone does not flush a correction-only batch.

The host keeps its stage-end pull as the final snapshot and uses the same pure
record builder as Prompt:

```typescript
import { buildPromptRecord, promptFileSchema } from "stagebook";

const { metadata, body, responseItems } =
  promptFileSchema.parse(promptMarkdown);
const record = buildPromptRecord({
  metadata,
  name: padName,
  file: promptPath,
  shared: true,
  body,
  responses: responseItems,
  value: finalMergedText,
  step: progressLabel,
  stageTimeElapsed: elapsedSeconds,
});
save(`prompt_${padName}`, record, "shared");
```

The builder performs no I/O and imports no React. Equal inputs produce the same
record shape for browser commits and the final pull. These full snapshots have
the same trust boundary as solo answers. The void-returning `save` contract does
not acknowledge delivery or order server mutations; hosts remain responsible
for transport ordering and any submission-settle behavior. A host may add a
Yjs state-vector guard inside its own `save` implementation.

### Shared numeric responses

A `shared: true` prompt with `type: numericResponse` uses the optional
`renderSharedNumericResponse` slot and the coedit service. It never uses
`renderSharedNotepad`: a free-text fallback would produce the wrong record type.
Without this slot, Prompt shows an error callout and invokes
`onContractViolation`. Stagebook still renders the body and Required marker.

The host renders a single-line collaborative field with affixes and an
end-aligned feedback row followed by its Shared chip. Use the format,
constraints, input mode, and bound filtering/feedback helpers supplied by
Stagebook. The number reads left to right; labels follow the page's reading
order. The field's accessible name comes from the prompt body, and its
accessible description includes the affixes and feedback.

The exported `SharedNumericResponseConfig` contains:

| Field | Contract |
| --- | --- |
| `name` | Selects the shared document and `prompt_<name>` record |
| `constraints` | Stagebook's `NumericConstraints` (`required`, `min`, `max`, `integer`) |
| `prefix?`, `suffix?` | Plain-text affixes, rendered with isolated direction |
| `required` | Boolean for `aria-required`; Stagebook renders the marker |
| `numberFormat` | Effective `{ decimal, grouping }` for this live shared answer |
| `inputmode` | `"numeric"` or `undefined`; omit the attribute for the default keyboard |
| `ariaLabelledBy` | ID for the input's `aria-labelledby`: the prompt body, or a hidden `ariaLabel` element for `body: none` |
| `filterInsertion(change)` | Bound `(NumericInsertion) => NumericInsertionResult`; returns the accepted text and selection, plus `accepted` / `refused` |
| `getFeedback(entry, revealProblems)` | `{ state: "neutral" \| "valid" \| "problem", text: string }`; `text` is localized plain text including its symbol, rendered without recreating messages in the host |
| `onLocalEdit`, `onRemoteChange`, `onBlur` | Each takes the current merged string, including `""` |

The host keeps `revealProblems` for the current participant: set it on blur,
clear it only after an accepted own edit, and preserve it across refocus and
remote updates. Render feedback without `aria-invalid`, an alert role, or a
live region. A refused insertion pulses the field, with a static glow under
reduced motion.

Apply insertion filtering to this participant's own inserted text, including
completed IME composition, autofill, and dictation. Remote changes and
collaborative undo pass through untouched. Block paste and drop. Do not emit
a local-edit callback for a refused insertion, and do not clear a blur-visible
problem in response to remote edits. Only an accepted local edit clears it.
Per-participant shared typing telemetry remains future work.

Report `onLocalEdit(text)`, `onRemoteChange(text)`, and `onBlur(text)` with the
latest merged text, exactly as in the [shared notepad contract](#shared-notepad).
Stagebook owns browser commits and bounded late-merge corrections. Numeric
shared records include `entry`, `numberFormat`, a parsed `value` when available,
and the group's `isValid`; their `debugMessages` are empty. An over-limit entry
is invalid, and the builder retains no more than 1,000 raw characters.

**Live format consistency.** A saved shared answer pins its number format for
the live document across edits and across participants. Do not switch one
participant to a new host override on their first edit: the same shared text
must have the same meaning on every screen. A solo restored answer instead
keeps the saved format until its first accepted edit, then adopts the current
host format. The shared pin comes from client state and serves display
consistency; it is not a trusted server-side guarantee.

**Final snapshot.** Pull the final merged text and construct the record with
the same pure builder, resolving the current trusted host format for this write:

```typescript
import {
  buildPromptRecord,
  promptFileSchema,
  resolveNumberFormat,
} from "stagebook";

const { metadata, body, responseItems } =
  promptFileSchema.parse(promptMarkdown);
if (metadata.type !== "numericResponse") {
  throw new TypeError("Expected a numeric prompt");
}
const record = buildPromptRecord({
  metadata,
  name: promptName,
  file: promptPath,
  shared: true,
  body,
  responses: responseItems,
  entry: finalMergedText,
  numberFormat: resolveNumberFormat(sessionLocale, hostMessages),
  step: progressLabel,
  stageTimeElapsed: elapsedSeconds,
});
save(`prompt_${promptName}`, record, "shared");
```

If current host configuration differs from the live document's saved format,
this trusted recomputation can interpret the text differently. Compare any
client-written format with the host format and mark a mismatch as suspect;
do not use it to choose the trusted parser format. See the
[analysis recomputation example](api-reference.md#numeric-entries-and-number-formats).
Concurrent edits can merge into a number nobody typed. The existing void `save`
contract still makes no delivery-order or submission-settle guarantee.

### Progressive adoption

Render slots are optional integrations, but a study that uses one requires
its support. Shared numeric prompts explicitly report missing support instead
of silently falling back to text. Hosts can add integrations progressively,
then check the services required by the selected study before launch.
