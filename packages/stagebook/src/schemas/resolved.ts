/**
 * Resolved (post-hydration) schemas for component consumption.
 *
 * These schemas describe what treatment data looks like AFTER template
 * expansion — no template contexts, no ${field} placeholders. They provide
 * proper TypeScript types for Stage, Element, and other component props.
 *
 * The full schemas in treatment.ts (with altTemplateContext wrappers) are
 * used for validating raw treatment files. These resolved schemas are used
 * by rendering components that only see hydrated data.
 * Hosts use safeParseResolvedTreatmentFile to validate the filled tree and
 * obtain the sanitized output to publish, rather than sending authoring data.
 */
import { validateTreatmentFileReferences } from "./validateReferences.js";
import { z } from "zod";
import { checkExpressionTypes } from "./expressionTypes.js";
import type { PromptFileType } from "./promptFile.js";
import type { HostSchemaOptions } from "./hostRecords.js";
import { createExpressionSchemas, type ExpressionNode } from "./expression.js";
import type { ExpressionReference } from "../expressions/evaluateExpression.js";
import { localeSchema } from "./primitives.js";
import {
  nameSchema,
  durationSchema,
  displayTimeSchema,
  hideTimeSchema,
  positionSchema,
  showToPositionsSchema,
  hideFromPositionsSchema,
  discussionSchema,
  promptFilePathSchema,
  validateConditionRules,
  validateGameStageNames,
  groupExclusionSchema,
  validateIntroReferencePositions,
  validComparators,
  type DiscussionType,
  type DiscussionRoomType,
  type LayoutFeedType,
  type LayoutDefinitionType,
  SURVEY_ELEMENT_REMOVED_MESSAGE,
  finiteSecondsSchema,
  checkDisplaySource,
  mediaPlayerSchema,
  timelineSchema,
} from "./treatment.js";

// Detects `${field}` placeholders that survived `fillTemplates` —
// either because the field wasn't bound or because a typo broke
// the substitution. Used by the resolved-stage superRefine below
// to flag any stringly field that should have resolved to a
// literal by the time we reach the post-fill schema.
const FIELD_PLACEHOLDER_RE = /\$\{[^}]*\}/;

// The sweep uses the NARROW placeholder grammar (identifier bodies only),
// matching `fillTemplates` (FIELD_PLACEHOLDER_REGEX in templates/). A leak is
// specifically an `${identifier}` that fillTemplates WOULD have substituted but
// didn't (unbound field). A literal like `buttonText: "${form.id}"` (dot body)
// is never a fill placeholder, so it must NOT be flagged (#568 review).
const SWEEP_PLACEHOLDER_RE = /\$\{[a-zA-Z0-9_]+\}/;

// #568 — resolved placeholder-leak sweep. The per-field resolved guards
// (prompt.file, rooms/feeds, showTitle/showNickname) only cover slots
// someone explicitly checked, and slots whose resolved type is a
// number/array reject a surviving `"${x}"` by type mismatch. But
// *string-typed* slots — condition `value` (equals/includes/matches),
// element `url`/`displayText`/`reference`/`helperText`/`buttonText`/
// `altText`, `urlParams[].value` — accept `"${x}"` as a
// structurally valid string and let it through silently, so at runtime a
// condition compares against the literal `"${x}"` and never matches, or a
// truthy string inverts a flag. This walks the whole filled tree and
// reports any surviving `${…}` in any string, tagged
// `unresolved-placeholder` (so `skipUnresolved` still filters it in
// authoring contexts). Mirrors the annotator's hand-rolled global scan
// (`resolveTask`); see the sweep issue. Findings are deduped against the
// per-field guards in `validateResolvedTreatmentFile` so a leak is
// reported once, preferring the guard's more specific message.
function collectPlaceholderLeaks(
  node: unknown,
  path: (string | number)[],
  out: { path: (string | number)[]; token: string }[],
): void {
  if (typeof node === "string") {
    const match = SWEEP_PLACEHOLDER_RE.exec(node);
    if (match) out.push({ path, token: match[0] });
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) =>
      collectPlaceholderLeaks(item, [...path, index], out),
    );
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      // Skip the file-level `templates:` / `imports:` blocks. Template
      // definitions are a lookup table (not runtime content) and legitimately
      // contain `${field}` placeholders; the resolved schema tolerates a
      // not-yet-stripped tree (`templates: z.unknown()`), so the sweep must
      // too, or it false-positives on every placeholder in a definition
      // (#568 review). Only skipped at the top level (path.length === 0) —
      // no nested runtime object carries these keys.
      if (path.length === 0 && (key === "templates" || key === "imports")) {
        continue;
      }
      collectPlaceholderLeaks(value, [...path, key], out);
    }
  }
}

