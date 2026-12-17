import { groupExclusionWarnings } from "./groupExclusionWarnings.js";
import {
  runValidationDiff,
  collectPreHydrationIssues,
  parseTreatmentYaml as parseStagebookYaml,
  validateResolvedTreatmentFile,
  checkConsentLocaleCoverage,
  collectMissingImageAltText,
  collectYouTubeUnsupportedControls,
  collectLayoutOverridesSelfView,
  type PreHydrationIssue,
} from "../index.js";
import type { ZodIssue } from "zod";
import { loadAndMergeImports } from "./loadAndMergeImports.js";
import { checkPromptLocaleConsistencyWithLoader } from "./localeConsistency.js";
import { checkSharedPromptValidationWithLoader } from "./sharedPromptValidation.js";
import { checkUnsatisfiableConditionsWithLoader } from "./unsatisfiableConditions.js";
import { checkExpressionTypesWithLoader } from "./expressionTypes.js";
import {
  createPositionMapper,
  extractYamlErrors,
  resolvePathOrAncestor,
} from "./yamlPositionMap.js";
import { newerThanValidatorWarning } from "./stagebookVersion.js";
import { treatmentUpgradeDiagnostics } from "./upgradeWarnings.js";
import { versionConsistencyDiagnostics } from "./versionConsistency.js";
import type { Diagnostic } from "./types.js";
import type { HostRecordSchemas } from "../schemas/hostRecords.js";
import { collectUnknownHostReferenceFields } from "./hostReferenceFields.js";

/**
 * Editor-side wrapper around the diff orchestrator. Loads imports
 * asynchronously, runs the orchestrator, runs the pre-hydration
 * semantic checks, and maps every issue's path to a source position
 * via the existing YAML AST mapper.
 *
 * Diagnostic display strategy (v1):
 *
 *   - YAML parse / duplicate-key warnings    → existing behavior
 *   - Imports failed to load                  → error at line 1
 *   - Pre-hydration semantic issues           → error at source path
 *   - Hydration error (after lex/imports OK)  → error at top of file
 *   - matched (real bugs in both passes —     → error at source path
 *     including cross-treatment leaks, since
 *     the schema is strict by default)
 *   - sourceOnly (MIXED bucket — see          → warning at source path
 *     `runValidationDiff.ts`. Could be a
 *     templating artifact (e.g.
 *     template-injected refs that resolve
 *     post-fill, or refinements that fire
 *     pre-fill but pass on hydrated form),
 *     OR a real bug that didn't survive
 *     hydration into a matched pair — the
 *     classic case is a schema error inside
 *     an unused template definition. Path
 *     alone doesn't reliably distinguish.
 *     Warning severity reflects the
 *     uncertainty.)
 *   - hydratedOnly                            → not surfaced in source
 *                                               file; the expanded
 *                                               preview shows them
 *
 * `loadImport` is the editor's bridge to vscode.workspace.fs. Tests
 * pass a Map-backed mock.
 *
 * See #321 for the broader pipeline.
 */

export interface ValidateTreatmentDiffResult {
  diagnostics: Diagnostic[];
  /** The parsed-with-mapper JS object. null when YAML parse failed.
   *  Used by the file-existence checker. */
  parsedObj: unknown;
}

