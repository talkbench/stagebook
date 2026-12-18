import type { SourceLocation } from "../templates/sourceMap.js";
import { groupExclusionWarnings } from "./groupExclusionWarnings.js";
import {
  safeParseTreatmentFile,
  collectMissingImageAltText,
  collectYouTubeUnsupportedControls,
  collectLayoutOverridesSelfView,
} from "../index.js";
import {
  createPositionMapper,
  extractYamlErrors,
  resolvePathOrAncestor,
  type PositionMapper,
} from "./yamlPositionMap.js";
import { newerThanValidatorWarning } from "./stagebookVersion.js";
import type { Diagnostic } from "./types.js";
import { checkExpressionTypes } from "../schemas/expressionTypes.js";
import type { PromptFileType } from "../schemas/promptFile.js";
import type { HostSchemaOptions } from "../schemas/hostRecords.js";
import { collectUnknownHostReferenceFields } from "./hostReferenceFields.js";

export type { Diagnostic };

export interface ValidationResult {
  diagnostics: Diagnostic[];
  /** The parsed JS object, or null if YAML parsing failed fatally. */
  parsedObj: unknown;
}

/**
 * Validate a treatment YAML source string.
 *
 * Returns diagnostics with source positions and the parsed object.
 * This is a pure function — no VS Code dependency.
 *
 * The schema validates the original (unexpanded) object directly,
 * since treatmentFileSchema uses altTemplateContext() and accepts
 * both concrete objects and template contexts at every level.
 */
