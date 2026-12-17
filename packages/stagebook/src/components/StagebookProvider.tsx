/* eslint-disable @typescript-eslint/unbound-method */
import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
} from "react";
import type { ReferenceType } from "../schemas/treatment.js";
import type { ResolvedDiscussionType } from "../schemas/resolved.js";
import { referenceSchema } from "../schemas/reference.js";
import { readReference as readSnapshotReference } from "../utils/readReference.js";
import { Missing } from "../expressions/missing.js";
import type {
  ExpressionReference,
  ExpressionTypeViolation,
} from "../expressions/evaluateExpression.js";
import {
  resolveCatalog,
  isRTLLocale,
  defaultMessages,
} from "../messages/index.js";
import type {
  NumericConstraints,
  NumericInsertion,
  NumericInsertionResult,
} from "../utils/numericResponse.js";
import type { NumericFeedback } from "../utils/numericFeedback.js";
import type { NumberFormat } from "../messages/types.js";
import type { StagebookMessages, DeepPartial } from "../messages/index.js";
import type { ChannelMappingEntry } from "../audioProbe/channelLayout.js";
import type { ChannelProbeResult } from "../audioProbe/probe.js";

// --------------- StagebookContext Interface ---------------

/** Shared numeric editor contract. Helpers apply only to own insertions;
 * remote/undo transactions bypass the filter. The host owns participant focus
 * history: blur reveals problems, only an accepted own edit clears them. */
export interface SharedNumericResponseConfig {
  name: string;
  constraints: NumericConstraints;
  prefix?: string;
  suffix?: string;
  required: boolean;
  numberFormat: NumberFormat;
  /** Undefined means omit the attribute (the default keyboard). */
  inputmode: "numeric" | undefined;
  ariaLabelledBy: string;
  filterInsertion: (change: NumericInsertion) => NumericInsertionResult;
  getFeedback: (entry: string, revealProblems: boolean) => NumericFeedback;
  onLocalEdit: (text: string) => void;
  onRemoteChange: (text: string) => void;
  onBlur: (text: string) => void;
}

export interface StagebookContext {
  // Look up one raw stored value in a singleton transport array, or [].
  // scope: "player" (current participant before assignment), "shared", or
  // a numeric seat string. Group reads are assembled by readReference.
  get(key: string, scope?: string): unknown[];

  // Write state under a DSL-derived key
  save(key: string, value: unknown, scope?: "player" | "shared"): void;

  // Seconds since current step started
  getElapsedTime(): number;

  // Advance to next step
  submit(): void;

  /**
   * Called by stagebook when stage-level conditions (#183) evaluate to
   * false and the stage should end — either at mount (skip-at-load) or
   * mid-stage (early termination). Hosts implement the advancement
   * policy: single-participant hosts typically wrap `submit()`;
   * multi-participant hosts submit for every player so dropouts don't
   * hang the stage. Distinct from `submit()` so the host can
   * differentiate "this player finished" from "the stage should end
   * for everyone." Optional — when absent, stagebook falls back to
   * `submit()` and logs a dev-mode warning.
   */
  advanceStage?: () => void;

  /**
   * Opaque host-provided identifier for the current stage instance.
   * Stagebook uses it as the identity key for `StageConditionGate`'s
   * advance latch: when `stageId` changes the latch resets, so a host
   * that reuses the provider across stages doesn't need to key-remount
   * the subtree between stages. Hosts that already remount per stage,
   * or that never change stage mid-mount, can omit it — the conditions
   * array reference is used as a fallback identity. Cross-client
   * staleness checks (e.g. "is this advance still for the stage we
   * thought it was?") belong inside the host's `advanceStage`
   * implementation, not here.
   */
  stageId?: string;

  // Content resolution — platform handles fetching, caching, retries.
  //
  // `getAssetURL(path)` returns a browser-safe URL for `path`.
  //
  // Contract:
  // - Callers pass `path` as URL-safe (segments percent-encoded if
  //   needed). The Markdown component does this segment encoding for
  //   image refs before calling here (#431); host-direct callers
  //   pass already-resolved file fields straight through.
  // - Implementations should concatenate `path` with their base URL
  //   without further re-encoding — the base URL may itself contain
  //   intentional `%XX` sequences (e.g. VS Code's `asWebviewUri`
  //   yields `https://file%2B.vscode-resource.vscode-cdn.net/...`),
  //   and re-encoding would double-encode the `%`.
  // - An `asset://…` URI names platform-provided media the host resolves
  //   at run time (to a presigned URL or similar). A host that can't
  //   resolve it (e.g. a preview with no platform backend) should return
  //   the `asset://…` URI UNCHANGED — not concatenate it onto the base.
  //   The renderer detects an unresolved `asset://` src and shows a
  //   labeled placeholder instead of a broken element (#191).
  getAssetURL(path: string): string;
  getTextContent(path: string): Promise<string>;