export async function validateTreatmentWithDiff({
  source,
  loadImport: loadUncached,
  hostSchemas,
}: {
  source: string;
  loadImport: (importPath: string) => Promise<string>;
  hostSchemas?: HostRecordSchemas;
}): Promise<ValidateTreatmentDiffResult> {
  const diagnostics: Diagnostic[] = [];

  // Read each file at most once per validation: the import loader and the
  // cross-file checks below load the same imports and prompt files.
  const reads = new Map<string, Promise<string>>();
  const loadImport = (importPath: string): Promise<string> => {
    let read = reads.get(importPath);
    if (!read) {
      read = loadUncached(importPath);
      reads.set(importPath, read);
    }
    return read;
  };

  // YAML syntax + duplicate-key warnings (existing behavior, preserved
  // so we don't regress on noise-level diagnostics the orchestrator
  // doesn't cover).
  const yamlErrors = extractYamlErrors(source);
  let hasYamlParseError = false;
  for (const err of yamlErrors) {
    const isDuplicateKey = err.message.match(/unique|duplicate/i);
    if (!isDuplicateKey) hasYamlParseError = true;
    diagnostics.push({
      message: err.message,
      severity: isDuplicateKey ? "warning" : "error",
      range: {
        startLine: err.line,
        startCol: err.col,
        endLine: err.line,
        endCol: err.col + 1,
      },
    });
  }

  // Build the source-side AST mapper once. Used for every issue
  // routed to a source position.
  const mapper = createPositionMapper(source);
  const parsedObj = mapper.toJSON();

  // Short-circuit on YAML parse errors. `extractYamlErrors` already
  // surfaced precise line/col diagnostics; running the import loader
  // and orchestrator on malformed YAML would produce a duplicate
  // top-of-file error ("YAML parse error: ...") plus a parade of
  // downstream "couldn't expand" / "schema rejected" noise that's
  // already explained by the parse failure.
  if (hasYamlParseError) return { diagnostics, parsedObj };

  // Missing-alt-text image lint (#536). A WARNING (never blocks): `altText: ""`
  // is the valid decorative escape hatch, so the lint only fires when the key
  // is absent. Runs directly on the un-expanded source object so it squiggles
  // the exact image element; a template-provided image (which lives under
  // `templates:` here, not in a concrete stage yet) surfaces instead through
  // the CLI / expanded-preview pass. Kept OUT of the schema on purpose — see
  // `collectMissingImageAltText` — so it never flips `safeParse` to failure.
  // The YouTube step/speed controls lint (#723) is the same kind of warning,
  // squiggling the player's `controls:`; a player whose `file` comes from a
  // template field surfaces through the expanded pass instead.
  const hostFieldIssues = collectUnknownHostReferenceFields(parsedObj);
  for (const issue of [
    ...collectMissingImageAltText(parsedObj),
    ...collectYouTubeUnsupportedControls(parsedObj),
    ...collectLayoutOverridesSelfView(parsedObj),
    ...hostFieldIssues,
  ]) {
    diagnostics.push({
      message: issue.message,
      severity: "warning",
      range: resolveOrWalkUp(mapper, issue.path),
    });
  }

  // A `stagebook:` version newer than this validator (#756): the same
  // per-file warning `validateTreatmentSource` emits.
  const newer = newerThanValidatorWarning(parsedObj);
  if (newer) {
    diagnostics.push({
      message: newer,
      severity: "warning",
      range: resolveOrWalkUp(mapper, ["stagebook"]),
    });
  }

  // Upgrade warnings (#756), judged by this file's own `stagebook:` version.
  // They run on the source as written, so a template's conditions are judged
  // and reported in the file that defines it; an imported template's warnings
  // belong to its own file, which the version-consistency check below flags
  // when it's behind.
  diagnostics.push(...treatmentUpgradeDiagnostics(mapper));

  // Load imports asynchronously.
  const loadResult = await loadAndMergeImports({ source, loadImport });
  if (!loadResult.ok) {
    // Couldn't even load imports. Surface as a top-of-file error;
    // skip the rest of the pipeline (it'd just produce noise).
    diagnostics.push({
      message: loadResult.message,
      severity: "error",
      range: { startLine: 0, startCol: 0, endLine: 0, endCol: 1 },
    });
    return { diagnostics, parsedObj };
  }

  // Compute the just-imported templates (slice past the root portion
  // of the merged list). `resolveImports` writes root templates first
  // then imports, so this gives us the orchestrator's expected
  // `importedTemplates` parameter shape.
  const rootParse = safeParseStagebookYaml(source);
  const rootTemplatesCount =
    rootParse !== null && Array.isArray(rootParse.parsed?.templates)
      ? rootParse.parsed.templates.length
      : 0;
  const importedTemplates = loadResult.templates.slice(rootTemplatesCount);

  // Pre-hydration semantic checks (template-name resolution, circular
  // invocations). Catches a class of errors the orchestrator's
  // hydration step would otherwise throw on generically.
  const preHydration = collectPreHydrationIssues({
    root: (loadResult.merged ?? {}) as Record<string, unknown>,
    importedTemplates,
  });
  for (const issue of preHydration) {
    diagnostics.push({
      message: issue.message,
      severity: "error",
      range: resolveOrWalkUp(mapper, issue.path),
    });
  }

  // Run the diff orchestrator.
  const diff = runValidationDiff({ source, importedTemplates });

  if (diff.hydrationError) {
    // Hydration failed. If pre-hydration semantic already explained
    // why (e.g., "Template 'foo' is not defined"), the generic
    // hydration error is redundant noise — pre-hydration is the more
    // specific diagnostic. Otherwise surface the hydration error at
    // top of file so the user has *something*.
    if (preHydration.length === 0) {
      diagnostics.push({
        message: diff.hydrationError,
        severity: "error",
        range: { startLine: 0, startCol: 0, endLine: 0, endCol: 1 },
      });
    }
    return { diagnostics, parsedObj };
  }

  // matched: real bugs in both passes. Source-positioned by virtue of
  // being a source-pass issue. Includes cross-treatment leaks now
  // that the schema is strict by default — both passes fire on a
  // leak, diff matches them, lands here.
  for (const issue of diff.matched) {
    diagnostics.push({
      message: appendPathIfMissing(issue),
      // Lint-level walker issues (duplicate `compatibleIntroSequences:` entries,
      // #499) self-mark warning via params.severity; real bugs stay
      // errors.
      severity: issueSeverity(issue),
      range: resolveIssueRange(mapper, issue),
    });
  }

  // sourceOnly: MIXED bucket — see `runValidationDiff.ts` for the full
  // contract. Two distinct kinds of issue land here:
  //
  //   (a) Templating artifacts. The classic case is a refinement that
  //       fires on the unfilled source but passes on the hydrated form
  //       (e.g., an advancement-element rule on a template invocation too
  //       indirect for the conservative proof in #347/#784). Another common
  //       case is a reference whose producer lives in a template body
  //       — the strict reference check on source pass fires
  //       (templates not yet expanded), but the hydrated pass passes
  //       (templates injected the producer). These are not real bugs.
  //
  //   (b) Real bugs that didn't survive hydration into a matched pair.
  //       The classic case is a schema error inside an unused template
  //       definition: the source-pass schema flags it (template
  //       content is validated), but it has no hydrated counterpart
  //       (the template was never invoked, so no expansion-site
  //       instance to match against). These ARE real bugs.
  //
  // Path alone doesn't reliably tell (a) from (b) — the
  // advancement-element refinement can fire at a `templates[...]`
  // path too. Surface as warning to express the uncertainty without
  // overclaiming. The expanded-preview document still shows the full
  // hydrated-pass diagnostics for users who want to drill in.
  for (const issue of diff.sourceOnly) {
    diagnostics.push({
      message: appendPathIfMissing(issue),
      severity: "warning",
      range: resolveIssueRange(mapper, issue),
    });
  }

  // Post-fill resolved-schema validation (#398). Runs on the hydrated
  // tree to surface issues that the relaxed pre-fill schema deferred —
  // e.g. a `prompt.file` that lacks `.prompt.md` after a literal
  // (non-templated) author entry. `skipUnresolved: true` filters out
  // the "unresolved placeholder" issues that are EXPECTED in
  // authoring contexts (the host hasn't bound `${field}` slots yet);
  // those surface at runtime via the viewer's strict check or the
  // production host's own call.
  if (diff.hydrated) {
    for (const issue of groupExclusionWarnings(diff.hydrated))
      diagnostics.push({
        message: issue.message,
        severity: "warning",
        range: resolveOrWalkUp(mapper, issue.path),
      });
    const hydratedHostFields = collectUnknownHostReferenceFields(diff.hydrated);
    for (const issue of hydratedHostFields) {
      if (hostFieldIssues.some((raw) => raw.message === issue.message))
        continue;
      // Expansion can insert or reorder elements, so its indexes cannot locate
      // a raw source token. The expanded preview has the exact source range.
      diagnostics.push({
        message: issue.message,
        severity: "warning",
        range: null,
      });
    }
    const expressionTypes = await checkExpressionTypesWithLoader({
      fileObj: diff.hydrated,
      loadPrompt: loadImport,
      hostSchemas,
    });
    for (const issue of expressionTypes) {
      if (
        issue.severity === "warning" &&
        hydratedHostFields.some(
          (field) => JSON.stringify(field.path) === JSON.stringify(issue.path),
        )
      )
        continue;
      diagnostics.push({
        code: "expression-type",
        message: `${issue.message} (${formatPath(issue.path)})`,
        severity: issue.severity,
        range: resolveOrWalkUp(mapper, issue.path),
      });
    }
    const resolved = validateResolvedTreatmentFile(diff.hydrated, {
      skipUnresolved: true,
      hostSchemas,
    });
    const alreadyReported = new Set(diagnostics.map((d) => d.message));
    for (const issue of resolved.issues) {
      // Skip resolved-pass issues whose exact message already surfaced
      // from the diff buckets — e.g. a literal duplicate consent-arm
      // name (#481) fires the pre-fill uniqueness check in BOTH passes
      // (matched bucket, precise position) and again here at a walk-up
      // range; the second copy is noise.
      const message = `${issue.message} (${formatPath(issue.path)})`;
      if (alreadyReported.has(issue.message) || alreadyReported.has(message)) {
        continue;
      }
      alreadyReported.add(message);
      diagnostics.push({
        message,
        severity: "error",
        range: resolveOrWalkUp(mapper, issue.path),
      });
    }

    // Post-hydration locale-consistency rule (ADR 2026-06-localization #6):
    // every referenced prompt's frontmatter `locale` must match its
    // container's `locale` (both default `en`). Cross-file by nature — it
    // loads each prompt's frontmatter via the same `loadImport` bridge the
    // editor uses for `imports:`. Unreadable/unparseable prompts are skipped
    // (a missing prompt is reported by the file-existence checker instead).
    // Top-of-file range (null): the rule reports per (container, prompt file),
    // not a single source token, and the message names both.
    const localeMismatches = await checkPromptLocaleConsistencyWithLoader({
      fileObj: diff.hydrated,
      loadPrompt: loadImport,
    });
    for (const mismatch of localeMismatches) {
      diagnostics.push({
        message: mismatch.message,
        severity: "error",
        range: null,
      });
    }

    // Shared prompt constraints span the element and its loaded prompt file.
    const sharedConstraintIssues = await checkSharedPromptValidationWithLoader({
      fileObj: diff.hydrated,
      loadPrompt: loadImport,
    });
    for (const issue of sharedConstraintIssues) {
      diagnostics.push({
        message: issue.message,
        severity: "error",
        range: resolveOrWalkUp(mapper, issue.path),
      });
    }

    // Version consistency (#756): when this file declares `stagebook:`, an
    // import (direct or transitive) or a prompt file it uses that declares an
    // older version, or none, gets one warning at the reference that brings
    // it in.
    diagnostics.push(
      ...(await versionConsistencyDiagnostics({
        mapper,
        hydrated: diff.hydrated,
        loadImport,
        loadPrompt: loadImport,
      })),
    );

    // Post-hydration consent i18n-completeness rule (#529): a treatment locale
    // with no matching consent arm is a WARNING, not an error — consent is
    // deliberately not paired to treatments (ADR 2026-07-consent-debrief #4),
    // so a single-locale consent alongside multi-locale treatments is a
    // legitimate choice, not a bug. Pure over the hydrated tree (both locales
    // live in-file, no prompt loading). Top-of-file range (null): the rule
    // reports per missing locale and the message names the treatment(s).
    for (const gap of checkConsentLocaleCoverage(diff.hydrated)) {
      diagnostics.push({
        message: gap.message,
        severity: "warning",
        range: null,
      });
    }

    // Post-hydration unsatisfiable-condition rule (#480): a condition that
    // reads a prompt's answer but whose comparator can never match any value
    // the prompt can produce is a dead gate (submit never enables / element
    // never shows). Cross-file — it loads each referenced prompt's value
    // domain via the same `loadImport` bridge. Runs on the hydrated tree so
    // references and prompt `file:` paths are concrete; the leaf path maps
    // back to a source position via the same walk-up as the resolved-schema
    // issues above.
    const deadGates = await checkUnsatisfiableConditionsWithLoader({
      fileObj: diff.hydrated,
      loadPrompt: loadImport,
    });
    for (const issue of deadGates) {
      diagnostics.push({
        message: issue.message,
        severity: "error",
        range: resolveOrWalkUp(mapper, issue.path),
      });
    }
  }

  return { diagnostics, parsedObj };
}