// ----------------------------------------------------------------
// Resolved condition — no template placeholders in values
// ----------------------------------------------------------------

const resolvedExpressions = createExpressionSchemas({ mode: "resolved" });
const resolvedConditionSchema = resolvedExpressions.expressionSchema;
const resolvedConditionsSchema =
  resolvedExpressions.conditionsSchema.optional();

/** The schema validates each operator's roles. This structural AST type keeps
 * every validated expression form available without a second operator grammar. */
export type ResolvedConditionNode = ExpressionNode;
export type ResolvedConditionLeaf = {
  reference: ExpressionReference;
  comparator: (typeof validComparators)[number];
  value?: unknown;
};

// ----------------------------------------------------------------
// Resolved element — concrete type union, no placeholders
// ----------------------------------------------------------------

const resolvedElementBaseSchema = z.object({
  // The type is otherwise left open here (the pre-fill discriminated union
  // is the authority on the element vocabulary), but the removed `survey`
  // element is rejected explicitly so a `type: ${kind}` template that fills
  // to `survey` fails in the resolved pass too — the pass the editor
  // pipeline surfaces (#669).
  type: z
    .string()
    .refine((t) => t !== "survey", { message: SURVEY_ELEMENT_REMOVED_MESSAGE }),
  name: nameSchema.optional(),
  file: z.string().optional(),
  displayTime: displayTimeSchema.optional(),
  hideTime: hideTimeSchema.optional(),
  showToPositions: showToPositionsSchema.optional(),
  hideFromPositions: hideFromPositionsSchema.optional(),
  conditions: resolvedConditionsSchema,
  tags: z.array(z.string()).optional(),
  // Allow additional fields for specific element types
  shared: z.boolean().optional(),
  buttonText: z.string().optional(),
  url: z.string().optional(),
  displayText: z.string().optional(),
  helperText: z.string().optional(),
  reference: z.string().optional(),
  text: z.union([z.string(), z.number()]).optional(),
  // Timer time fields are checked for finiteness only. The mediaPlayer time
  // fields (below) also mirror the authoring sign checks, because a filled
  // `${field}` placeholder skips them — so hosts that run only this schema
  // still catch a filled negative value.
  startTime: finiteSecondsSchema.optional(),
  endTime: finiteSecondsSchema.optional(),
  warnTimeRemaining: finiteSecondsSchema.optional(),
  style: z.enum(["thin", "regular", "thick", ""]).optional(),
  width: z.number().optional(),
  // image alt text (#536) — the resolved (post-fill) form the runtime reads.
  altText: z.string().optional(),
  urlParams: z
    .array(
      z.object({
        key: z.string(),
        value: z.union([z.string(), z.number(), z.boolean()]).optional(),
        reference: z.string().optional(),
      }),
    )
    .optional(),
  // mediaPlayer fields
  playback: mediaPlayerSchema.shape.playback,
  syncToStageTime: z.boolean().optional(),
  submitOnComplete: z.boolean().optional(),
  autoplay: z.boolean().optional(),
  playVideo: z.boolean().optional(),
  playAudio: z.boolean().optional(),
  captionsFile: z.string().optional(),
  startAt: finiteSecondsSchema.nonnegative().optional(),
  stopAt: finiteSecondsSchema.positive().optional(),
  allowScrubOutsideBounds: z.boolean().optional(),
  stepDuration: finiteSecondsSchema.positive().optional(),
  pauseWhen: mediaPlayerSchema.shape.pauseWhen,
  resumeOnReturn: mediaPlayerSchema.shape.resumeOnReturn,
  rewindOnResume: mediaPlayerSchema.shape.rewindOnResume,
  controls: z
    .object({
      playPause: z.boolean().optional(),
      seek: z.boolean().optional(),
      step: z.boolean().optional(),
      speed: z.boolean().optional(),
    })
    .optional(),
  // Timeline fields must survive the same projection used for participant
  // publication. Reuse authoring declarations; these slots have no templates.
  source: timelineSchema.shape.source.optional(),
  selectionType: timelineSchema.shape.selectionType.optional(),
  selectionScope: timelineSchema.shape.selectionScope,
  multiSelect: timelineSchema.shape.multiSelect,
  showWaveform: timelineSchema.shape.showWaveform,
  trackLabels: timelineSchema.shape.trackLabels,
});

