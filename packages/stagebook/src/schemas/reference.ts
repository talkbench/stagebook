/**
 * Reference schemas (#240, #246, #298).
 *
 * A reference identifies a value somewhere in the study state. There are two
 * kinds: **named** sources (`prompt`, `qualtrics`, …) whose data is keyed by
 * a researcher-chosen `name`, and **external** sources (`entryUrl`,
 * `attributes`, `presence`) supplied by the host as a singleton.
 *
 * Per #298, every reference begins with an explicit **position selector** —
 * `<integer>`, `self`, `shared`, or `everyone`. The position selector is part of
 * the reference (where to find the value), not a separate field.
 *
 * References can be written two ways:
 *   - **String shorthand** (the original syntax) — `0.prompt.familiarity`,
 *     `self.entryUrl.params.condition`, `1.qualtrics.exit.sessionId`,
 *     `everyone.prompt.recall.value`.
 *   - **Structured object** — `{ position: 0, source: "prompt", name: "familiarity" }`,
 *     `{ position: "self", source: "entryUrl", path: ["params", "condition"] }`.
 *     Same expressivity plus the ability to override defaults that the dotted
 *     form bakes in.
 *
 * The string shorthand is parsed into the structured form, so downstream
 * code only ever sees `{position, source, name?, path?}` shapes.
 *
 * Lives in its own module (not `treatment.ts`) so the cross-stage walker
 * `validateReferences.ts` can import the parser without creating a circular
 * import (`treatment.ts` imports the walker for its outer superRefine).
 */

import { presenceRecordSchema, stageMetricsSchema } from "./presence.js";
import { z } from "zod";
import { referenceNameSchema } from "./primitives.js";

export const namedSourceEnum = z.enum([
  "prompt",
  "submitButton",
  "qualtrics",
  // The player's saved record: its event log and the playback milestones
  // derived from it, `firstPlay` and `firstEnd` (#710).
  "mediaPlayer",
  "timeline",
  "trackedLink",
  "discussion",
  "stage",
]);
export type NamedSource = z.infer<typeof namedSourceEnum>;

export const externalSourceEnum = z.enum([
  // `entryUrl.params.<key>` reads the participant's incoming query
  // parameters. The `params` subpath is required (the namespace is
  // reserved for `entryUrl.path`, `entryUrl.host`, etc. as future
  // additions, see #246). Renamed from the legacy `urlParams` source
  // so it doesn't collide with the unrelated `urlParams:` element field
  // (outgoing params on trackedLink / qualtrics).
  "entryUrl",
  // `attributes.<field>` is the single host-supplied bag of everything
  // the participant arrives with — identity, onboarding, connection,
  // and browser metadata, addressed flat (#473). It replaces the three
  // legacy bags `connectionInfo` / `browserInfo` / `participantInfo`,
  // which were merged on the premise that they're all "host-maintained
  // attributes of the current participant" with no meaningful split.
  // Two identity fields are special: `stableParticipantId` (anonymized,
  // stable across sessions, the release-safe id — required) and
  // `sampleId` (per-assignment data-row id — available only from the
  // game phase onward).
  "attributes",
  "presence",
]);
export type ExternalSource = z.infer<typeof externalSourceEnum>;

const referencePathSchema = z.array(z.string().min(1));

/**
 * Position selector for a reference (#298). Either a non-negative integer
 * slot index, or one of the named selectors:
 *   - `self` — the current participant's value
 *   - `shared` — group-shared state
 *   - `everyone` — multi-participant list (one entry per participant)
 *
 * The pre-#298 `any` selector is removed; existential quantification
 * across participants belongs in the boolean-tree `any:` operator.
 *
 * The pre-#298 `player` selector is removed; `self` replaces it (same
 * semantic, clearer name, single canonical spelling).
 */
function legacyAllPositionMessage(): string {
  return "The `all` reference position was renamed to `everyone`. Use `everyone.<source>.<name>` or `position: everyone`; a group comparator leaf also needs an explicit `all`, `any`, `none`, or `countTrue` operator. Review its missing-seat behavior when upgrading.";
}