export function validateTreatmentSource(
  source: string,
  options: HostSchemaOptions & {
    /** Project expanded paths onto authored documents before resolving ranges. */
    locate?: (
      path: PropertyKey[],
    ) => SourceLocation & { mapper: PositionMapper };
    promptFiles?: ReadonlyMap<string, PromptFileType>;
  } = {},
): ValidationResult {
  const diagnostics: Diagnostic[] = [];

  // Step 1: Check for YAML syntax errors and duplicate keys
  const yamlErrors = extractYamlErrors(source);
  for (const err of yamlErrors) {
    diagnostics.push({
      message: err.message,
      severity: err.message.match(/unique|duplicate/i) ? "warning" : "error",
      range: {
        startLine: err.line,
        startCol: err.col,
        endLine: err.line,
        endCol: err.col + 1,
      },
    });
  }

  // Step 2: Parse into AST (for position mapping) and JS object (for Zod)
  const mapper = createPositionMapper(source);
  const parsedObj = mapper.toJSON();

  function locate(path: PropertyKey[], key = false) {
    // A substituted value may come from the caller even though the key
    // itself (including a typo) belongs to the template's mapping.
    const parent =
      key && path.length ? options.locate?.(path.slice(0, -1)) : undefined;
    const target = parent
      ? { ...parent, path: [...parent.path, path[path.length - 1]] }
      : (options.locate?.(path) ?? { mapper, path });
    const range =
      (key ? target.mapper.resolveKey(target.path) : null) ??
      resolvePathOrAncestor(target.mapper, target.path);
    return {
      path: target.approximate ? path : target.path,
      position: { range, ...(target.file ? { sourceFile: target.file } : {}) },
    };
  }

  // Step 3: Validate with stagebook's treatmentFileSchema (via the
  // wrapper that rewrites `unrecognized_keys` issues into rich
  // per-key "Did you mean …?" diagnostics — see #123).
  // Pass whatever was parsed (even null/scalar) — Zod produces clear
  // "Expected object, received ..." messages for non-object input.
  const result = safeParseTreatmentFile(parsedObj);

  if (!result.success) {
    for (const issue of result.error.issues) {
      // Unrecognized-key issues (rewritten by safeParseTreatmentFile) end
      // their path at the offending key string and carry a `params.badKey`
      // marker. Resolve them as KEY-token ranges so the squiggle lands on
      // `survyName:`, not on its value — and so the quick-fix's
      // `replace(diagnostic.range, suggestion)` correctly renames the key.
      const params =
        issue.code === "custom"
          ? ((issue as { params?: unknown }).params as
              | { badKey?: unknown; severity?: unknown }
              | undefined)
          : undefined;
      const isUnrecognizedKey =
        params !== undefined && typeof params.badKey === "string";
      // Lint-level issues (e.g. duplicate `compatibleIntroSequences:` entries,
      // #499) self-mark via params.severity — see validateReferences.ts.
      const severity = params?.severity === "warning" ? "warning" : "error";

      const { path, position } = locate(issue.path, isUnrecognizedKey);
      // Append the field path to every diagnostic so the user always knows
      // which field the error refers to. Zod messages often omit the field
      // name (e.g., "Required", "Expected number, received string"), and
      // even when they include it, the full path gives hierarchical context.
      // Skipped only when the path is already present verbatim in the message.
      const pathStr = formatPath(path);
      const message =
        pathStr && !issue.message.toLowerCase().includes(pathStr.toLowerCase())
          ? `${issue.message} (${pathStr})`
          : issue.message;

      diagnostics.push({
        message,
        severity,
        ...position,
      });
    }
  }

  // Step 4: Missing-alt-text image lint (#536). A WARNING (never a schema
  // failure — see collectMissingImageAltText), appended here rather than inside
  // the schema so it reaches every surface that runs validateTreatmentSource
  // without flipping `safeParse` for consumers that gate on it: the CLI (raw
  // source, and the expanded YAML via expandAndValidate) and the VS Code
  // expanded preview. The inline editor diff runs its own copy over the
  // un-expanded source (validateTreatmentDiff) for a precise squiggle. Uses the
  // same mapper + walk-up as the schema issues above.
  //
  // The YouTube step/speed controls lint (#723) is the same kind of warning and
  // rides the same channel: a `${field}` placeholder `file` stays quiet here and
  // fires on the expanded YAML once it's filled.
  const hostFieldIssues = collectUnknownHostReferenceFields(parsedObj);
  for (const issue of [
    ...collectMissingImageAltText(parsedObj),
    ...collectYouTubeUnsupportedControls(parsedObj),
    ...collectLayoutOverridesSelfView(parsedObj),
    ...groupExclusionWarnings(parsedObj),
    ...hostFieldIssues,
  ]) {
    const { path, position } = locate(issue.path);
    diagnostics.push({
      message: `${issue.message} (${formatPath(path)})`,
      severity: "warning",
      ...position,
    });
  }

  // Unknown-type warnings are a validation policy, never a schema failure.
  // A host with loaded prompt metadata can provide it without introducing I/O
  // into this synchronous source API.
  for (const issue of checkExpressionTypes(
    parsedObj,
    options.promptFiles ?? new Map(),
    options,
  )) {
    if (
      issue.severity === "warning" &&
      hostFieldIssues.some(
        (field) => JSON.stringify(field.path) === JSON.stringify(issue.path),
      )
    )
      continue;
    const { path, position } = locate(issue.path);
    diagnostics.push({
      code: "expression-type",
      message: `${issue.message} (${formatPath(path)})`,
      severity: issue.severity,
      ...position,
    });
  }

  // Step 5: a `stagebook:` version newer than this validator (#756). Also a
  // warning outside the schema, and per-file, so it rides the same channel.
  // Upgrade warnings do NOT run here: on the CLI's expanded YAML, a condition
  // from an imported template would be judged by the importing file's version
  // instead of its own. They run on the raw source in `cli/validate.ts` and
  // `validateTreatmentDiff.ts`.
  const newer = newerThanValidatorWarning(parsedObj);
  if (newer) {
    diagnostics.push({
      message: newer,
      severity: "warning",
      ...locate(["stagebook"]).position,
    });
  }

  return { diagnostics, parsedObj };
}

/**
 * Format a Zod issue path as a readable dotted string.
 * Array indices are shown in brackets: ["treatments", 0, "gameStages", 1] → "treatments[0].gameStages[1]"
 */
function formatPath(path: PropertyKey[]): string {
  if (path.length === 0) return "";
  let result = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      result += `[${segment}]`;
    } else {
      result += result ? `.${String(segment)}` : String(segment);
    }
  }
  return result;
}