// Post-fill validation contract (#398). After `fillTemplates`, the
// `file:` on a prompt element must:
//   1. Carry no unresolved `${field}` placeholder (annotator/host left
//      a slot unbound — would surface to the participant as a broken
//      file path).
//   2. End in `.prompt.md` (mirrors the pre-fill `promptFilePathSchema`
//      from treatment.ts — the pre-fill check is now relaxed for
//      `${...}`-containing strings, so this is where the strict
//      enforcement actually lives).
//
// Other stringly fields (`url`, `displayText`, `reference`, etc.) are
// NOT checked for placeholders here yet — the file path was the
// immediate motivation (#398). Adding the same placeholder-leak guard
// to those is a follow-up sweep once the pattern is proven.
export const resolvedElementSchema = resolvedElementBaseSchema.superRefine(
  (data, ctx) => {
    if (data.type === "display") {
      checkDisplaySource(data, ctx);
    }
    if (data.type === "prompt" && typeof data.file === "string") {
      if (FIELD_PLACEHOLDER_RE.test(data.file)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["file"],
          message: `prompt.file contains an unresolved \`${data.file}\` placeholder. The template field was not bound during fillTemplates — check the broadcast row, additionalFields, or annotator binding.`,
          // Callers in authoring contexts (e.g. the VS Code extension)
          // can filter these out via `skipUnresolved: true` on
          // `validateResolvedTreatmentFile` — placeholders are
          // expected when the host hasn't bound fields yet.
          params: { reason: "unresolved-placeholder" },
        });
        return;
      }
      const fileCheck = promptFilePathSchema.safeParse(data.file);
      if (!fileCheck.success) {
        for (const issue of fileCheck.error.issues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["file", ...issue.path],
            message: issue.message,
          });
        }
      }
    }
  },
);
export type ResolvedElementType = z.infer<typeof resolvedElementSchema>;

// ----------------------------------------------------------------
// Resolved stage — concrete duration, resolved elements
// ----------------------------------------------------------------