  /** Mapping from the served recording's sidecar, keyed by the authored
   * mediaPlayer file. Undefined means ordinary media, not a group recording.
   * The host must reject group tasks whose sidecar is missing. */
  getChannelMapping?: (
    file: string,
  ) => readonly ChannelMappingEntry[] | undefined;
  /** This session's probeChannelOrder() result, once it has one. */
  channelProbe?: ChannelProbeResult;
  /**
   * Run, or join, this session's channel-order probe (#841). A group
   * recording that needs channel order before `channelProbe` has passed
   * offers a "Prepare audio" button, and calls this from that click. Use
   * `createChannelProbe()` from `stagebook/audio-probe`: it starts a new
   * probe synchronously, inside the click, or returns one already running.
   * The promise must settle. Store every result it delivers with the
   * session and pass it back as `channelProbe`: the player may present the
   * recording from a result the host never stored otherwise. Without this,
   * such a recording is refused as before.
   */
  requestChannelProbe?: () => Promise<ChannelProbeResult>;
  /**
   * Where the host serves `stagebook/worklets/channel-count.js`, the
   * AudioWorklet module every media player with a linked timeline (and every
   * group recording) loads to check its decoded channel count. Without it
   * the module loads from a blob: URL, which a Content-Security-Policy
   * refuses unless its script directive allows `blob:`; the timeline then
   * shows the channel-layout error. Take the file from the installed
   * package, so it matches this release. The URL appears in diagnostics
   * (`onElementError`, the console), so it must not carry a token or
   * signature.
   */
  channelCountWorkletUrl?: string;

  /**
   * Monotonically increasing counter that signals cached content is stale.
   * When bumped, useTextContent re-fetches all paths. Optional — hosts that
   * never change content (production experiments) can omit it entirely.
   */
  contentVersion?: number;

  // Identity and progress
  progressLabel: string;
  playerId: string;
  position: number | undefined;
  playerCount: number | undefined;
  isSubmitted: boolean;

  // Localization (i18n). Both optional — when absent, stagebook renders its
  // chrome in English, identical to pre-i18n behavior.
  //
  // `locale` is the participant's language for this treatment (BCP-47, e.g.
  // "he" / "he-IL"). The host sets it from the resolved treatment's `locale`;
  // the browser locale is never consulted. An unknown locale falls back to
  // English with a warning. Drives both the chrome catalog and RTL direction.
  locale?: string;
  // Per-key overrides on top of the bundled catalog for `locale`. Trusted host
  // input (same tier as `playerCount`) — never researcher- or
  // participant-supplied. Lets a host retune a single string, or supply a
  // catalog for a locale stagebook doesn't ship.
  messages?: DeepPartial<StagebookMessages>;

  // Idle state — components call this to signal when the participant
  // should be allowed to appear idle (e.g., watching a video, on an
  // external link). Platform handles detection and UI.
  setAllowIdle?: (allow: boolean) => void;

