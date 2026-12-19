/**
 * Cross-stage reference validation for treatment files (#197).
 *
 * Two rules:
 * 1. **No forward references** — applies to every reference site. A reference
 *    whose target storage key is produced by a *later* stage in the flow is
 *    rejected. External references (entryUrl, attributes, …) are
 *    always valid.
 * 2. **No always-skip-at-load** — simulate the entire stage condition with
 *    stage clocks at zero and new answers Missing. Prior/external values
 *    stay unknown. Report one root issue only when the gate cannot be true
 *    under any prior/external outcome.
 *
 * Named discussion conditions also get Rule 2, but only their own new record
 * is Missing: other stage elements can still produce data while a discussion
 * is hidden. A discussion cannot wait for metrics it must itself produce.
 * Element-level, display, urlParam, and groupComposition references retain
 * their "wait for data" semantics.
 */

import { groupExclusionSites } from "./groupExclusionCriteria.js";
import { getReferenceKeyAndPath } from "../utils/reference.js";
import { conditionIsAlwaysFalseAtLoad } from "./conditionLoadSimulation.js";
import { walkExpression } from "../expressions/index.js";
import {
  referenceSchema,
  formatReference,
  type ReferenceType,
} from "./reference.js";

/** Full-tree discovery visits references in every operand and case branch;
 * literal data, comparison values and template fields are opaque. */
function* walkReferenceNodes(
  conditions: unknown,
  pathPrefix: (string | number)[],
) {
  for (const visit of walkExpression(conditions, {
    path: pathPrefix,
    allowImplicitArray: true,
  })) {
    if (
      (visit.kind === "reference" || visit.kind === "leaf") &&
      visit.node &&
      typeof visit.node === "object" &&
      !Array.isArray(visit.node)
    ) {
      yield {
        leaf: visit.node as Record<string, unknown>,
        path: visit.path,
      };
    }
  }
}

/** Normalize a raw reference value (string or structured) into the
 *  structured form. Returns null if the input is malformed — callers skip
 *  malformed refs since they're a different class of error (caught by
 *  schema validation, not the walker).
 */