// `discussionSchema` accepts `${field}` placeholders for `rooms` and
// `layout.feeds` (#284) so authors can template-fill those slots. The
// resolved-shape contract is "no placeholders survive substitution," so
// we add a superRefine here that flags any placeholder string still
// present after fillTemplates ran. Catches typos and missing fields
// that would otherwise reach runtime components.
const resolvedDiscussionSchema = discussionSchema
  .superRefine((data, ctx) => {
    if (typeof data.rooms === "string") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rooms"],
        message: `discussion.rooms is an unresolved \`${data.rooms}\` placeholder. The template field was not bound during fillTemplates — check the broadcast row or additionalFields.`,
        params: { reason: "unresolved-placeholder" },
      });
    }
    // `showNickname` / `showTitle` accept a `${field}` placeholder pre-fill
    // (#565). A string reaching the resolved shape means the template field was
    // never bound — flag it instead of letting the widened `boolean | string`
    // type carry a placeholder into a runtime component.
    for (const flag of ["showNickname", "showTitle"] as const) {
      if (typeof data[flag] === "string") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [flag],
          message: `discussion.${flag} is an unresolved \`${data[flag]}\` placeholder. The template field was not bound during fillTemplates — check the broadcast row or additionalFields.`,
          params: { reason: "unresolved-placeholder" },
        });
      }
    }
    if (data.layout && typeof data.layout === "object") {
      for (const [seat, layoutDef] of Object.entries(data.layout)) {
        if (
          layoutDef &&
          typeof layoutDef === "object" &&
          "feeds" in layoutDef &&
          typeof layoutDef.feeds === "string"
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["layout", seat, "feeds"],
            message: `discussion.layout[${seat}].feeds is an unresolved \`${layoutDef.feeds}\` placeholder. The template field was not bound during fillTemplates.`,
            params: { reason: "unresolved-placeholder" },
          });
        }
      }
    }
  })
  // Narrow the schema's OUTPUT type (not just runtime-refine) so schema-derived
  // resolved types (`ResolvedStageType`/`ResolvedTreatmentType`) expose the same
  // narrowed `discussion` as `StageConfig`/`ViewerStep` — no cast needed at the
  // seam (#570 review). Sound because the superRefine above rejects any string
  // in `showTitle`/`showNickname`/`rooms`/`layout[].feeds`, so a passing value
  // already matches `ResolvedDiscussionType`.
  .transform((data): ResolvedDiscussionType => data as ResolvedDiscussionType);

// #567 — the narrowed, runtime discussion type. `discussionSchema` accepts
// `${field}` placeholders, so `DiscussionType` is widened (`showTitle: boolean
// | string`, `rooms: DiscussionRoomType[] | string`, `layout[].feeds` widened).
// That authoring type is right pre-fill, but the RUNTIME seam (renderDiscussion,
// StageConfig, the viewer step model) only ever sees a *resolved* config:
// `resolvedDiscussionSchema` above rejects any surviving placeholder and the
// file-level sweep (#569) is the backstop, so the value handed to those
// consumers is guaranteed placeholder-free. Narrow the placeholder-bearing
// fields back to their concrete shapes here so hosts get a real `boolean`/array
// and the compiler stops them mishandling a would-be placeholder string. The
// authoring-preview path (SkeletonPlaceholder) keeps the widened `DiscussionType`.
export type ResolvedDiscussionType = Omit<
  DiscussionType,
  "showNickname" | "showTitle" | "rooms" | "layout"
> & {
  showNickname: boolean;
  showTitle: boolean;
  rooms?: [DiscussionRoomType, ...DiscussionRoomType[]];
  layout?: Record<
    string,
    Omit<LayoutDefinitionType, "feeds"> & {
      feeds: [LayoutFeedType, ...LayoutFeedType[]];
    }
  >;
};

// Compile-time guards (#567): fail the dts build if any placeholder-bearing
// slot re-widens on the resolved type — the point of the split is that the
// runtime seam sees real booleans/arrays, never a `${…}` string. Booleans are
// the load-bearing case (a `boolean | string` re-widening silently inverts
// `if (showTitle)`), but we also pin `rooms` and the fragile nested
// `layout[].feeds` mapped type (a `LayoutDefinitionType` refactor could
// otherwise re-widen it unnoticed). Zero runtime footprint.
type AssertTrue<T extends true> = T;
type IsExactlyBoolean<T> = [T] extends [boolean]
  ? [boolean] extends [T]
    ? true
    : false
  : false;
type HasNoStringMember<T> = [Extract<T, string>] extends [never] ? true : false;
type AllTrue<T extends readonly boolean[]> = T[number] extends true
  ? true
  : false;