export const positionSelectorSchema = z.union(
  [
    z.number().int().nonnegative().safe(),
    // YAML may quote stringified integers (`position: '1'`); coerce to
    // canonical number form so consumers see one type.
    z
      .string()
      .regex(
        /^\d+$/,
        "numeric position selector must be a non-negative integer",
      )
      .transform((s) => Number(s))
      .pipe(z.number().int().nonnegative().safe()),
    z.enum(["self", "shared", "everyone"]),
  ],
  {
    error: (issue) =>
      issue.input === "all" ? legacyAllPositionMessage() : undefined,
  },
);
export type PositionSelectorType = z.infer<typeof positionSelectorSchema>;

function validateMeasurement(
  source: "stage" | "presence",
  data: { position: PositionSelectorType; path?: string[] },
  ctx: z.RefinementCtx,
) {
  if (data.position === "shared")
    ctx.addIssue({
      code: "custom",
      path: ["position"],
      message: `${source} measurements require self, a numeric seat, or everyone.`,
    });
  const fields =
    source === "stage" ? stageMetricsSchema.shape : presenceRecordSchema.shape;
  const field = data.path?.[0];
  if (
    data.path?.length !== 1 ||
    !field ||
    (!field.includes("${") && !Object.hasOwn(fields, field))
  )
    ctx.addIssue({
      code: "custom",
      path: ["path"],
      message: `Expected a single known ${source} measurement field. Valid fields are ${Object.keys(fields).join(", ")}.`,
    });
}

// `name` uses the relaxed `referenceNameSchema` (256-char cap) rather
// than the 64-char authoring `nameSchema`. This schema validates both
// runtime auto-derived references (`<progressLabel>_<file slug>`, which
// can exceed 64 chars even when each component is well-formed) and
// user-authored references in YAML. User-authored names that don't
// match any produced storage key still fail the forward-ref check in
// `validateReferences.ts`, so the 64-char authoring discipline is
// enforced at the source-of-truth (`element.name`, `metadata.name`)
// rather than at every reference site.
export const namedReferenceSchema = z
  .object({
    position: positionSelectorSchema,
    source: namedSourceEnum,
    name: referenceNameSchema,
    path: referencePathSchema.optional(),
  })
  // Whether shared.prompt.<name>.isValid exists depends on the target
  // prompt's metadata (#687), not the reference syntax. The post-hydration
  // shared-prompt validator checks that once the host has loaded the file.
  .strict()
  .superRefine((data, ctx) => {
    if (data.source === "stage") validateMeasurement(data.source, data, ctx);
    if (data.source === "discussion" && data.position === "shared") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["position"],
        message:
          "Discussion records belong to individual participants, not shared state. Use self, a numeric seat, or everyone.",
      });
    }
  });
export type NamedReferenceType = z.infer<typeof namedReferenceSchema>;

export const externalReferenceSchema = z
  .object({
    position: positionSelectorSchema,
    source: externalSourceEnum,
    path: referencePathSchema.nonempty({
      message: "External-source references require a non-empty `path`.",
    }),
  })
  .strict()
  // `entryUrl` references must currently be addressed via the `params`
  // subpath (#246). The namespace is reserved so future additions like
  // `entryUrl.path`, `entryUrl.host`, `entryUrl.href` can land
  // non-breakingly. Presence reads select exactly one declared field.
  .superRefine((data, ctx) => {
    if (data.source === "presence") validateMeasurement(data.source, data, ctx);
    if (data.source === "entryUrl") {
      if (data.path.length < 2 || data.path[0] !== "params") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["path"],
          message:
            "entryUrl references must use the `params` subpath: e.g. `self.entryUrl.params.<key>`. (Other entryUrl subpaths like `path`, `host`, `href` are reserved for future use.)",
        });
      }
    }
  });
export type ExternalReferenceType = z.infer<typeof externalReferenceSchema>;

/** Result of normalising a reference: always one of the two structured shapes. */
export type ReferenceType = NamedReferenceType | ExternalReferenceType;

const NAMED_SOURCES: ReadonlySet<string> = new Set(namedSourceEnum.options);
const EXTERNAL_SOURCES: ReadonlySet<string> = new Set(
  externalSourceEnum.options,
);
const ALL_SOURCES = [
  ...namedSourceEnum.options,
  ...externalSourceEnum.options,
] as const;
const POSITION_SELECTOR_NAMES: ReadonlySet<string> = new Set([
  "self",
  "shared",
  "everyone",
]);