function normalizeReference(input: unknown): ReferenceType | null {
  // Expressions preserve authored descriptors, so canonicalize structured
  // positions too (for example quoted "0" becomes seat 0) before applying
  // roster and producer-scope rules.
  const parsed = referenceSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/** Structured issue emitted by the walker. Translated to zod issues by the
 *  caller. `path` is relative to the top-level treatment file. */
export interface ReferenceValidationIssue {
  path: (string | number)[];
  message: string;
  /** Lint-level issues (duplicate `introSequences:` entries) carry
   *  "warning"; absent means error. Threaded through the schema's
   *  superRefine as zod `params.severity` so the diagnostic layers
   *  (validateTreatment, validateTreatmentDiff) can downgrade without
   *  message sniffing. */
  severity?: "error" | "warning";
  /** Publication also checks measurement availability in directly supplied filled trees. */
  measurement?: boolean;
}

/** Discriminator for which rules apply at a given reference site. */
type ReferenceKind =
  | "stageCondition"
  | "elementCondition"
  | "displayReference"
  | "urlParam"
  | "discussionCondition"
  | "groupExclusionCriteria"
  | "groupComposition";

/** Ranks for the linear "who runs first" order within a single treatment.
 *  groupComposition < intro < gameStage[0] < … < gameStage[n] < exit[0] …
 *  Intro is collapsed to a single rank because intro sequences are
 *  interchangeable (a treatment can pair with any of them at runtime).
 *  Within-intro-sequence ordering is validated separately per sequence. */
const RANK_GROUP_COMPOSITION = -1;
const RANK_INTRO = 0;
const RANK_GAME_BASE = 1;

/** The types of reference whose target keys are **produced by a stage**. A
 *  reference of any other type (entryUrl, attributes, …) is external
 *  and always valid regardless of position. Named discussion blocks produce
 *  host-written metrics under discussion_<name>, just as elements produce
 *  their named records. */
const STAGE_PRODUCED_REF_TYPES = new Set([
  "discussion",
  "stage",
  "prompt",
  "submitButton",
  "qualtrics",
  "mediaPlayer",
  "timeline",
  "trackedLink",
]);

/**
 * Main entrypoint — given a parsed treatment-file tree, walks every reference
 * site and returns validation issues. Accepts `unknown` because the walker
 * runs pre-validation (zod `superRefine`'s input is partially-valid).
 */
export function validateTreatmentFileReferences(
  treatmentFile: unknown,
): ReferenceValidationIssue[] {
  const issues: ReferenceValidationIssue[] = [];
  if (!isRecord(treatmentFile)) return issues;

  const introSequences = toArray(treatmentFile.introSequences);
  const treatments = toArray(treatmentFile.treatments);

  // Build the set of keys produced by any game stage or exit step across
  // all treatments. Intro-step references to any of these are forward
  // references (intro always runs before game/exit). Passed to
  // validateStepSequence so intro validation catches the cross-phase case
  // even though intros don't otherwise know about game/exit data.
  const laterPhaseKeys = new Set<string>();
  for (const treatment of treatments) {
    if (!isRecord(treatment)) continue;
    for (const stage of toArray(treatment.gameStages)) {
      for (const key of collectStepKeys(stage, true)) laterPhaseKeys.add(key);
    }
    for (const step of toArray(treatment.exitSequence)) {
      for (const key of collectStepKeys(step)) laterPhaseKeys.add(key);
    }
  }

  // Consent-produced keys (#481). Consent is a CLOSED scope: these keys
  // are audit-only and never enter any provides-set — a reference to one
  // from intro/game/exit is an error (policy, not storage
  // isolation), and consent steps may not read later-phase data (consent
  // runs first). Union across arms is fine for the audit-only check: a
  // participant sees exactly one arm, and referencing ANY arm's key from
  // outside consent is illegal regardless of which arm ran.
  const consentArms = toArray(treatmentFile.consent);
  const consentProducedKeys = new Set<string>();
  for (const arm of consentArms) {
    if (!isRecord(arm)) continue;
    for (const step of toArray(arm.steps)) {
      for (const key of collectStepKeys(step)) consentProducedKeys.add(key);
    }
  }

  // Intro-phase produced keys, tracked per sequence (#499) plus the
  // merged union. Which set a treatment validates against depends on
  // its declared `compatibleIntroSequences:` pairing — see resolvePairing below.
  //
  // `collectStepKeys` iterates a step's elements; `collectProducedKeys`
  // operates on a single element and skips anything that isn't an
  // element. Passing a step to `collectProducedKeys` was a pre-existing
  // bug (#321 follow-up) that left this set empty — the result was
  // silently masked by a `globalProducedKeys` fallthrough that's been
  // removed (strict-by-default). Intro keys now flow correctly.
  const introKeysBySequence = new Map<string, Set<string>>();
  const introProducedKeys = new Set<string>();
  for (const seq of introSequences) {
    if (!isRecord(seq)) continue;
    const seqKeys = new Set<string>();
    for (const step of toArray(seq.introSteps)) {
      for (const key of collectStepKeys(step)) {
        seqKeys.add(key);
        introProducedKeys.add(key);
      }
    }
    if (typeof seq.name === "string") {
      introKeysBySequence.set(seq.name, seqKeys);
    }
  }

  // Consent arms (#481): validate each arm in isolation. Later-phase
  // keys for consent = EVERYTHING else (intro + game/exit) —
  // consent runs first, so any reference out of the arm is a cross-phase
  // forward reference.
  const postConsentKeys = new Set<string>([
    ...introProducedKeys,
    ...laterPhaseKeys,
  ]);
  consentArms.forEach((arm, armIdx) => {
    if (!isRecord(arm)) return;
    validateStepSequence({
      steps: toArray(arm.steps),
      sequencePath: ["consent", armIdx, "steps"],
      phase: "consent",
      issues,
      laterPhaseKeys: postConsentKeys,
    });
  });

  // Intro sequences: validate each sequence in isolation for within-sequence
  // forward references, cross-phase forward references into game/exit, and
  // stage-level always-skip.
  introSequences.forEach((seq, seqIdx) => {
    if (!isRecord(seq)) return;
    const steps = toArray(seq.introSteps);
    validateStepSequence({
      steps,
      sequencePath: ["introSequences", seqIdx, "introSteps"],
      phase: "intro",
      issues,
      laterPhaseKeys,
      consentKeys: consentProducedKeys,
    });
  });

  // Each treatment has its own game/exit rank space, scoped to the
  // intro sequences it declares (#499).
  treatments.forEach((treatment, treatmentIdx) => {
    if (!isRecord(treatment)) return;
    const pairing = resolvePairing({
      treatment,
      treatmentPath: ["treatments", treatmentIdx],
      introKeysBySequence,
      hasIntroCollection: treatmentFile.introSequences !== undefined,
      introProducedKeys,
      issues,
    });
    validateTreatment({
      treatment,
      treatmentPath: ["treatments", treatmentIdx],
      introProducedKeys: pairing.availableIntroKeys,
      pairing: pairing.declaredKeySets
        ? {
            declaredKeySets: pairing.declaredKeySets,
            introKeysBySequence,
          }
        : undefined,
      consentKeys: consentProducedKeys,
      issues,
    });
  });

  return issues;
}

/** Result of interpreting one treatment's declared `compatibleIntroSequences:`. */
interface PairingResolution {
  /** Intro keys the treatment's references may resolve against: the
   *  union of the declared sequences' keys, or the file-wide union
   *  when the declaration can't be interpreted (placeholder, missing
   *  field, or no introSequences collection to resolve against). */
  availableIntroKeys: Set<string>;
  /** Per-declared-sequence key sets for the positive "every listed
   *  sequence provides it" check. Null when the check must be skipped
   *  (can't-prove posture, #480). */
  declaredKeySets: Map<string, Set<string>> | null;
}

/**
 * Interpret a treatment's `compatibleIntroSequences:` declaration (#499)
 * and emit name-resolution issues. Returns which intro keys the treatment may
 * reference and (when provable) the per-sequence sets for the positive
 * check.
 *
 * Can't-prove cases fall back to the pre-#499 union behavior so a single
 * root cause (unresolved placeholder, missing required field — the
 * schema already errors on that) doesn't cascade into noise:
 *   - field missing or not an array/string → union, no checks
 *   - whole-field `${...}` placeholder → union, no checks
 *   - any per-item `${...}` placeholder → union, dangling-name checks
 *     still run on the concrete items
 *   - no `introSequences:` collection in the file → union (empty), no
 *     name checks (the other half may live in an importing file)
 */
function resolvePairing({
  treatment,
  treatmentPath,
  introKeysBySequence,
  hasIntroCollection,
  introProducedKeys,
  issues,
}: {
  treatment: Record<string, unknown>;
  treatmentPath: (string | number)[];
  introKeysBySequence: Map<string, Set<string>>;
  hasIntroCollection: boolean;
  introProducedKeys: Set<string>;
  issues: ReferenceValidationIssue[];
}): PairingResolution {
  const fallback: PairingResolution = {
    availableIntroKeys: introProducedKeys,
    declaredKeySets: null,
  };
  const declared = treatment.compatibleIntroSequences;
  if (!Array.isArray(declared)) return fallback;

  const treatmentName =
    typeof treatment.name === "string" ? treatment.name : "(unnamed)";
  const seen = new Set<string>();
  let provable = true;
  const concreteNames: string[] = [];

  declared.forEach((entry, entryIdx) => {
    if (typeof entry !== "string") {
      // Malformed item — schema's job, not ours.
      provable = false;
      return;
    }
    if (entry.includes("${")) {
      // Unresolved template placeholder: the full set is unknowable on
      // this pass, but concrete siblings can still be name-checked.
      provable = false;
      return;
    }
    if (seen.has(entry)) {
      issues.push({
        path: [...treatmentPath, "compatibleIntroSequences", entryIdx],
        message: `Treatment "${treatmentName}" lists intro sequence "${entry}" more than once in \`compatibleIntroSequences:\` (duplicate entry).`,
        severity: "warning",
      });
      return;
    }
    seen.add(entry);
    if (hasIntroCollection && !introKeysBySequence.has(entry)) {
      const defined = [...introKeysBySequence.keys()];
      const definedNote =
        defined.length > 0
          ? ` Defined in this file: ${defined.join(", ")}.`
          : " This file defines no named intro sequences.";
      issues.push({
        path: [...treatmentPath, "compatibleIntroSequences", entryIdx],
        message: `Treatment "${treatmentName}" lists intro sequence "${entry}", but no intro sequence with that name is defined.${definedNote}`,
      });
      return;
    }
    concreteNames.push(entry);
  });

  if (!hasIntroCollection || !provable) return fallback;

  const declaredKeySets = new Map<string, Set<string>>();
  const availableIntroKeys = new Set<string>();
  for (const name of concreteNames) {
    const keys = introKeysBySequence.get(name);
    if (!keys) continue; // dangling — already reported above
    declaredKeySets.set(name, keys);
    for (const key of keys) availableIntroKeys.add(key);
  }
  return { availableIntroKeys, declaredKeySets };
}

// ---------------------------------------------------------------------------
// Per-sequence (intro or exit) and per-treatment walkers
// ---------------------------------------------------------------------------

/** Validate a linear sequence of steps (intro sequence). Each step has its
 *  own rank within the sequence; later steps can reference earlier steps. */
function validateStepSequence({
  steps,
  sequencePath,
  phase,
  issues,
  priorPhaseKeys,
  laterPhaseKeys,
  consentKeys,
}: {
  steps: unknown[];
  sequencePath: (string | number)[];
  phase: "intro" | "exit" | "consent";
  issues: ReferenceValidationIssue[];
  /** Keys produced by earlier phases (for exit sequences: intro + game). */
  priorPhaseKeys?: Set<string>;
  /** Keys produced by later phases. Any intro-step reference to one of
   *  these is a cross-phase forward reference. */
  laterPhaseKeys?: Set<string>;
  /** Audit-only consent keys (#481) — non-consent walkers pass these so
   *  a reference to one gets the audit-only error. */
  consentKeys?: Set<string>;
}): void {
  // Build producedAt: key → earliest step index that produces it.
  const producedAt = new Map<string, number>();
  steps.forEach((step, stepIdx) => {
    for (const key of collectStepKeys(step)) {
      if (!producedAt.has(key)) producedAt.set(key, stepIdx);
    }
  });

  steps.forEach((step, stepIdx) => {
    if (!isRecord(step)) return;
    addLoadIssue(step, [...sequencePath, stepIdx], stepIdx, producedAt, issues);
    const sites = enumerateStepSites(step, [...sequencePath, stepIdx]);
    for (const site of sites) {
      applyRules({
        site,
        enclosingRank: stepIdx,
        producedAt,
        issues,
        priorPhaseKeys,
        laterPhaseKeys,
        consentKeys,
        phaseLabel:
          phase === "intro"
            ? "intro step"
            : phase === "consent"
              ? "consent step"
              : "exit step",
        laterPhasesDescription:
          phase === "consent" ? "intro, game, or exit" : undefined,
      });
    }
  });
}

/** Pairing context for the positive per-sequence check (#499). Present
 *  only when the treatment's `compatibleIntroSequences:` declaration was
 *  fully concrete and resolvable. */
interface PairingContext {
  /** name → produced keys, for each sequence the treatment declares. */
  declaredKeySets: Map<string, Set<string>>;
  /** name → produced keys for EVERY sequence in the file — used to
   *  hint when a reference's producer exists but isn't declared. */
  introKeysBySequence: Map<string, Set<string>>;
  /** key → earliest own (game/exit) producer rank, ignoring intro
   *  seeding. Lets the positive check stand down when the treatment
   *  itself produces the key before the referencing site. */
  ownProducedAt: Map<string, number>;
}

function validateTreatment({
  treatment,
  treatmentPath,
  introProducedKeys,
  pairing,
  consentKeys,
  issues,
}: {
  treatment: Record<string, unknown>;
  treatmentPath: (string | number)[];
  introProducedKeys: Set<string>;
  pairing?: Omit<PairingContext, "ownProducedAt">;
  /** Audit-only consent keys (#481) for the closed-scope error. */
  consentKeys?: Set<string>;
  issues: ReferenceValidationIssue[];
}): void {
  const gameStages = toArray(treatment.gameStages);
  const exitSequence = toArray(treatment.exitSequence);

  // Per-treatment ranks: game stages 1..K, exit entries K+1…. Intro sits
  // at a single virtual rank (RANK_INTRO) before game stages; its produced
  // keys are in `introProducedKeys` and treated as "always earlier."
  const producedAt = new Map<string, number>();
  // Own-production ranks, kept separately from the intro-seeded map: a
  // key both intro-provided and own-produced resolves at RANK_INTRO in
  // `producedAt` (earliest wins), which would otherwise hide the own
  // producer from the positive pairing check.
  const ownProducedAt = new Map<string, number>();
  // Pre-seed intro keys at RANK_INTRO so forward comparisons always place
  // them before any game/exit rank.
  for (const key of introProducedKeys) {
    if (!producedAt.has(key)) producedAt.set(key, RANK_INTRO);
  }
  gameStages.forEach((stage, idx) => {
    for (const key of collectStepKeys(stage, true)) {
      if (!producedAt.has(key)) producedAt.set(key, RANK_GAME_BASE + idx);
      if (!ownProducedAt.has(key)) ownProducedAt.set(key, RANK_GAME_BASE + idx);
    }
  });
  exitSequence.forEach((step, idx) => {
    for (const key of collectStepKeys(step)) {
      if (!producedAt.has(key))
        producedAt.set(key, RANK_GAME_BASE + gameStages.length + idx);
      if (!ownProducedAt.has(key))
        ownProducedAt.set(key, RANK_GAME_BASE + gameStages.length + idx);
    }
  });
  const pairingContext: PairingContext | undefined = pairing
    ? { ...pairing, ownProducedAt }
    : undefined;

  // A boundary follows the last producer in its phase. No exit step
  // (including the first) has run at gameEnd.
  const lastGameRank = RANK_GAME_BASE + gameStages.length - 1;
  for (const { timing, conditions, path } of groupExclusionSites(
    treatment,
    treatmentPath,
  )) {
    for (const site of enumerateConditionReferenceSites(conditions, path)) {
      applyRules({
        site: { ...site, kind: "groupExclusionCriteria" },
        enclosingRank:
          timing === "gameEnd"
            ? lastGameRank
            : lastGameRank + exitSequence.length,
        producedAt,
        issues,
        pairing: pairingContext,
        consentKeys,
      });
    }
  }

  // groupComposition runs before any stage — can only reference intro +
  // external.
  const groupComposition = toArray(treatment.groupComposition);
  groupComposition.forEach((player, playerIdx) => {
    if (!isRecord(player)) return;
    const conditionsBase = [
      ...treatmentPath,
      "groupComposition",
      playerIdx,
      "conditions",
    ];
    for (const { leaf, path } of walkReferenceNodes(
      player.conditions,
      conditionsBase,
    )) {
      const ref = normalizeReference(leaf.reference);
      if (ref === null) continue;
      applyRules({
        site: {
          reference: ref,
          kind: "groupComposition" as const,
          path: [...path, "reference"],
        },
        enclosingRank: RANK_GROUP_COMPOSITION,
        producedAt,
        issues,
        allowedProducerRanks: new Set([RANK_INTRO]),
        pairing: pairingContext,
        consentKeys,
      });
    }
  });

  // Game stages
  gameStages.forEach((stage, stageIdx) => {
    if (!isRecord(stage)) return;
    const rank = RANK_GAME_BASE + stageIdx;
    const stagePath = [...treatmentPath, "gameStages", stageIdx];
    addLoadIssue(
      stage,
      stagePath,
      rank,
      producedAt,
      issues,
      treatment.playerCount,
    );
    for (const site of enumerateStepSites(stage, stagePath)) {
      applyRules({
        site,
        enclosingRank: rank,
        producedAt,
        issues,
        phaseLabel: "game stage",
        pairing: pairingContext,
        consentKeys,
      });
    }
    // Discussion conditions nested under the stage
    const discussion = stage.discussion;
    if (isRecord(discussion)) {
      const name = discussion.name;
      if (typeof name === "string" && !name.includes("${")) {
        const key = `discussion_${name}`;
        // Only this discussion's own new record is unavailable until it
        // mounts. Other elements remain able to unlock its conditions.
        if (
          producedAt.get(key) === rank &&
          conditionIsAlwaysFalseAtLoad(discussion.conditions, {
            currentKeys: new Set([key]),
            playerCount:
              typeof treatment.playerCount === "number"
                ? treatment.playerCount
                : undefined,
          })
        )
          issues.push({
            path: [...stagePath, "discussion", "conditions"],
            message:
              "Discussion conditions can never become true before this discussion starts. Its own metrics are unavailable until it starts. Use an absence check such as doesNotExist or a condition that other elements or earlier stages can satisfy.",
          });
      }
      for (const { leaf, path } of walkReferenceNodes(discussion.conditions, [
        ...stagePath,
        "discussion",
        "conditions",
      ])) {
        const ref = normalizeReference(leaf.reference);
        if (ref === null) continue;
        applyRules({
          site: {
            reference: ref,
            kind: "discussionCondition",
            path: [...path, "reference"],
          },
          enclosingRank: rank,
          producedAt,
          issues,
          phaseLabel: "game stage",
          pairing: pairingContext,
          consentKeys,
        });
      }
    }
  });

  // Exit sequence
  exitSequence.forEach((step, stepIdx) => {
    if (!isRecord(step)) return;
    const rank = RANK_GAME_BASE + gameStages.length + stepIdx;
    const stepPath = [...treatmentPath, "exitSequence", stepIdx];
    addLoadIssue(
      step,
      stepPath,
      rank,
      producedAt,
      issues,
      treatment.playerCount,
    );
    for (const site of enumerateStepSites(step, stepPath)) {
      applyRules({
        site,
        enclosingRank: rank,
        producedAt,
        issues,
        phaseLabel: "exit step",
        pairing: pairingContext,
        consentKeys,
      });
    }
  });
}

/** One proof and one diagnostic per stage gate, after the flow establishes
 * which keys are genuinely new at that stage. No roster is invented for intro
 * steps or an unresolved treatment playerCount. */
function addLoadIssue(
  step: Record<string, unknown>,
  path: (string | number)[],
  rank: number,
  producedAt: ReadonlyMap<string, number>,
  issues: ReferenceValidationIssue[],
  playerCount?: unknown,
): void {
  const currentKeys = new Set(
    [...collectStepKeys(step, path.at(-2) === "gameStages")].filter(
      (key) => producedAt.get(key) === rank,
    ),
  );
  if (
    conditionIsAlwaysFalseAtLoad(step.conditions, {
      currentKeys,
      playerCount: typeof playerCount === "number" ? playerCount : undefined,
    })
  )
    issues.push({
      path: [...path, "conditions"],
      measurement: enumerateConditionReferenceSites(step.conditions, []).some(
        ({ reference }) => reference.source === "stage",
      ),
      message:
        "Stage-level conditions will always skip the stage at load. The condition cannot be true with stage clocks at zero and new answers Missing, regardless of prior or external answers. Use an absence check such as doesNotExist to remain until data arrives, or move the gate to an element.",
    });
}

// ---------------------------------------------------------------------------
// Reference-site enumeration
// ---------------------------------------------------------------------------

interface RefSite {
  /** The reference, normalized to its structured form (#240). */
  reference: ReferenceType;
  kind: ReferenceKind;
  path: (string | number)[];
}

/** Enumerate every reference site inside a single step/stage:
 *  stage-level conditions + every element's conditions + display refs +
 *  urlParam refs. Discussion conditions are handled separately at the
 *  stage walker (they live on `stage.discussion.conditions`, not on an
 *  element).
 *
 *  The shared expression walker visits every registered operand, including
 *  calculations and lazy branches, while keeping literal payloads opaque.
 */
export function enumerateStepSites(
  step: unknown,
  stepPath: (string | number)[],
): RefSite[] {
  const sites: RefSite[] = [];
  if (!isRecord(step)) return sites;

  // Stage-level conditions
  for (const { leaf, path } of walkReferenceNodes(step.conditions, [
    ...stepPath,
    "conditions",
  ])) {
    const ref = normalizeReference(leaf.reference);
    if (ref === null) continue;
    sites.push({
      reference: ref,
      kind: "stageCondition",
      path: [...path, "reference"],
    });
  }

  // Element-level sites
  const elements = toArray(step.elements);
  elements.forEach((element, elemIdx) => {
    if (!isRecord(element)) return;
    const elemPath = [...stepPath, "elements", elemIdx];
    const elemType = element.type;

    // conditions on any element
    for (const { leaf, path } of walkReferenceNodes(element.conditions, [
      ...elemPath,
      "conditions",
    ])) {
      const ref = normalizeReference(leaf.reference);
      if (ref === null) continue;
      sites.push({
        reference: ref,
        kind: "elementCondition",
        path: [...path, "reference"],
      });
    }

    // display element: its own top-level `reference` field
    if (elemType === "display") {
      const ref = normalizeReference(element.reference);
      if (ref !== null) {
        sites.push({
          reference: ref,
          kind: "displayReference",
          path: [...elemPath, "reference"],
        });
      }
    }

    // trackedLink / qualtrics: each urlParams entry can carry a reference
    if (elemType === "trackedLink" || elemType === "qualtrics") {
      const urlParams = toArray(element.urlParams);
      urlParams.forEach((param, paramIdx) => {
        if (!isRecord(param)) return;
        const ref = normalizeReference(param.reference);
        if (ref === null) return;
        sites.push({
          reference: ref,
          kind: "urlParam",
          path: [...elemPath, "urlParams", paramIdx, "reference"],
        });
      });
    }
  });

  return sites;
}

/** Registered condition references for metadata-aware post-hydration rules.
 * Keep full-tree and dotted/structured normalization shared with the
 * reachability walker; arbitrary properties named `reference` aren't sites. */
export function enumerateConditionReferenceSites(
  conditions: unknown,
  path: (string | number)[],
): { reference: ReferenceType; path: (string | number)[] }[] {
  const sites: { reference: ReferenceType; path: (string | number)[] }[] = [];
  for (const { leaf, path: leafPath } of walkReferenceNodes(conditions, path)) {
    const reference = normalizeReference(leaf.reference);
    if (reference !== null)
      sites.push({ reference, path: [...leafPath, "reference"] });
  }
  return sites;
}

// ---------------------------------------------------------------------------
// Rule application
// ---------------------------------------------------------------------------

function applyRules({
  site,
  enclosingRank,
  producedAt,
  issues,
  priorPhaseKeys,
  laterPhaseKeys,
  allowedProducerRanks,
  phaseLabel,
  pairing,
  consentKeys,
  laterPhasesDescription,
}: {
  site: RefSite;
  enclosingRank: number;
  producedAt: Map<string, number>;
  issues: ReferenceValidationIssue[];
  /** For exit-phase walkers: keys produced by earlier phases that aren't
   *  in the exit-local producedAt map. */
  priorPhaseKeys?: Set<string>;
  /** For intro-phase walkers: keys produced by later phases. Any target in
   *  this set is a cross-phase forward reference. */
  laterPhaseKeys?: Set<string>;
  /** For groupComposition: a whitelist of producer ranks that the target
   *  key must live in. Anything else (or a non-whitelisted stage-produced
   *  target) is rejected. */
  allowedProducerRanks?: Set<number>;
  /** Context word used in error messages — "game stage", "intro step", … */
  phaseLabel?: string;
  /** Treatment walkers only (#499): declared-pairing context for the
   *  "every listed sequence provides it" check and the undeclared-
   *  sequence hint on unknown references. */
  pairing?: PairingContext;
  /** Audit-only consent keys (#481). When the referenced key resolves
   *  ONLY to a consent response, emit the closed-scope error instead of
   *  the generic unknown-reference message. */
  consentKeys?: Set<string>;
  /** Overrides the "(game or exit)" phrase in the cross-phase
   *  forward-reference message — the consent walker's later phases are
   *  everything. */
  laterPhasesDescription?: string;
}): void {
  // Try to derive the storage key from the (already normalised) ref.
  let referenceKey: string;
  try {
    ({ referenceKey } = getReferenceKeyAndPath(site.reference));
  } catch {
    // Malformed references are a different class of error — not our job.
    return;
  }

  // Render the ref back to its dotted form for error messages.
  const refStr = formatReference(site.reference);
  // Determine the source. External sources always validate; stage-produced
  // sources go through the producer check.
  const refType = site.reference.source;
  const location =
    refType === "stage" || refType === "presence"
      ? { path: site.path, measurement: true }
      : { path: site.path };

  // `attributes.sampleId` (#473) is the per-assignment data-row id, minted
  // at game-stage start — it does not exist during groupComposition or
  // intro. Like a forward reference, a pre-game read is always empty at
  // runtime, so flag it. The rest of `attributes.*` is host-maintained and
  // available from connect, so only the `sampleId` subpath is gated. Phase
  // is read from `phaseLabel`/`allowedProducerRanks` rather than the numeric
  // rank, because the intro walker reuses `enclosingRank` as a within-
  // sequence step index, not a phase rank. Exit steps run after the game,
  // so sampleId is available there.
  const isPreGame =
    phaseLabel === "intro step" ||
    phaseLabel === "consent step" ||
    allowedProducerRanks !== undefined;
  if (
    refType === "attributes" &&
    "path" in site.reference &&
    site.reference.path[0] === "sampleId" &&
    isPreGame
  ) {
    const phase = phaseLabel ?? "groupComposition";
    issues.push({
      ...location,
      message: `Reference "${refStr}" reads attributes.sampleId, which is assigned at game-stage start and is empty during ${phase}. Move the reference to a game or exit stage.`,
    });
    return;
  }

  if (
    refType === "presence" &&
    (site.kind === "groupExclusionCriteria" ||
      (site.kind === "stageCondition" && phaseLabel === "game stage"))
  ) {
    issues.push({
      ...location,
      message: `Live presence reference "${refStr}" cannot control game stage advancement or group exclusion. Use named stage measurements instead.`,
    });
    return;
  }
  if (!STAGE_PRODUCED_REF_TYPES.has(refType)) return;

  // A stage or discussion name may be a template field during authoring. Resolve its
  // producer after fill; a concrete reference must still find a concrete name.
  if (
    (refType === "discussion" || refType === "stage") &&
    "name" in site.reference &&
    site.reference.name.includes("${")
  )
    return;

  // Look up the producer rank. A named source must resolve to a producer
  // in this treatment's reachable scope, even when the host writes its data.
  const producerRank =
    producedAt.get(referenceKey) ??
    (priorPhaseKeys?.has(referenceKey) ? RANK_INTRO : undefined);
  if (producerRank === undefined) {
    // Cross-phase forward reference: intro-step site referencing a key
    // produced by any later phase (game / exit) across treatments.
    if (laterPhaseKeys?.has(referenceKey)) {
      const phase = phaseLabel ?? "stage";
      issues.push({
        ...location,
        message: `Reference "${refStr}" points at data produced by a later phase (${laterPhasesDescription ?? "game or exit"}) than this ${phase}. Forward references across phases are always falsy at runtime — move the reference or reorder the flow.`,
      });
      return;
    }
    // #481: consent is a closed scope. A key produced only by a consent
    // arm is audit-only — recorded with the data, never readable from
    // intro, game, or exit.
    if (consentKeys?.has(referenceKey)) {
      issues.push({
        ...location,
        message: `Reference "${refStr}" reads a consent response (storage key "${referenceKey}"). Consent responses are audit-only and cannot be referenced outside the consent phase.`,
      });
      return;
    }
    // Unknown reference: the target key isn't produced anywhere this
    // treatment can reach. Strict by default (#321): every reference
    // must resolve to a producer in the consuming treatment's
    // reachable set (intros + own gameStages + own exit). The
    // previous `globalProducedKeys` fallthrough was relaxed to allow
    // any key produced anywhere in the file, which silently masked
    // three categories of real bug: cross-treatment leaks (producer
    // in another treatment), references to keys produced only in an
    // uninvoked template, and refs to keys in templates this
    // treatment doesn't invoke. All three look the same at runtime
    // (consumer's participant never traverses the producer) and now
    // surface here at the source position.
    //
    // On the source pass (pre-hydration), this rule will false-fire
    // on legitimate template-injected references — their producer is
    // in a template that this treatment invokes, but `producedAt`
    // doesn't see template content until expansion. The diff
    // orchestrator (`runValidationDiff`) routes those to the
    // `sourceOnly` bucket and the editor surfaces them as warnings,
    // not errors. Single-pass callers that validate raw source
    // directly should use the orchestrator if they want to
    // distinguish artifacts from real bugs; runtime hosts that
    // validate hydrated content see this check fire only on real
    // unreachable references.
    // Scope wording depends on which walker is calling us. Intro
    // sequences validate in isolation (their reachable set is just the
    // earlier intro steps in this sequence); treatments validate
    // against `producedAt` seeded with intro + own gameStages + own
    // exit + invoked templates. `phaseLabel === "intro step"` is the
    // tell that we're in the intro-sequence walker.
    const inIntroSequence = phaseLabel === "intro step";
    const inConsentArm = phaseLabel === "consent step";
    const scopeDescription = inConsentArm
      ? "this consent arm"
      : inIntroSequence
        ? "this intro sequence"
        : "this treatment";
    const reachableDescription = inConsentArm
      ? "earlier in this consent arm (consent is a closed scope — it runs before everything and cannot read other arms or later phases)"
      : inIntroSequence
        ? "earlier in this intro sequence"
        : "in this treatment's intro, game, or exit stages (or in a template this treatment invokes)";
    // #499: if some sequence in the file DOES produce the key but this
    // treatment doesn't declare it, say so — the fix is usually to add
    // the sequence to `introSequences:`, not to rename anything.
    let undeclaredHint = "";
    if (pairing) {
      const undeclaredProducers = [...pairing.introKeysBySequence]
        .filter(
          ([name, keys]) =>
            keys.has(referenceKey) && !pairing.declaredKeySets.has(name),
        )
        .map(([name]) => `"${name}"`);
      if (undeclaredProducers.length > 0) {
        undeclaredHint = ` The key IS produced by intro sequence${
          undeclaredProducers.length > 1 ? "s" : ""
        } ${undeclaredProducers.join(", ")} — add ${
          undeclaredProducers.length > 1 ? "them" : "it"
        } to this treatment's \`compatibleIntroSequences:\` if this treatment may follow ${
          undeclaredProducers.length > 1 ? "them" : "it"
        }.`;
      }
    }
    if (refType === "stage") {
      issues.push({
        ...location,
        message: `Reference "${refStr}" does not match a named game stage in this treatment.`,
      });
      return;
    }
    const producerDescription =
      refType === "discussion" ? "discussion block" : `${refType} element`;
    const producerKind =
      refType === "discussion" ? "discussion block" : "element";
    issues.push({
      ...location,
      message: `Reference "${refStr}" doesn't match any ${producerDescription} reachable from ${scopeDescription}. Check the name — no ${producerKind} produces the storage key "${referenceKey}" ${reachableDescription}.${undeclaredHint}`,
    });
    return;
  }

  // #499 positive pairing check: a reference that resolves from intro
  // data must be provided by EVERY intro sequence this treatment
  // declares — the host may launch the treatment after any of them.
  // Stands down when the treatment itself produces the key at or
  // before the referencing site (then no sequence needs to supply it).
  if (
    pairing &&
    producerRank === RANK_INTRO &&
    (pairing.ownProducedAt.get(referenceKey) ?? Infinity) > enclosingRank
  ) {
    const missing = [...pairing.declaredKeySets]
      .filter(([, keys]) => !keys.has(referenceKey))
      .map(([name]) => `"${name}"`);
    if (missing.length > 0) {
      issues.push({
        ...location,
        message: `Reference "${refStr}" is not provided by intro sequence${
          missing.length > 1 ? "s" : ""
        } ${missing.join(", ")} listed in this treatment's \`compatibleIntroSequences:\`. A treatment's references must resolve in every intro sequence it may follow.`,
      });
      return;
    }
  }

  // groupComposition: target must be in the allowed-rank whitelist.
  // When the whitelist applies and the producer is in it, the
  // reference is good — skip the rank-based forward-ref check below.
  // (The rank model puts groupComposition at -1, which is numerically
  // less than RANK_INTRO. A naive Rule 1 application would reject any
  // intro reference as a "forward reference," but allowedProducerRanks
  // is exactly the whitelist that says "yes, this is reachable from
  // groupComposition despite the rank arithmetic.")
  if (allowedProducerRanks) {
    if (!allowedProducerRanks.has(producerRank)) {
      issues.push({
        ...location,
        message: `groupComposition condition references "${refStr}", which is produced by a game or exit stage. groupComposition is evaluated before any stage runs — it can only reference intro-phase data or external values (entryUrl.params.*, attributes.*, …).`,
      });
    }
    return;
  }

  // Rule 1 — forward reference. Reject if the producer is in a later stage.
  if (producerRank > enclosingRank) {
    const phase = phaseLabel ?? "stage";
    issues.push({
      ...location,
      message:
        site.kind === "groupExclusionCriteria"
          ? `Reference "${refStr}" reads exit data unavailable at gameEnd. Move the rule to batchClose.`
          : `Reference "${refStr}" points at data produced by a later ${phase} (rank ${String(producerRank)}) than the one this condition/reference belongs to (rank ${String(enclosingRank)}). Forward references are always falsy at runtime — reorder the stages or move the reference.`,
    });
    return;
  }
}

// ---------------------------------------------------------------------------
// Produced-key collection
// ---------------------------------------------------------------------------

/** Intro and exit steps can have names, but only game stages produce stage metrics. */
function collectStepKeys(step: unknown, gameStage = false): Set<string> {
  const keys = new Set<string>();
  if (!isRecord(step)) return keys;
  if (gameStage && typeof step.name === "string" && !step.name.includes("${"))
    keys.add(`stage_${step.name}`);
  for (const el of toArray(step.elements)) {
    collectProducedKeys(el, keys);
  }
  if (isRecord(step.discussion)) {
    const name = step.discussion.name;
    // Unnamed discussions do not expose a metrics record. Template names
    // become producers after expansion, when their concrete key is known.
    if (typeof name === "string" && name.length > 0 && !name.includes("${"))
      keys.add(`discussion_${name}`);
  }
  return keys;
}

/** Map an element to its storage key (or keys) and add them to `acc`.
 *  The key conventions mirror `getReferenceKeyAndPath` so lookups line up.
 */
function collectProducedKeys(element: unknown, acc: Set<string>): void {
  if (!isRecord(element)) return;
  const type = element.type;
  const name = element.name;
  if (typeof type !== "string") return;
  if (
    typeof name === "string" &&
    (type === "prompt" ||
      type === "submitButton" ||
      type === "qualtrics" ||
      type === "mediaPlayer" ||
      type === "timeline" ||
      type === "trackedLink")
  ) {
    acc.add(`${type}_${name}`);
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function toArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