/* eslint-disable @typescript-eslint/no-unused-vars */
type _ResolvedDiscussionNarrowed = AssertTrue<
  AllTrue<
    [
      IsExactlyBoolean<ResolvedDiscussionType["showTitle"]>,
      IsExactlyBoolean<ResolvedDiscussionType["showNickname"]>,
      HasNoStringMember<ResolvedDiscussionType["rooms"]>,
      HasNoStringMember<
        NonNullable<ResolvedDiscussionType["layout"]>[string]["feeds"]
      >,
      // Schema-derived path: the `.transform` above must narrow
      // `resolvedStageSchema`'s output too, so `ResolvedStageType.discussion`
      // is `ResolvedDiscussionType`, not the widened `DiscussionType` (#570).
      IsExactlyBoolean<
        NonNullable<ResolvedStageType["discussion"]>["showTitle"]
      >,
    ]
  >
>;
/* eslint-enable @typescript-eslint/no-unused-vars */

export const resolvedStageSchema = z.object({
  name: nameSchema,
  conditions: resolvedConditionsSchema,
  discussion: resolvedDiscussionSchema.optional(),
  duration: durationSchema,
  elements: z.array(resolvedElementSchema).nonempty(),
});
export type ResolvedStageType = z.infer<typeof resolvedStageSchema>;

// ----------------------------------------------------------------
// Resolved intro/exit step — no duration, no position visibility
// ----------------------------------------------------------------

export const resolvedIntroExitStepSchema = z.object({
  name: nameSchema,
  conditions: resolvedConditionsSchema,
  elements: z.array(resolvedElementSchema).nonempty(),
});
export type ResolvedIntroExitStepType = z.infer<
  typeof resolvedIntroExitStepSchema
>;

// ----------------------------------------------------------------
// Resolved treatment — concrete playerCount, resolved stages
// ----------------------------------------------------------------

export const resolvedTreatmentSchema = z.object({
  name: nameSchema,
  playerCount: z.number(),
  // Post-fill the declared pairing (#499) must be a concrete array of
  // sequence names. Placeholder LEAKS (whole-field string or per-item
  // entry still carrying `${...}`) are tagged `unresolved-placeholder`
  // (filtered in authoring contexts via `skipUnresolved`, hard errors in
  // production hosts); a plain non-placeholder string is a SHAPE error
  // (`compatibleIntroSequences: onboarding` instead of `[onboarding]`) and stays a
  // hard error everywhere — misdiagnosing it as a binding problem would
  // let authoring contexts silently swallow it. The per-item check is
  // explicit because nameSchema deliberately ACCEPTS `${field}`
  // placeholders (legal pre-fill).
  compatibleIntroSequences: z
    .array(
      nameSchema.superRefine((name, ctx) => {
        if (name.includes("${")) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `compatibleIntroSequences entry is an unresolved \`${name}\` placeholder. The template field was not bound during fillTemplates — check the broadcast row or additionalFields.`,
            params: { reason: "unresolved-placeholder" },
          });
        }
      }),
    )
    .or(
      z.string().superRefine((value, ctx) => {
        if (value.includes("${")) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `compatibleIntroSequences is an unresolved \`${value}\` placeholder. The template field was not bound during fillTemplates — check the broadcast row or additionalFields.`,
            params: { reason: "unresolved-placeholder" },
          });
        } else {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `compatibleIntroSequences must be an array of intro-sequence names; got the string "${value}". Did you mean \`compatibleIntroSequences: [${value}]\`?`,
          });
        }
      }),
    ),
  // Post-fill the locale is a concrete BCP-47 tag — no `${field}` placeholder
  // (a leaked placeholder fails the syntactic check, surfacing an unbound
  // locale). Optional; absent means English.
  locale: localeSchema.optional(),
  groupComposition: z
    .array(
      z
        .object({
          position: positionSchema,
          title: z.string().max(25).optional(),
          conditions: resolvedConditionsSchema,
        })
        .superRefine((data, ctx) => {
          // Same `self`-only rule as the pre-fill `playerSchema` (#526).
          // Unlike the cross-treatment checks this schema deliberately
          // omits, this is a fillTemplates leak the resolved schema exists
          // to catch: when `groupComposition` is a `${field}` placeholder,
          // the pre-fill schema skips it entirely, so a host-supplied
          // composition with a cross-participant selector (`shared`, a slot
          // index, or `all`) is first seen post-fill — enforce it here too
          // or it slips through on the resolved/preview path.
          validateConditionRules(data.conditions, ["conditions"], ctx, {
            contextLabel: "Group-composition",
            forbidSelfPosition: false,
            requireSelfPosition: true,
          });
        }),
    )
    .optional(),
  groupExclusionCriteria: groupExclusionSchema(
    resolvedExpressions.conditionsSchema,
  ).optional(),
  gameStages: z
    .array(resolvedStageSchema)
    .nonempty()
    .superRefine(validateGameStageNames),
  exitSequence: z.array(resolvedIntroExitStepSchema).optional(),
});
export type ResolvedTreatmentType = z.infer<typeof resolvedTreatmentSchema>;