/**
 * Resolve a Zod issue to a source range, with special handling for
 * the unrecognized-key issues rewritten by `safeParseTreatmentFile`.
 *
 * Those issues carry `params.badKey` and the path ends at the
 * offending key string; the existing UnrecognizedKeyQuickFixProvider
 * expects a key-token range so its `replace(diagnostic.range,
 * suggestion)` correctly renames the key (rather than replacing the
 * value). Mirrors the logic in `validateTreatmentSource`.
 */
function resolveIssueRange(
  mapper: ReturnType<typeof createPositionMapper>,
  issue: ZodIssue,
): Diagnostic["range"] {
  const params =
    issue.code === "custom"
      ? ((issue as { params?: unknown }).params as
          | { badKey?: unknown }
          | undefined)
      : undefined;
  const isUnrecognizedKey =
    params !== undefined && typeof params.badKey === "string";
  if (isUnrecognizedKey) {
    const keyRange = mapper.resolveKey(issue.path);
    if (keyRange) return keyRange;
    // Fall through to the value/walk-up resolver when resolveKey can't
    // pin a key range.
  }
  return resolveOrWalkUp(mapper, issue.path);
}

/**
 * Resolve a path to a source range; if the exact path doesn't
 * resolve (e.g., a hydrated path that points inside a template-
 * expanded subtree the source doesn't contain), walk up one segment
 * at a time and retry. As a last resort, return a top-of-file range.
 */