  // Platform-provided renderers for service-coupled elements
  /**
   * Renders the live discussion (video/audio/text call) for a stage.
   *
   * `config` is a {@link ResolvedDiscussionType}: `showTitle`/`showNickname`
   * are real booleans, `rooms`/`layout.feeds` are concrete arrays (never a
   * surviving `${field}` placeholder string), and the schema-defaulted flags
   * (`showSelfView`, `showReportMissing`, `showAudioMute`, `showVideoMute`)
   * are always booleans. The type is backed at runtime, not enforced by the
   * compiler at the producer.
   *
   * **A host implementing this callback with its own expansion pipeline must
   * render the `data` returned by `safeParseResolvedTreatmentFile` on the fully
   * bound treatment, not the tree it passed in.** That call rejects an unbound
   * placeholder, which could otherwise reach `config` typed as a `boolean` and
   * silently invert a blind-arm title/nickname manipulation. Only its `data`
   * has the schema defaults filled in (and researcher notes removed): the
   * pre-fill `safeParseTreatmentFile` and `validateResolvedTreatmentFile` both
   * leave stages as authored, so rendering either tree leaves the defaulted
   * flags `undefined` (#793).
   *
   * Stagebook's own viewer is the exception: it renders the expanded tree,
   * checked by `validateResolvedTreatmentFile`, so it can show researcher
   * notes, and its stand-in discussion supplies those defaults itself (#791).
   */
  renderDiscussion?: (config: ResolvedDiscussionType) => React.ReactNode;
  /**
   * Renders a shared text input with collaborative editing semantics.
   * Called by `prompt` elements with `shared: true` and an openResponse
   * prompt file. (The standalone `sharedNotepad` element type was removed
   * in #250 — shared prompts are now the single path.)
   *
   * `defaultText` is placeholder-ONLY: render it as ephemeral hint text
   * that disappears once anyone types, matching non-shared open response.
   * Never seed it into the shared document — it must not appear in the
   * saved/exported value.
   */
  renderSharedNotepad?: (config: {
    padName: string;
    defaultText?: string;
    rows?: number;
    /** Id of the element that names the prompt: its visible body, or for a
     * `body: none` prompt a hidden element holding its `ariaLabel` (#718).
     * Set it as the editor's `aria-labelledby`. */
    ariaLabelledBy: string;
    /** Own transactions only; text is the editor's current merged value. */
    onLocalEdit: (text: string) => void;
    /** Refresh pending local text without delaying its commit. A former
     * typist may coalesce a correction after its last commit; idle observers
     * never start a batch. */
    onRemoteChange: (text: string) => void;
    /** Flush uncommitted local edits, never an idle/correction-only field. */
    onBlur: (text: string) => void;
  }) => React.ReactNode;
  /** Dedicated numeric collaboration slot; never falls back to a notepad.
   * Block paste/drop; render affixes in bdi and feedback on an opaque end-aligned
   * row followed by the Shared chip. Use the supplied format for the live
   * document, including edits; it can differ from the current host catalog. */
  renderSharedNumericResponse?: (
    config: SharedNumericResponseConfig,
  ) => React.ReactNode;
  // No `renderSurvey` slot: the host-rendered `type: survey` element was
  // removed in #669. Survey instruments are prompt elements (imported
  // module templates) that stagebook renders itself.

  // Optional error-reporting hook — called once per element render crash
  // caught by ElementErrorBoundary, with a structured payload. This is a
  // notification only; console.error and window.onerror still fire
  // regardless of whether this is provided.
  // Channel-layout refusals also report here, as ChannelLayoutError with
  // structured diagnostics and an empty componentStack (no render crash).
  onElementError?: (info: {
    elementType: string;
    elementName?: string;
    error: Error;
    errorInfo: React.ErrorInfo;
  }) => void;

  /**
   * Optional telemetry hook for host-contract violations (#473) — including an unavailable shared numeric renderer and a missing `attributes.stableParticipantId` at the point
   * stagebook needs it: the Qualtrics `stableParticipantId` URL-param
   * injection, where an empty id silently orphans the survey response. It is
   * **not** checked
   * eagerly at mount (most studies never use the id). This is a notification
   * only — Stagebook still renders (`console.error` fires regardless). Real
   * violations are meant to be caught earlier — in the host's CI integration
   * test (against `hasStableParticipantId`/`attributesSchema`) and at batch
   * start — and the connect/sync race by the host's readiness gate. Use this
   * to surface a slipped-through violation to telemetry (e.g. Sentry). The
   * payload never includes participant values.
   */
  onContractViolation?: (
    info:
      | {
          kind: "missingStableParticipantId" | "missingSharedNumericResponse";
          message: string;
        }
      | ExpressionTypeViolation,
  ) => void;
}

// --------------- Internal context ---------------

interface InternalStagebookContext extends StagebookContext {
  /** The same scalar/Missing or seat-preserving group read used by evaluation. */
  readReference: (reference: ExpressionReference) => unknown;
  /** Shared across expression consumers and rerenders for this provider. */
  violationKeys: Set<string>;
  // Fully-resolved chrome catalog (locale + host overrides applied), and the
  // derived text direction. Computed once by the provider; components read
  // them via `useMessages()` / `useIsRTL()`.
  resolvedMessages: StagebookMessages;
  isRTL: boolean;
}

const StagebookReactContext = createContext<InternalStagebookContext | null>(
  null,
);

// --------------- Provider ---------------