// ----------------------------------------------------------------
// Resolved treatment file (#398) — post-fill outer envelope
// ----------------------------------------------------------------
//
// `treatmentFileSchema` in treatment.ts is the pre-fill schema —
// every stringly field accepts `${field}` placeholders. After
// `fillTemplates` has run (host bound the placeholders), call
// `safeParseResolvedTreatmentFile(filled)` before publication, or the
// diagnostics-only `validateResolvedTreatmentFile(filled)`, to catch leaks that
// would surface to participants:
//
//   - prompt.file values that lack `.prompt.md` (mirror of the
//     pre-fill `promptFilePathSchema`).
//   - prompt.file values that still carry a `${field}` placeholder
//     (annotator forgot to bind a slot).
//   - discussion.rooms / layout.feeds with unresolved placeholders
//     (the existing pattern from `resolvedDiscussionSchema`).
//
// The schema deliberately omits cross-treatment refinements
// (forward-reference checks, storage-key collisions, etc.) — those
// are pre-fill static-shape checks that already run via
// `treatmentFileSchema.superRefine`. The resolved schema's job is
// strictly to catch what fillTemplates could have introduced or
// failed to clear.

const resolvedPreAssignmentStepsSchema = z
  .array(resolvedIntroExitStepSchema)
  .nonempty()
  .superRefine((steps, ctx) => {
    steps.forEach((step, index) =>
      validateIntroReferencePositions(step, [index], ctx),
    );
  });

// Consent arm (#481) — post-fill: concrete name, concrete locale (a
// leaked `${...}` fails the syntactic check, like intro sequences).
const resolvedConsentArmSchema = z.object({
  // Post-fill the arm name must be CONCRETE: the host selects arms by
  // name, so a leaked `${...}` (nameSchema accepts placeholders — they're
  // legal pre-fill) would leave the missing binding invisible until
  // host selection fails. Tagged like the other leak checks so authoring
  // contexts can filter it via skipUnresolved.
  name: nameSchema.superRefine((name, ctx) => {
    if (name.includes("${")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Consent arm name is an unresolved \`${name}\` placeholder. The template field was not bound during fillTemplates — check the invocation's fields or broadcast row.`,
        params: { reason: "unresolved-placeholder" },
      });
    }
  }),
  locale: localeSchema.optional(),
  steps: resolvedPreAssignmentStepsSchema,
});

const resolvedIntroSequenceSchema = z.object({
  name: nameSchema,
  // Post-fill: a concrete BCP-47 tag (a leaked `${field}` placeholder fails
  // the syntactic check). Optional; absent means English.
  locale: localeSchema.optional(),
  introSteps: resolvedPreAssignmentStepsSchema,
});

const resolvedTreatmentFileBaseSchema = z.object({
  imports: z.array(z.string().min(1)).optional(),
  // Tolerate authoring lookup tables in input, but discard them from output
  // below. Definitions can contain researcher notes and unbound fields.
  templates: z.array(z.unknown()).optional(),
  introSequences: z.array(resolvedIntroSequenceSchema).optional(),
  treatments: z.array(resolvedTreatmentSchema).optional(),
  consent: z.array(resolvedConsentArmSchema).optional(),
});