function resolveOrWalkUp(
  mapper: ReturnType<typeof createPositionMapper>,
  path: PropertyKey[],
): Diagnostic["range"] {
  return (
    resolvePathOrAncestor(mapper, path) ?? {
      startLine: 0,
      startCol: 0,
      endLine: 0,
      endCol: 1,
    }
  );
}

/**
 * Append the field path to a Zod issue's message so the user has
 * locational context even when the diagnostic position is approximate
 * (e.g., walk-up landed on the enclosing treatment for a hydrated
 * path). Mirrors the existing `validateTreatmentSource` behavior.
 */
function appendPathIfMissing(issue: ZodIssue | PreHydrationIssue): string {
  const pathStr = formatPath(issue.path);
  if (!pathStr || issue.message.toLowerCase().includes(pathStr.toLowerCase())) {
    return issue.message;
  }
  return `${issue.message} (${pathStr})`;
}

function formatPath(path: PropertyKey[]): string {
  if (path.length === 0) return "";
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else {
      out += out ? `.${String(segment)}` : String(segment);
    }
  }
  return out;
}

/** Severity for a matched-bucket issue: lint-level walker issues carry
 *  `params.severity === "warning"` (see validateReferences.ts, #499);
 *  everything else is an error. */
function issueSeverity(
  issue: ZodIssue | PreHydrationIssue,
): "error" | "warning" {
  const params = (issue as { params?: unknown }).params as
    | { severity?: unknown }
    | undefined;
  return params?.severity === "warning" ? "warning" : "error";
}

/**
 * Best-effort parse of the root source for the purpose of counting
 * root-level templates. Returns null on parse failure (in which case
 * the caller treats root.templates as empty).
 */
function safeParseStagebookYaml(
  source: string,
): { parsed: { templates?: unknown } } | null {
  try {
    return parseStagebookYaml(source) as {
      parsed: { templates?: unknown };
    };
  } catch {
    return null;
  }
}