export function StagebookProvider({
  value,
  children,
}: {
  value: StagebookContext;
  children: React.ReactNode;
}) {
  const violationKeys = useRef(new Set<string>()).current;
  const readReference = React.useCallback(
    (reference: ExpressionReference): unknown => {
      const parsed = referenceSchema.safeParse(reference);
      if (!parsed.success) {
        const refString =
          typeof reference === "string" ? reference : JSON.stringify(reference);
        console.error(
          `Invalid reference: ${refString} — ${parsed.error.issues[0]?.message ?? "Malformed reference"}`,
        );
        return Missing;
      }
      // Readiness and host failures propagate: unloaded state must not be
      // mistaken for a participant's missing answer.
      return readSnapshotReference(
        parsed.data,
        (key, scope) => value.get(key, scope),
        {
          position: value.position,
          playerCount: value.playerCount,
        },
      );
    },
    [value],
  );

  // Resolve the chrome catalog once per locale/override change (resolving it on
  // every render would be a hot-path regression).
  const resolvedMessages = React.useMemo(
    () => resolveCatalog(value.locale, value.messages),
    [value.locale, value.messages],
  );
  const isRTL = isRTLLocale(value.locale);

  const internal: InternalStagebookContext = React.useMemo(
    () => ({ ...value, readReference, violationKeys, resolvedMessages, isRTL }),
    [value, readReference, violationKeys, resolvedMessages, isRTL],
  );

  // Note (#473): the required `attributes.stableParticipantId` is NOT checked
  // here. Most studies never use it (no Qualtrics, no explicit reference, and
  // the export linkage is joined host-side), so an eager mount check would
  // complain about a value that's never touched. Instead the contract is
  // checked lazily at the one place stagebook itself consumes the id — the
  // Qualtrics `stableParticipantId` URL-param injection (see `Qualtrics`) — and enforced
  // upstream by the host (CI integration test against `hasStableParticipantId`,
  // batch-start preflight, readiness gate). The `onContractViolation` hook is
  // fired from that use site, not from here.

  return (
    <StagebookReactContext.Provider value={internal}>
      {children}
    </StagebookReactContext.Provider>
  );
}

// --------------- Hooks ---------------

export function useStagebookContext(): InternalStagebookContext {
  const ctx = useContext(StagebookReactContext);
  if (!ctx) {
    throw new Error(
      "useStagebookContext must be used within a <StagebookProvider>. " +
        "Wrap your component tree with <StagebookProvider value={...}>.",
    );
  }
  return ctx;
}

export function useReadReference(reference: string | ReferenceType): unknown {
  const { readReference } = useStagebookContext();
  return readReference(reference);
}

/**
 * The resolved chrome message catalog for the active locale.
 *
 * Unlike `useStagebookContext`, this does **not** throw when used outside a
 * `<StagebookProvider>` — it falls back to the English catalog. That keeps the
 * standalone form components (Slider, Loading, TextArea, …) usable without a
 * provider while still localizing when rendered inside one.
 */
export function useMessages(): StagebookMessages {
  const ctx = useContext(StagebookReactContext);
  return ctx?.resolvedMessages ?? defaultMessages.en;
}

/** Whether the active locale renders right-to-left. Falls back to `false`
 *  (LTR) outside a provider, same rationale as `useMessages`. */
export function useIsRTL(): boolean {
  const ctx = useContext(StagebookReactContext);
  return ctx?.isRTL ?? false;
}

export function useSave(): StagebookContext["save"] {
  const { save } = useStagebookContext();
  return save;
}

export function useElapsedTime(): number {
  const { getElapsedTime } = useStagebookContext();
  return getElapsedTime();
}

// --------------- Content hooks ---------------

export interface TextContentResult {
  data: string | undefined;
  isLoading: boolean;
  error: Error | undefined;
}

export function useTextContent(path: string): TextContentResult {
  const { getTextContent, contentVersion } = useStagebookContext();
  const [data, setData] = useState<string | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  // Ref `getTextContent` so a rebuilt StagebookContext (fresh function
  // identity each render) doesn't cause the fetch effect to re-fire on
  // every parent re-render (#105). Intentional cache busts are signaled
  // via `contentVersion` instead of function identity.
  const getTextContentRef = useRef(getTextContent);
  getTextContentRef.current = getTextContent;

  useEffect(() => {
    if (!path) {
      setData(undefined);
      setError(undefined);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setError(undefined);

    getTextContentRef
      .current(path)
      .then((text) => {
        if (!cancelled) {
          setData(text);
          setIsLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err : new Error(String(err)));
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
    // contentVersion is bumped by the host when cached content should be
    // re-fetched (e.g. VS Code preview refresh). getTextContent is ref'd
    // to avoid re-fetches from unstable context identity (#105).
  }, [path, contentVersion ?? 0]);

  return { data, isLoading, error };
}