// Consent-arm uniqueness re-checked POST-fill (#481): the pre-fill check
// (treatment.ts) rightly skips `${...}` placeholder names, so a
// single-source consentArm template invoked twice with the same fields
// produces duplicate arm names that only exist after expansion. Those
// land in the diff orchestrator's hydratedOnly bucket, which the editor
// deliberately doesn't surface — the resolved pass is what turns them
// into errors. Host selects arms BY NAME, so a duplicate is a real
// break, not a lint. The message deliberately carries NO arm index and
// matches the pre-fill check's text byte-for-byte: template expansion
// shifts indices between the source and hydrated passes, and the diff
// orchestrator matches issues on exact normalized text — an embedded
// index would unpair the same literal duplicate across passes (#499
// advisory-suffix bug class).
export const resolvedTreatmentFileSchema = resolvedTreatmentFileBaseSchema
  .superRefine((data, ctx) => {
    // Publication can receive a filled tree directly. Check rules introduced
    // by templates without changing validation of unrelated resolved fields.
    if (data.treatments?.some((t) => t.groupExclusionCriteria)) {
      for (const issue of validateTreatmentFileReferences(data)) {
        if (issue.path[2] === "groupExclusionCriteria")
          ctx.addIssue({
            code: "custom",
            path: issue.path,
            message: issue.message,
          });
      }
    }
    if (!Array.isArray(data.consent)) return;
    const seen = new Set<string>();
    data.consent.forEach((arm, armIdx) => {
      const name = arm?.name;
      if (typeof name !== "string") return;
      if (!seen.has(name)) {
        seen.add(name);
        return;
      }
      // Truncate + control-strip like the pre-fill check: this superRefine
      // also runs on dirty parses, so a name that fails nameSchema still
      // reaches the interpolation. The stable prefix is what the diff
      // layer's dedupe keys on, and both layers render identical text for
      // schema-valid names.
      const displayName = (
        name.length > 80 ? `${name.slice(0, 77)}…` : name
      ).replace(/\p{Cc}/gu, " ");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["consent", armIdx, "name"],
        message: `Consent arm name "${displayName}" is already used by an earlier consent arm. Arm names must be unique within \`consent:\` — the host selects an arm by name.`,
      });
    });
  })
  .transform(
    ({ imports: _imports, templates: _templates, ...runtime }) => runtime,
  );
export type ResolvedTreatmentFileType = z.infer<
  typeof resolvedTreatmentFileSchema
>;

export interface ValidateResolvedOptions extends HostSchemaOptions {
  /** Parsed prompt metadata enables declared-value type checks after hydration. */
  promptFiles?: ReadonlyMap<string, PromptFileType>;
  /**
   * When `true`, drop any issue marked
   * `params.reason === "unresolved-placeholder"`. Use in authoring
   * contexts (e.g. the VS Code extension's expansion preview)
   * where `${field}` placeholders are expected because the host
   * hasn't bound them yet. Production hosts (annotator,
   * runner) leave this off so unbound fields surface as
   * errors before the participant sees a broken page.
   */
  skipUnresolved?: boolean;
}

export interface ValidateResolvedIssue {
  path: (string | number)[];
  message: string;
  /** Discriminator copied from the underlying Zod issue's `params`. */
  reason?: string;
}

/**
 * Validate a fully-filled treatment file against the post-fill
 * resolved-schema contract (#398).
 *
 * Use this after `fillTemplates` (or any equivalent host hydration
 * step) to catch issues that would otherwise surface to participants
 * — e.g. a prompt.file that still contains `${field}` because the
 * annotator left a slot unbound, or a file path that doesn't end
 * in `.prompt.md`.
 *
 * Returns a normalized `{ success, issues }` shape so callers don't
 * have to thread Zod's error type through their own error reporting.
 */