// The `survey` reference source went with the host-rendered `type: survey`
// element (#669). It's called out by name — rather than falling through to
// the generic "invalid source" list — because the files that still use it
// are exactly the ones mid-migration, and the replacement isn't a rename:
// the instrument's answers now live under the prompt source.
function surveySourceRemovedMessage(str: string): string {
  return `Reference "${str}" uses the removed \`survey\` source (#669). The \`type: survey\` element is gone; author the instrument as prompt elements (an imported module template) and reference its answers as \`<position>.prompt.<name>\`.`;
}

/** True when a structured reference names the removed `survey` source. */
function isRemovedSurveyReference(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { source?: unknown }).source === "survey"
  );
}

function parsePositionToken(
  token: string,
): { ok: true; position: PositionSelectorType } | { ok: false } {
  if (POSITION_SELECTOR_NAMES.has(token)) {
    return { ok: true, position: token as PositionSelectorType };
  }
  // Numeric position. Canonical form: non-negative integer with no
  // leading zeros (`0`, `1`, `12`). Reject `01`, `007`, etc. so two
  // distinct token strings can't normalize to the same selector.
  if (/^(0|[1-9]\d*)$/.test(token)) {
    return { ok: true, position: Number(token) };
  }
  return { ok: false };
}

/**
 * Parse a dotted-string reference into its structured form. Returns either
 * `{ ok: true, value }` or `{ ok: false, message }`. Used by the schema
 * (string-shorthand sugar) AND by `getReferenceKeyAndPath` when a runtime
 * caller passes a string instead of the structured form.
 *
 * Per #298, the first segment is a required position selector
 * (`<integer>`, `self`, `shared`, `everyone`). The second segment is the source
 * enum.
 *
 * The result is then re-validated against the structured schemas
 * (`namedReferenceSchema` / `externalReferenceSchema`) so the string-shorthand
 * branch enforces the same constraints as the structured branch
 * (`nameSchema` regex, non-empty path segments) — the two forms remain
 * exactly equivalent.
 */
export function parseDottedReference(
  str: string,
): { ok: true; value: ReferenceType } | { ok: false; message: string } {
  const segments = str.split(".");
  if (segments.length < 2) {
    return {
      ok: false,
      message: `Reference must include a position prefix and a source, e.g. \`self.prompt.elementName\` or \`0.prompt.elementName\`. Got "${str}".`,
    };
  }
  const [positionToken, source, ...rest] = segments;

  if (positionToken === "all") {
    return { ok: false, message: legacyAllPositionMessage() };
  }

  const positionResult = parsePositionToken(positionToken);
  if (!positionResult.ok) {
    // Legacy `urlParams.<key>` was renamed to `entryUrl.params.<key>`
    // in #246. Surface the migration hint even when the position prefix
    // is also missing — the renamed source + missing prefix together
    // is the most common compound migration error.
    if (positionToken === "urlParams") {
      const key = source ? [source, ...rest].join(".") : "<key>";
      return {
        ok: false,
        message: `\`urlParams\` reference source was renamed to \`entryUrl.params\` (#246). Use \`self.entryUrl.params.${key}\` instead.`,
      };
    }
    if (positionToken === "survey") {
      return { ok: false, message: surveySourceRemovedMessage(str) };
    }
    // Help authors migrating from pre-#298 references where the first
    // segment was a source enum.
    if (
      NAMED_SOURCES.has(positionToken) ||
      EXTERNAL_SOURCES.has(positionToken)
    ) {
      return {
        ok: false,
        message: `Reference "${str}" is missing a position prefix. After #298, every reference starts with a position selector — \`self\`, \`shared\`, \`everyone\`, or a non-negative integer slot index. Try \`self.${str}\` for the current participant's value.`,
      };
    }
    return {
      ok: false,
      message: `Reference "${str}" must start with a position selector (\`self\`, \`shared\`, \`everyone\`, or a non-negative integer). Got "${positionToken}".`,
    };
  }
  const position = positionResult.position;

  if (!source) {
    return {
      ok: false,
      message: `Reference "${str}" is missing a source after the position prefix.`,
    };
  }

  // Legacy `urlParams.<key>` was renamed to `entryUrl.params.<key>` in
  // #246 to disambiguate from the unrelated `urlParams:` element field
  // (outgoing params on trackedLink / qualtrics). Surface a clear hint
  // instead of a generic "invalid source" so existing files migrate
  // cleanly.
  if (source === "urlParams") {
    const key = rest.length > 0 ? rest.join(".") : "<key>";
    return {
      ok: false,
      message: `\`urlParams\` reference source was renamed to \`entryUrl.params\` (#246). Use \`<position>.entryUrl.params.${key}\` instead.`,
    };
  }
  if (source === "survey") {
    return { ok: false, message: surveySourceRemovedMessage(str) };
  }
  if (NAMED_SOURCES.has(source)) {
    const [name, ...path] = rest;
    if (name === undefined || name.length < 1) {
      return {
        ok: false,
        message: `A name must be provided, e.g. '<position>.${source}.elementName'.`,
      };
    }
    const candidate =
      path.length > 0
        ? { position, source: source as NamedSource, name, path }
        : { position, source: source as NamedSource, name };
    const parsed = namedReferenceSchema.safeParse(candidate);
    if (!parsed.success) {
      return {
        ok: false,
        message: `Invalid reference '${str}': ${parsed.error.issues[0]?.message ?? "validation failed"}`,
      };
    }
    return { ok: true, value: parsed.data };
  }
  if (EXTERNAL_SOURCES.has(source)) {
    if (rest.length < 1) {
      return {
        ok: false,
        message: `A path must be provided, e.g. '<position>.${source}.fieldName'.`,
      };
    }
    const candidate = {
      position,
      source: source as ExternalSource,
      path: rest as [string, ...string[]],
    };
    const parsed = externalReferenceSchema.safeParse(candidate);
    if (!parsed.success) {
      return {
        ok: false,
        message: `Invalid reference '${str}': ${parsed.error.issues[0]?.message ?? "validation failed"}`,
      };
    }
    return { ok: true, value: parsed.data };
  }
  return {
    ok: false,
    message: `Invalid reference source "${source}". Valid sources are: ${ALL_SOURCES.join(", ")}.`,
  };
}