export function validateResolvedTreatmentFile(
  filled: unknown,
  options: ValidateResolvedOptions = {},
): {
  success: boolean;
  issues: ValidateResolvedIssue[];
} {
  const { issues } = checkResolvedTreatmentFile(filled, options);
  return { success: issues.length === 0, issues };
}

export type SafeParseResolvedTreatmentFileResult =
  | { success: true; data: ResolvedTreatmentFileType; issues: [] }
  | { success: false; issues: ValidateResolvedIssue[] };

/**
 * Strict post-fill validation and participant projection. Publish only `data`
 * from a successful result, never the original input. Authoring notes and
 * file-level imports/templates are removed without mutating the input.
 *
 * Unlike the diagnostics-only validator, this never permits unresolved fields,
 * even if an untyped caller supplies `skipUnresolved`. Authoring previews should
 * continue using validateResolvedTreatmentFile instead.
 */
export function safeParseResolvedTreatmentFile(
  filled: unknown,
  options: Omit<ValidateResolvedOptions, "skipUnresolved"> = {},
): SafeParseResolvedTreatmentFileResult {
  const { result, issues } = checkResolvedTreatmentFile(filled, {
    ...options,
    skipUnresolved: false,
  });
  if (!result.success || issues.length > 0) {
    return { success: false, issues };
  }
  return { success: true, data: result.data, issues: [] };
}

function checkResolvedTreatmentFile(
  filled: unknown,
  options: ValidateResolvedOptions,
) {
  const result = resolvedTreatmentFileSchema.safeParse(filled);
  let issues: ValidateResolvedIssue[] = result.success
    ? []
    : result.error.issues.map((issue) => {
        const params =
          issue.code === "custom"
            ? ((issue as { params?: unknown }).params as
                | { reason?: string }
                | undefined)
            : undefined;
        return {
          path: issue.path.map((key) =>
            typeof key === "symbol" ? String(key) : key,
          ),
          message: issue.message,
          reason: params?.reason,
        };
      });

  // #568 — global placeholder-leak sweep over the raw filled tree. Catches
  // surviving `${…}` in string-typed slots the resolved schema accepts as
  // valid strings (condition value, buttonText, url, …). Runs even when the
  // schema otherwise passes — that's exactly the silent-leak case. Deduped
  // by path against the per-field guards above (which carry more specific
  // messages) so a single leak isn't reported twice; a leak the schema
  // already errored on for another reason (e.g. a numeric slot's "Expected
  // number") is likewise not double-reported.
  const leaks: { path: (string | number)[]; token: string }[] = [];
  collectPlaceholderLeaks(filled, [], leaks);
  const seenPaths = new Set(issues.map((i) => JSON.stringify(i.path)));
  for (const leak of leaks) {
    const key = JSON.stringify(leak.path);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    issues.push({
      path: leak.path,
      message: `${leak.path.join(".") || "value"} is an unresolved \`${leak.token}\` placeholder. The template field was not bound during fillTemplates — check the broadcast row, additionalFields, or annotator binding.`,
      reason: "unresolved-placeholder",
    });
  }

  {
    const known = new Set(
      issues.map((issue) => JSON.stringify([issue.path, issue.message])),
    );
    // Host-record fields have known types even before any prompt file loads.
    for (const issue of checkExpressionTypes(
      filled,
      options.promptFiles ?? new Map(),
      options,
    )) {
      if (issue.severity !== "error") continue;
      const key = JSON.stringify([issue.path, issue.message]);
      if (!known.has(key))
        issues.push({
          path: issue.path,
          message: issue.message,
          reason: "expression-type",
        });
      known.add(key);
    }
  }

  if (options.skipUnresolved) {
    issues = issues.filter((i) => i.reason !== "unresolved-placeholder");
  }
  return { result, issues };
}

// ----------------------------------------------------------------
// Re-export resolved condition type
// ----------------------------------------------------------------

export { resolvedConditionSchema, resolvedConditionsSchema };
// Historical name retained for hosts; all expression forms share this AST type.
export type ResolvedConditionType = ResolvedConditionNode;