/**
 * Render a structured reference back to its dotted-string form. The inverse
 * of `parseDottedReference` for a normalised input. Used as the canonical
 * string representation in error messages, the Display element's
 * `data-reference` attribute, and anywhere downstream tooling expects the
 * familiar dotted form.
 */
export function formatReference(ref: ReferenceType): string {
  const positionStr = String(ref.position);
  if ("name" in ref) {
    return ref.path && ref.path.length > 0
      ? `${positionStr}.${ref.source}.${ref.name}.${ref.path.join(".")}`
      : `${positionStr}.${ref.source}.${ref.name}`;
  }
  return `${positionStr}.${ref.source}.${ref.path.join(".")}`;
}

const stringReferenceSchema = z.string().transform((str, ctx) => {
  const parsed = parseDottedReference(str);
  if (!parsed.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: parsed.message,
    });
    return z.NEVER;
  }
  return parsed.value;
});

/**
 * Reference field schema — accepts either:
 *   - the dotted-string sugar (`0.prompt.foo`, `self.entryUrl.params.condition`)
 *   - the structured `{ position, source, name?, path? }` object form
 *
 * Output is always the structured form (the string-sugar branch transforms
 * to the same shape). Validation: position is required (#298); named sources
 * require `name` and forbid empty `path` segments; external sources forbid
 * `name` and require a non-empty `path`.
 */
export const referenceSchema = z.union(
  [namedReferenceSchema, externalReferenceSchema, stringReferenceSchema],
  {
    // A structured `{ source: "survey" }` fails every branch, and a union
    // that fails every branch reports a bare "Invalid input". The dotted
    // form gets its migration hint from `parseDottedReference`; this gives
    // the structured form the same hint (#669).
    error: (issue) => {
      // Preserve dotted-reference migration guidance rather than the union's
      // generic message when neither structured branch can accept a string.
      if (typeof issue.input === "string") {
        const parsed = stringReferenceSchema.safeParse(issue.input);
        if (!parsed.success) return parsed.error.issues[0]?.message;
      }
      if (
        issue.code === z.ZodIssueCode.invalid_union &&
        issue.input !== null &&
        typeof issue.input === "object" &&
        (issue.input as { position?: unknown }).position === "all"
      ) {
        return { message: legacyAllPositionMessage() };
      }
      if (
        issue.code === z.ZodIssueCode.invalid_union &&
        isRemovedSurveyReference(issue.input)
      ) {
        const name = (issue.input as { name?: unknown }).name;
        return {
          message: surveySourceRemovedMessage(
            `{ source: survey${typeof name === "string" ? `, name: ${name}` : ""} }`,
          ),
        };
      }
      return undefined;
    },
  },
);
