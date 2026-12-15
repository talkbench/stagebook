import { ErrorCallout } from "../ErrorCallout.js";
import React, {
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { isYouTubeURL } from "./mediaPlayer/isYouTubeURL.js";
import { parseVTT, type CaptionCue } from "./mediaPlayer/parseVTT.js";
import { YouTubePlayer } from "./mediaPlayer/YouTubePlayer.js";
import { HTML5Controls, YouTubeControls } from "./mediaPlayer/controls.js";
import { useRegisterPlayback } from "../playback/PlaybackProvider.js";
import type { PlaybackHandle } from "../playback/PlaybackHandle.js";
import { seekWindow, withSeekWindow } from "../playback/windowedHandle.js";
import { atClipEnd, clipWindow } from "./mediaPlayer/clipEnd.js";
import { createSeekCoalescer } from "./mediaPlayer/seekCoalescer.js";
import { createPlaybackVisibility } from "./mediaPlayer/playbackVisibility.js";
import { createMediaStateTelemetry } from "./mediaPlayer/mediaStateTelemetry.js";
import {
  AWAY_RESUME_WATCHDOG_MS,
  AWAY_RETURN_GRACE_MS,
  createAwayPause,
  loggedAwayPauses,
} from "./mediaPlayer/awayPause.js";
import {
  AWAY_LOG_THRESHOLD_MS,
  awayReason,
  readPageState,
  watchPageState,
  type AwayTrigger,
} from "../../utils/pageAway.js";
import {
  computeWatchedCoverage,
  computeWatchedRanges,
  endsMidPlayback,
  playbackMilestones,
} from "../../utils/watchedRanges.js";
import {
  computeBucketCount,
  createPeaksArrays,
  accumulatePeaks,
  allBuffersSilent,
} from "./mediaPlayer/waveformCapture.js";
import { setChannelGain } from "./mediaPlayer/muteChannels.js";
import { buildPlaybackGraph } from "./mediaPlayer/playbackGraph.js";
import { useMessages, useIsRTL } from "../StagebookProvider.js";
import { focusRingCss } from "../focusRing.js";
import type {
  VideoEvent,
  VideoPlaybackRecord,
  MediaAudioState,
  MediaStateEvent,
} from "../../schemas/mediaPlayerRecord.js";
export type {
  VideoEvent,
  VideoPlaybackRecord,
} from "../../schemas/mediaPlayerRecord.js";
import { mediaPlayerRecordSchema } from "../../schemas/mediaPlayerRecord.js";
import {
  resolveChannelLayout,
  ChannelLayoutError,
  type ChannelMappingEntry,
  type ParticipantAudioTrack,
} from "../../audioProbe/channelLayout.js";
import type { ChannelProbeResult } from "../../audioProbe/probe.js";
import {
  describeError,
  workletLoadHint,
} from "../../audioProbe/workletLoad.js";
import { ChannelLayoutFailure } from "./mediaPlayer/ChannelLayoutFailure.js";
import { ChannelProbePending } from "./mediaPlayer/ChannelProbePending.js";
import { monitorChannelCount } from "./mediaPlayer/channelCountMonitor.js";

// Preserve each event's required payload while recordEvent adds stage time.
type TransportEvent = Exclude<VideoEvent, MediaStateEvent>;
// Records pass unknown keys through, so every event type has `reason` as an
// `unknown` key; keep only a declared one (#844).
type DeclaredReason<Event> = Event extends { reason?: infer Reason }
  ? unknown extends Reason
    ? never
    : Exclude<Reason, undefined>
  : never;
type VideoEventDetails<Event = TransportEvent> = Event extends TransportEvent
  ? Pick<
      Event,
      "type" | "videoTime" | "fromTime" | "playbackRate" | "presentedFrameTime"
    > & {
      reason?: DeclaredReason<Event>;
    }
  : never;

function isAbortError(error: unknown): boolean {
  // Check the name rather than the browser-specific message or realm.
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AbortError"
  );
}

export interface MediaPlayerProps {
  channelMapping?: readonly ChannelMappingEntry[];
  channelProbe?: ChannelProbeResult;
  /** Run or join the session's channel probe from a click (#841). */
  requestChannelProbe?: () => Promise<ChannelProbeResult>;
  onChannelError?: (error: ChannelLayoutError) => void;
  /** Where the host serves `stagebook/worklets/channel-count.js`; without
   * it the channel-count worklet loads from a blob: URL (#837). */
  channelCountWorkletUrl?: string;
  name: string;
  url: string;
  /** Stable authored asset identity when the resolved URL can expire/change. */
  sourceId?: string;
  /** Host-restored record, consumed once on mount for the same media/window. */
  initialRecord?: VideoPlaybackRecord;
  save: (key: string, value: unknown) => void;
  getElapsedTime: () => number;
  onComplete?: () => void;
  syncToStageTime?: boolean;
  submitOnComplete?: boolean;
  playVideo?: boolean;
  playAudio?: boolean;
  captionsURL?: string;
  startAt?: number;
  stopAt?: number;
  allowScrubOutsideBounds?: boolean;
  stepDuration?: number;
  playback?: "once" | "manual";
  autoplay?: boolean;
  controls?: {
    playPause?: boolean;
    seek?: boolean;
    step?: boolean;
    speed?: boolean;
  };
  /**
   * Pause while the participant is away from the page (#844): `hidden` for
   * a hidden page, `unfocused` also for a window without focus. Ignored with
   * `syncToStageTime`, which validation rejects.
   */
  pauseWhen?: readonly AwayTrigger[];
  /** Resume on return when the player paused it. Default true. */
  resumeOnReturn?: boolean;
  /** Seconds to step back on an automatic resume, clamped to startAt. */
  rewindOnResume?: number;
}

// #760: a presented frame can lead the playback clock. Limit early
// completion to the documented 30 fps tolerance, in media seconds.
const MAX_FRAME_LEAD_SECONDS = 1 / 30;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function playbackVisibility(initial?: VideoPlaybackRecord) {
  return createPlaybackVisibility({
    now: () => performance.now(),
    hidden:
      typeof document !== "undefined" && document.visibilityState === "hidden",
    focused: typeof document !== "undefined" && document.hasFocus(),
    initial,
  });
}

function awayPause(initial?: VideoPlaybackRecord) {
  return createAwayPause({
    now: () => performance.now(),
    initial: { stats: initial, logged: loggedAwayPauses(initial?.events) },
  });
}

// The resume control shown when the player paused while the participant was
// away and did not resume on return (#844).
const AWAY_RESUME_STYLE: React.CSSProperties = {
  background: "rgba(28,28,30,0.96)",
  border: "1px solid rgba(255,255,255,0.2)",
  borderRadius: "0.5rem",
  padding: "0.75rem 1.25rem",
  cursor: "pointer",
  color: "#fff",
  fontSize: "0.875rem",
  fontWeight: 500,
  maxWidth: "calc(100% - 2rem)",
};
const AWAY_RESUME_OVERLAY_STYLE: React.CSSProperties = {
  ...AWAY_RESUME_STYLE,
  position: "absolute",
  top: "50%",
  left: "50%",
  transform: "translate(-50%, -50%)",
};

// Subtle edge for the video viewport. Without this, near-white content
// (a washed-out background, a whiteboard) bleeds into the surrounding page.
// A 1px inset ring via boxShadow keeps layout identical to a border-less
// viewport (no size inflation) while still delimiting the edge.
const VIEWPORT_STYLE: React.CSSProperties = {
  position: "relative",
  borderRadius: "0.5rem",
  overflow: "hidden",
  boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.06)",
};

/** Reject URLs with dangerous protocols (javascript:, data:, vbscript:, etc.) */
function isSafeURL(url: string): boolean {
  try {
    const parsed = new URL(url, window.location.href);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// Number of repeated keydown events before entering fast-scrub mode
const HOLD_REPEAT_THRESHOLD = 10;

// Quiet period that ends a stream of seeks — a drag, held keys — logged as
// one seek (#682).
const SEEK_SETTLE_MS = 500;

// Marks each player's container, so a control press can tell focus held in a
// different player from focus held anywhere else (#695).
const PLAYER_SELECTOR = "[data-stagebook-media-player]";

/** Whether `el` sits inside a media player other than `own`. */
function isInOtherPlayer(el: Element | null, own: HTMLElement | null) {
  const player = el?.closest(PLAYER_SELECTOR);
  return !!player && player !== own;
}

// Initial-start buttons keep native Enter/Space activation even in manual
// mode, where the container otherwise suppresses Enter and toggles on Space.
function keepInitialButtonActivation(
  e: React.KeyboardEvent<HTMLButtonElement>,
) {
  if (e.key === "Enter" || e.key === " ") e.stopPropagation();
}

function matchingRecord({
  initialRecord,
  name,
  url,
  sourceId,
  startAt,
  stopAt,
}: Pick<
  MediaPlayerProps,
  "initialRecord" | "name" | "url" | "sourceId" | "startAt" | "stopAt"
>): VideoPlaybackRecord | undefined {
  const parsed = mediaPlayerRecordSchema.safeParse(initialRecord);
  if (!parsed.success) return undefined;
  const record = parsed.data;
  const sameSource =
    sourceId !== undefined && record.sourceId !== undefined
      ? sourceId === record.sourceId
      : url === record.url;
  return record.name === name &&
    sameSource &&
    (record.startAt ?? 0) === (startAt ?? 0) &&
    record.stopAt === stopAt
    ? record
    : undefined;
}

/** A channel probe this player asked the host for, from its own click (#841). */
type RequestedProbe =
  | { status: "idle" }
  | { status: "running" }
  | { status: "done"; result?: ChannelProbeResult };

export function MediaPlayer(props: MediaPlayerProps) {
  const youtube = Boolean(isYouTubeURL(props.url));
  const [requested, setRequested] = useState<RequestedProbe>({
    status: "idle",
  });
  // The host's probe once it passes; until then, any the player asked for.
  const probe =
    props.channelProbe?.verdict !== "pass" &&
    requested.status === "done" &&
    requested.result
      ? requested.result
      : props.channelProbe;
  const layout = useMemo(() => {
    if (props.channelMapping === undefined) return undefined;
    try {
      if (youtube)
        throw new ChannelLayoutError([
          {
            code: "mapping",
            message: "Group channel mappings require an HTML media recording.",
          },
        ]);
      return resolveChannelLayout(props.channelMapping, probe);
    } catch (error) {
      if (error instanceof ChannelLayoutError) return error;
      throw error;
    }
  }, [props.channelMapping, probe, youtube]);
  const request = props.requestChannelProbe;
  if (
    layout instanceof ChannelLayoutError &&
    request &&
    requested.status !== "done" &&
    layout.diagnostics.every((d) => d.code === "probe")
  ) {
    // Only the probe is missing, and the host can run one: wait for it.
    // A failed result, or a request that throws or rejects, ends in the
    // refusal below; the participant isn't offered another try. A request
    // that never settles leaves the player waiting, so hosts must settle it
    // (createChannelProbe() always does).
    return (
      <ChannelProbePending
        name={props.name}
        running={requested.status === "running"}
        onPrepare={() => {
          let pending: Promise<ChannelProbeResult>;
          try {
            // Inside the click, so a new probe can start its audio.
            pending = request();
          } catch {
            setRequested({ status: "done" });
            return;
          }
          setRequested({ status: "running" });
          pending.then(
            (result) => setRequested({ status: "done", result }),
            () => setRequested({ status: "done" }),
          );
        }}
      />
    );
  }
  if (layout instanceof ChannelLayoutError) {
    return (
      <ChannelLayoutFailure
        name={props.name}
        error={layout}
        onError={props.onChannelError}
      />
    );
  }
  // A new group recording/layout needs a fresh media node/graph. Web Audio
  // cannot bind the same element to a second source node, even after closing
  // its context. Rotating a signed URL for the same authored asset keeps the
  // graph and live playback history; the core records that transport boundary.
  return (
    <MediaPlayerSession
      key={
        layout
          ? JSON.stringify([props.sourceId ?? props.url, layout])
          : "ordinary"
      }
      {...props}
      groupTracks={layout}
    />
  );
}

function MediaPlayerSession(
  props: MediaPlayerProps & { groupTracks?: readonly ParticipantAudioTrack[] },
) {
  const [failure, setFailure] = useState<{
    url: string;
    error: ChannelLayoutError;
  } | null>(null);
  if (failure?.url === props.url)
    return (
      <ChannelLayoutFailure
        name={props.name}
        error={failure.error}
        onError={props.onChannelError}
      />
    );
  return (
    <MediaPlayerCore
      {...props}
      onCaptureError={(error) => setFailure({ url: props.url, error })}
    />
  );
}

function MediaPlayerCore({
  name,
  url,
  sourceId,
  initialRecord,
  save,
  getElapsedTime,
  onComplete,
  syncToStageTime = false,
  submitOnComplete = false,
  playVideo = true,
  playAudio = true,
  captionsURL,
  startAt,
  stopAt,
  allowScrubOutsideBounds = false,
  stepDuration = 1,
  playback,
  autoplay,
  controls,
  pauseWhen,
  resumeOnReturn = true,
  rewindOnResume = 0,
  groupTracks,
  channelCountWorkletUrl,
  onCaptureError,
}: MediaPlayerProps & {
  groupTracks?: readonly ParticipantAudioTrack[];
  onCaptureError: (error: ChannelLayoutError) => void;
}) {
  const messages = useMessages();
  // Text chrome (captions, error overlays, play-once) follows the locale
  // direction; the transport/scrub axis stays LTR via the component root.
  const localeDir = useIsRTL() ? "rtl" : "ltr";
  const youtubeVideoId = isYouTubeURL(url);
  const saveKey = `mediaPlayer_${name}`;

  // Effective playback mode: explicit value wins; otherwise "once" when no
  // controls or syncToStageTime are configured (avoids the frozen-frame state
  // where the video has no way to start).
  const hasAnyControls =
    controls !== undefined &&
    (controls.playPause || controls.seek || controls.step || controls.speed);
  const effectivePlayback =
    playback ?? (hasAnyControls || syncToStageTime ? "manual" : "once");
  const effectiveAutoplay = autoplay ?? effectivePlayback === "once";

  // Defense-in-depth: reject dangerous URL protocols. Element.tsx already
  // resolves relative paths via getAssetURL(), so this guards against
  // javascript:, data:, and other non-HTTP schemes reaching a <video> src.
  // The actual early return for this is deferred until *after* all hooks
  // (just above the render branches) so the hook count stays constant when a
  // single instance transitions unsafe→safe in place — otherwise React's
  // rules of hooks are violated and the component throws (#484). The
  // URL-fetching effects below already guard on isSafeURL, so deferring the
  // return never lets an unsafe URL be fetched.
  const urlIsUnsafe = !youtubeVideoId && !isSafeURL(url);

  // Validate only the initial seed, not ongoing host reads/saves. Never merge
  // a malformed or different source's history into this measurement. Parsing
  // clones the host's record; appends below also leave earlier saves immutable.
  const [restoredRecord] = useState(() =>
    matchingRecord({ initialRecord, name, url, sourceId, startAt, stopAt }),
  );
  const eventsRef = useRef<VideoEvent[]>(restoredRecord?.events ?? []);
  const [initialVisibility] = useState(() =>
    playbackVisibility(restoredRecord),
  );
  const visibilityRef = useRef(initialVisibility);
  // Pausing while the participant is away (#844). Its counters are saved only
  // when it is on: a 0 always means measured, and no field means not.
  const awayEnabled =
    pauseWhen !== undefined && pauseWhen.length > 0 && !syncToStageTime;
  const awayEnabledRef = useRef(awayEnabled);
  awayEnabledRef.current = awayEnabled;
  const [initialAway] = useState(() => awayPause(restoredRecord));
  const awayRef = useRef(initialAway);
  // The next pause event is the player's own: logged after a second away,
  // or never.
  const autoPauseRef = useRef(false);
  // The next play event is the player's own resume. `long`: the absence
  // lasted a second or more. A rewind is logged in the same save as the play.
  const autoResumeRef = useRef<{ long: boolean; seek?: VideoEvent } | null>(
    null,
  );
  const awayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearAwayTimer = useCallback(() => {
    if (awayTimerRef.current === null) return;
    clearTimeout(awayTimerRef.current);
    awayTimerRef.current = null;
  }, []);
  // The wait before resuming on a return by focus, and the resume watchdog.
  const awayReturnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const awayWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearReturnTimers = useCallback(() => {
    for (const ref of [awayReturnTimerRef, awayWatchdogRef]) {
      if (ref.current === null) continue;
      clearTimeout(ref.current);
      ref.current = null;
    }
  }, []);
  // Shown when the player paused and did not resume on return.
  const [awayNotice, setAwayNoticeState] = useState(false);
  const awayNoticeRef = useRef(false);
  const setAwayNotice = useCallback((next: boolean) => {
    awayNoticeRef.current = next;
    setAwayNoticeState(next);
  }, []);
  const resumeAfterSeekRef = useRef(false);
  const seekedPositionRef = useRef<number | null>(null);
  const [initialMediaState] = useState(() =>
    createMediaStateTelemetry(
      restoredRecord?.events,
      restoredRecord?.mediaStateEventsDropped,
    ),
  );
  const mediaStateRef = useRef(initialMediaState);
  const readAudioRef = useRef<() => MediaAudioState>(() => ({
    muted: null,
    volume: null,
  }));
  const finalAudioRef = useRef<MediaAudioState | null>(null);
  useLayoutEffect(
    () => () => {
      // Read before passive cleanup destroys YouTube/the channel graph.
      finalAudioRef.current = readAudioRef.current();
    },
    [],
  );
  const positionRef = useRef<() => number>(() => 0);
  // A restored open interval is unverified. The first local event records the
  // session break before appending; merely opening a page makes no host write.
  const pendingRestoreRef = useRef(eventsRef.current.length > 0);
  const appendToLog = useCallback((batch: VideoEvent[]) => {
    const first = batch[0];
    if (!first) return;
    if (pendingRestoreRef.current) {
      pendingRestoreRef.current = false;
      eventsRef.current = [
        ...eventsRef.current,
        {
          type: "restored",
          videoTime: first.type === "seek" ? first.fromTime : first.videoTime,
          stageTimeElapsed: first.stageTimeElapsed,
        },
      ];
    }
    eventsRef.current = [...eventsRef.current, ...batch];
  }, []);
  const logIdentityRef = useRef({ name, source: sourceId ?? url, url });
  const videoRef = useRef<HTMLVideoElement>(null);
  const channelCheckRequestedRef = useRef(false);
  const startCaptureRef = useRef<(capturePeaks?: boolean) => void>(() => {});
  // The <video> as last mounted. React clears videoRef before unmount
  // cleanups run, and the stage-end close still reads its position (#677).
  const lastVideoElRef = useRef<HTMLVideoElement | null>(null);
  const attachVideo = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    if (el) lastVideoElRef.current = el;
  }, []);
  const containerRef = useRef<HTMLDivElement>(null);
  const effectivePlaybackRef = useRef(effectivePlayback);
  effectivePlaybackRef.current = effectivePlayback;
  const effectiveAutoplayRef = useRef(effectiveAutoplay);
  effectiveAutoplayRef.current = effectiveAutoplay;
  // Each source has its own initial start. Promise callbacks retain this
  // token, so a rejected start for an old URL cannot revive its button.
  const initialStartRef = useRef({
    url,
    ready: false,
    attempted: false,
    pending: false,
    started: false,
  });
  if (initialStartRef.current.url !== url) {
    initialStartRef.current = {
      url,
      ready: false,
      attempted: false,
      pending: false,
      started: false,
    };
  }
  // Re-register the participant handle after lifecycle transitions so its
  // consumers redraw controls/help. Retained handles also read the live ref.
  const [initialStartVersion, setInitialStartVersion] = useState(0);
  const notifyInitialStart = useCallback(() => {
    setInitialStartVersion((version) => version + 1);
  }, []);
  const initialStart = initialStartRef.current;
  const showPlayOnce =
    (effectivePlayback === "once" || effectiveAutoplay) &&
    initialStart.ready &&
    !initialStart.started &&
    !initialStart.pending &&
    (!effectiveAutoplay || initialStart.attempted);

  // Per-instance class for the container's `:focus` ring. Same useId
  // pattern as Timeline / Button / Slider — pairs with the Timeline
  // ring so the two stacked components feel visually coherent and the
  // "keyboard shortcuts are live" signal is identical across both.
  const reactId = useId();
  const safeId = reactId.replace(/[^a-zA-Z0-9_-]/g, "");
  const containerClass = `stagebook-mediaplayer-${safeId}`;

  // Ref unstable callbacks so `recordEvent`, `handleEnded`, and
  // `handleTimeUpdate` stay identity-stable even when the parent passes
  // fresh `save` / `onComplete` / `getElapsedTime` references (#105).
  // `handleTimeUpdate` in particular fires every animation frame during
  // playback — re-creating its closure on every render cascades through
  // every JSX handler tied to the <video> element.
  const saveRef = useRef(save);
  saveRef.current = save;
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const getElapsedTimeRef = useRef(getElapsedTime);
  getElapsedTimeRef.current = getElapsedTime;

  const observeAudio = useCallback(() => {
    if (logClosedRef.current) return;
    mediaStateRef.current.observeAudio(readAudioRef.current(), () => ({
      videoTime: positionRef.current(),
      stageTimeElapsed: getElapsedTimeRef.current(),
    }));
  }, []);
  const stopObservedPlayback = useCallback(() => {
    resumeAfterSeekRef.current = false;
    visibilityRef.current.setPlaying(false);
  }, []);
  const handleWaiting = useCallback(
    (event: React.SyntheticEvent<HTMLVideoElement>) => {
      const wasPlaying = visibilityRef.current.isPlaying();
      // Buffering can precede seeking. Preserve prior-active evidence in
      // either event order without reusing an earlier completed seek position.
      if (wasPlaying) seekedPositionRef.current = null;
      resumeAfterSeekRef.current =
        !event.currentTarget.paused &&
        (resumeAfterSeekRef.current || wasPlaying);
      visibilityRef.current.setPlaying(false);
    },
    [],
  );
  const handleSeeking = useCallback(
    (event: React.SyntheticEvent<HTMLVideoElement>) => {
      resumeAfterSeekRef.current =
        !event.currentTarget.paused &&
        (resumeAfterSeekRef.current || visibilityRef.current.isPlaying());
      seekedPositionRef.current = null;
      visibilityRef.current.setPlaying(false);
    },
    [],
  );
  const resumeAfterSeek = useCallback(
    (event: React.SyntheticEvent<HTMLVideoElement>) => {
      const video = event.currentTarget;
      if (resumeAfterSeekRef.current && event.type === "seeked")
        seekedPositionRef.current = video.currentTime;
      // WebKit can resume buffered media without another playing event. Data
      // may become ready only after seeked, so retain prior-active evidence for
      // canplay as well. Neither event may resume an unfinished or paused seek.
      if (
        resumeAfterSeekRef.current &&
        !video.paused &&
        !video.ended &&
        !video.seeking &&
        video.readyState >= 3
      ) {
        visibilityRef.current.setPlaying(true);
        resumeAfterSeekRef.current = false;
      }
    },
    [],
  );

  // Seeks that arrive as a stream — from a sibling Timeline, or the scrub
  // bar — are logged once the stream settles (#682). appendEventRef is set
  // below, once the record's fields are in scope.
  const appendEventRef = useRef<
    (event: VideoEvent, preceding?: readonly VideoEvent[]) => void
  >(() => {});
  // Set once the player has unmounted and closed its log (#677). A sibling
  // can still hold the handle until it re-renders; its seeks log nothing.
  const logClosedRef = useRef(false);
  const [seekLog] = useState(() =>
    createSeekCoalescer(
      (seek) =>
        appendEventRef.current({
          type: "seek",
          videoTime: seek.videoTime,
          stageTimeElapsed: seek.stageTimeElapsed,
          fromTime: seek.fromTime,
        }),
      SEEK_SETTLE_MS,
    ),
  );
  // Transport acting on a player paused for an absence whose pause isn't
  // logged yet: log that pause first, so later events follow it (#844).
  // Set once the away bookkeeping is in scope, below.
  const logPendingAwayRef = useRef<() => void>(() => {});
  const recordSeek = useCallback(
    (fromTime: number, videoTime: number) => {
      if (logClosedRef.current) return;
      logPendingAwayRef.current();
      seekLog.seek(fromTime, videoTime, getElapsedTimeRef.current());
    },
    [seekLog],
  );

  const [isPaused, setIsPaused] = useState(true);
  // YouTube reported ENDED. Its time can then fall a little short of its
  // duration, so the end-of-clip check also trusts this (#684). HTML5 needs
  // no flag: at its natural end currentTime equals the duration exactly.
  const [ytEnded, setYtEnded] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState<number>(0);
  // Keep metadata available after the media node/API is torn down, so the
  // final `removed` save retains the same coverage denominator.
  const measuredDurationRef = useRef<number | undefined>(
    restoredRecord?.duration,
  );
  useLayoutEffect(() => {
    const previous = logIdentityRef.current;
    if (previous.name !== name || previous.source !== (sourceId ?? url)) {
      // Another measurement must not inherit this source's observations.
      seekLog.cancel();
      const seed = matchingRecord({
        initialRecord,
        name,
        url,
        sourceId,
        startAt,
        stopAt,
      });
      eventsRef.current = seed?.events ?? [];
      mediaStateRef.current.cancel();
      mediaStateRef.current = createMediaStateTelemetry(
        seed?.events,
        seed?.mediaStateEventsDropped,
      );
      visibilityRef.current = playbackVisibility(seed);
      clearAwayTimer();
      clearReturnTimers();
      awayRef.current = awayPause(seed);
      autoPauseRef.current = false;
      autoResumeRef.current = null;
      setAwayNotice(false);
      resumeAfterSeekRef.current = false;
      measuredDurationRef.current = seed?.duration;
      pendingRestoreRef.current = eventsRef.current.length > 0;
    } else if (previous.url !== url) {
      // Rotating a signed URL reloads the backend for the same authored asset.
      // Retain closed ranges but don't extend its old, unverified interval
      // from a new playhead. Record the boundary with the next event.
      visibilityRef.current.setPlaying(false);
      resumeAfterSeekRef.current = false;
      mediaStateRef.current.flush();
      seekLog.flush();
      appendToLog(mediaStateRef.current.drain());
      pendingRestoreRef.current = eventsRef.current.length > 0;
    }
    logIdentityRef.current = { name, source: sourceId ?? url, url };
    // Layout timing precedes the new backend's ready/play. Window updates
    // keep the existing handle and re-clip the raw history on its next save.
  }, [
    name,
    url,
    sourceId,
    initialRecord,
    startAt,
    stopAt,
    seekLog,
    appendToLog,
    clearAwayTimer,
    clearReturnTimers,
    setAwayNotice,
  ]);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [cues, setCues] = useState<CaptionCue[]>([]);
  const [captionText, setCaptionText] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Clear any prior error state when the source changes (e.g. parent
  // swaps to a different clip). Without this the player would stay
  // stuck in the error state forever after a single load failure.
  // Also reset autoplay state so a new URL gets a fresh attempt.
  useEffect(() => {
    setLoadError(null);
    setYtEnded(false);
    stopAtReachedRef.current = false;
  }, [url]);

  // Pre-flight HEAD check for `Accept-Ranges` (#424). The existing
  // detection at handleLoadedMetadata can only catch the case when
  // the browser exposes the broken state via `seekable.length=0`
  // (Chrome). Firefox and Linux WebKit both falsely report
  // `seekable=[0, duration]` even when ranges aren't supported —
  // their seek would silently fail with no diagnostic.
  //
  // The HEAD response's `Accept-Ranges` header is the authoritative
  // signal across every engine, so we probe it on mount and warn
  // proactively if missing. Failures (CORS, network, server doesn't
  // support HEAD) fall through silently to the existing
  // loadedmetadata-based check — no worse than today.
  const acceptRangesWarnedRef = useRef(false);
  useEffect(() => {
    acceptRangesWarnedRef.current = false;
    if (youtubeVideoId || !url || !isSafeURL(url)) return;
    const controller = new AbortController();
    fetch(url, { method: "HEAD", signal: controller.signal })
      .then((response) => {
        if (!response.ok) return;
        const acceptRanges = response.headers.get("accept-ranges");
        if (!acceptRanges || acceptRanges.toLowerCase() === "none") {
          acceptRangesWarnedRef.current = true;
          console.warn(
            `[MediaPlayer] ${url} returned without "Accept-Ranges: bytes". ` +
              `The browser may not be able to seek the video — researchers ` +
              `may see seek controls snap back toward the start. Check the ` +
              `asset server's range-request configuration. If the asset is ` +
              `cross-origin and seeking actually works, the server may need ` +
              `to expose the header via "Access-Control-Expose-Headers: ` +
              `Accept-Ranges" — without that, this check sees null and ` +
              `false-positives.`,
          );
        }
      })
      .catch(() => {
        // Best-effort. CORS blocks header reads from cross-origin
        // responses that don't expose them, the network may be
        // offline, the server may not support HEAD, etc. — in any
        // of those cases we fall through to the loadedmetadata-
        // based check (which works on Chrome at least).
      });
    return () => controller.abort();
  }, [url, youtubeVideoId]);

  // YouTube-only: handle registered by YouTubePlayer once the IFrame API is ready
  const [ytHandle, setYtHandle] = useState<PlaybackHandle | null>(null);
  // Child effect cleanup invalidates the handle before the parent's queued
  // readiness effect runs; it must not start a player just destroyed.
  const liveYtHandleRef = useRef<PlaybackHandle | null>(null);
  // YouTube reports a pause by postMessage, so isPaused() lags a pause the
  // participant just made. Until it reports, an absence must not mistake
  // that pause for playback and claim it as the player's own (#844).
  const ytPauseRequestedRef = useRef(false);
  const requestYtPause = useCallback((h: PlaybackHandle | null) => {
    if (!h) return;
    ytPauseRequestedRef.current = true;
    h.pause();
  }, []);
  const markInitialStarted = useCallback(() => {
    const attempt = initialStartRef.current;
    if (attempt.started && !attempt.pending) return;
    attempt.started = true;
    attempt.pending = false;
    notifyInitialStart();
  }, [notifyInitialStart]);
  const startInitial = useCallback(
    (readyHandle?: PlaybackHandle) => {
      const attempt = initialStartRef.current;
      if (
        !attempt.ready ||
        attempt.started ||
        attempt.pending ||
        logClosedRef.current
      )
        return;
      const target = readyHandle ?? ytHandle;
      const video = videoRef.current;
      if (
        youtubeVideoId ? !target || target !== liveYtHandleRef.current : !video
      )
        return;
      // Reserve synchronously: two presses before React renders still issue
      // only one request. Success consumes the source; rejection allows retry.
      attempt.attempted = true;
      attempt.pending = true;
      notifyInitialStart();
      if (youtubeVideoId) {
        // YouTube has no play promise: PLAYING and onAutoplayBlocked settle it.
        target!.play();
      } else {
        if (channelCheckRequestedRef.current) startCaptureRef.current(false);
        void audioCtxRef.current?.resume().catch(() => {});
        void video!
          .play()
          .then(() => {
            if (initialStartRef.current !== attempt || logClosedRef.current)
              return;
            markInitialStarted();
          })
          .catch(() => {
            if (
              initialStartRef.current !== attempt ||
              attempt.started ||
              logClosedRef.current
            )
              return;
            attempt.pending = false;
            notifyInitialStart();
          });
      }
    },
    [youtubeVideoId, ytHandle, notifyInitialStart, markInitialStarted],
  );

  useEffect(() => {
    const attempt = initialStartRef.current;
    if (effectiveAutoplay && attempt.ready && !attempt.attempted)
      startInitial();
  }, [effectiveAutoplay, initialStartVersion, startInitial, url]);

  // Track whether the video was playing when a scrub drag started, so we can
  // pause on grab and resume on release (records proper play/pause events for
  // watchedRanges without spamming the server during the drag).
  const scrubWasPlayingRef = useRef(false);
  // Set when a scrub pauses playback. The scrub logs that pause itself, at
  // the grab position; the pause report that follows can read the time from
  // before or after the scrub's seek, so it is swallowed (#682). Consumed by
  // the next pause report.
  const scrubPauseRef = useRef(false);

  // HTML5 latches completion until the next play. YouTube consumes the
  // flag in its pause callback, which records the completion itself.
  const stopAtReachedRef = useRef(false);

  // ── Waveform capture (lazy — only activated when a Timeline requests it) ──
  const BUCKETS_PER_SECOND = 10;
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const analysersRef = useRef<AnalyserNode[]>([]);
  // The lib.d.ts signature for getByteTimeDomainData expects the strict
  // Uint8Array<ArrayBuffer> variant, not Uint8Array<ArrayBufferLike>.
  // Type the array element explicitly so TS doesn't widen it.
  const analyserBuffersRef = useRef<Uint8Array<ArrayBuffer>[]>([]);
  // Per-channel GainNodes (see buildPlaybackGraph). Settings remain local;
  // observations are logged but restoring a record never restores the mutes.
  const gainNodesRef = useRef<GainNode[]>([]);
  const mutedStateRef = useRef<boolean[]>([]);
  readAudioRef.current = () => {
    if (youtubeVideoId) {
      return (
        liveYtHandleRef.current?.getAudioState?.() ?? {
          muted: null,
          volume: null,
        }
      );
    }
    const video = videoRef.current ?? lastVideoElRef.current;
    return {
      muted: video?.muted ?? null,
      volume: video?.volume ?? null,
      ...(mutedStateRef.current.length > 0
        ? { channelMuted: [...mutedStateRef.current] }
        : {}),
    };
  };
  useLayoutEffect(() => {
    mediaStateRef.current.seedAudio(readAudioRef.current());
  }, [url, name, sourceId, youtubeVideoId]);
  const peaksRef = useRef<Float32Array[]>([]);
  // Render token: bumps every time peaks are mutated, so consumers can
  // re-run effects despite the array reference being stable.
  const peaksVersionRef = useRef(0);
  const durationVersionRef = useRef(0);
  const [channelCount, setChannelCount] = useState(groupTracks?.length ?? 0);
  const captureErrorRef = useRef(onCaptureError);
  captureErrorRef.current = onCaptureError;
  const monitorCleanupRef = useRef<(() => void) | undefined>(undefined);
  const monitorAbortRef = useRef<AbortController | undefined>(undefined);
  const captureFailedRef = useRef(false);
  const captureLifecycleRef = useRef<object | null>(null);
  const failCapture = useCallback((error: ChannelLayoutError) => {
    captureFailedRef.current = true;
    videoRef.current?.pause();
    captureErrorRef.current(error);
  }, []);
  const waveformRafRef = useRef<number>(0);
  // Promote waveformActive to state so React effects (e.g., the RAF loop)
  // re-evaluate when capture is requested mid-playback.
  const [waveformActive, setWaveformActive] = useState(false);

  const startWaveformCapture = useCallback(
    (capturePeaks = true) => {
      if (audioCtxRef.current && (!capturePeaks || analysersRef.current.length))
        return;
      const v = videoRef.current;
      if (!v) return;

      try {
        const isNew = audioCtxRef.current === null;
        const ctx = audioCtxRef.current ?? new AudioContext();
        audioCtxRef.current = ctx;
        const source =
          audioSourceRef.current ?? ctx.createMediaElementSource(v);
        audioSourceRef.current = source;
        // Ordinary mono/stereo retains the existing two-row presentation.
        // A separate raw-source tap below catches unlabelled multichannel audio.
        const numChannels = groupTracks?.length ?? 2;
        if (capturePeaks) {
          // A hidden-waveform Timeline may have started only the count tap.
          // Replace that direct path once, without binding a second source.
          if (!isNew) source.disconnect(ctx.destination);
          const { analysers, gains } = buildPlaybackGraph(
            ctx,
            source,
            numChannels,
          );
          const orderedAnalysers = groupTracks
            ? groupTracks.map((t) => analysers[t.decodedChannel])
            : analysers;
          const orderedGains = groupTracks
            ? groupTracks.map((t) => gains[t.decodedChannel])
            : gains;
          const buffers = orderedAnalysers.map(
            (analyser) => new Uint8Array(analyser.frequencyBinCount),
          );

          analysersRef.current = orderedAnalysers;
          analyserBuffersRef.current = buffers;
          gainNodesRef.current = orderedGains;
          mutedStateRef.current = new Array<boolean>(numChannels).fill(false);
          observeAudio();
          setChannelCount(numChannels);
          setWaveformActive(true);
        } else if (isNew) {
          // Checking width must not change ordinary stereo/mono playback.
          source.connect(ctx.destination);
        }
        if (!isNew) return;
        const abort = new AbortController();
        monitorAbortRef.current = abort;
        void monitorChannelCount(
          ctx,
          source,
          (count) => {
            if (audioCtxRef.current !== ctx) return;
            if (groupTracks ? count !== numChannels : count > 2) {
              failCapture(
                new ChannelLayoutError([
                  {
                    code: "count",
                    message: groupTracks
                      ? "Decoded channel count does not match this recording's mapping."
                      : "Audio with more than two channels requires a participant channel mapping.",
                  },
                ]),
              );
            }
          },
          abort.signal,
          channelCountWorkletUrl,
        )
          .then((cleanup) => {
            if (audioCtxRef.current !== ctx) cleanup();
            else monitorCleanupRef.current = cleanup;
          })
          .catch((err: unknown) => {
            if (audioCtxRef.current !== ctx) return;
            failCapture(
              new ChannelLayoutError([
                {
                  code: "capture",
                  message: `Unable to verify decoded audio channels: the channel-count AudioWorklet module did not load (${describeError(err)}). ${workletLoadHint(
                    "stagebook/worklets/channel-count.js",
                    "channelCountWorkletUrl in the StagebookContext",
                    channelCountWorkletUrl,
                  )}`,
                },
              ]),
            );
          });
      } catch (err) {
        console.warn("[MediaPlayer] Waveform capture unavailable:", err);
        failCapture(
          new ChannelLayoutError([
            {
              code: "capture",
              message: "Unable to initialize the recording's audio channels.",
            },
          ]),
        );
      }
    },
    [groupTracks, failCapture, channelCountWorkletUrl],
  );
  startCaptureRef.current = startWaveformCapture;

  // Group playback always uses the discrete mono mix, even without Timeline.
  useEffect(() => {
    if (groupTracks) startWaveformCapture();
  }, [groupTracks, startWaveformCapture]);

  // Close the AudioContext on unmount. Chrome enforces a hard limit of ~6
  // simultaneous AudioContexts per tab; without this, an experiment that
  // navigates through several stages each with a Timeline+MediaPlayer would
  // exhaust the limit and silently fail.
  useEffect(() => {
    const lifetime = {};
    captureLifecycleRef.current = lifetime;
    return () => {
      // StrictMode replays effects on the same media node. Defer disposal
      // one microtask so that replay keeps its single permitted source node.
      queueMicrotask(() => {
        if (captureLifecycleRef.current !== lifetime) return;
        const ctx = audioCtxRef.current;
        audioCtxRef.current = null;
        audioSourceRef.current = null;
        monitorAbortRef.current?.abort();
        monitorCleanupRef.current?.();
        monitorCleanupRef.current = undefined;
        if (ctx && ctx.state !== "closed") {
          void ctx.close().catch(() => {
            // Best-effort cleanup; ignore errors during teardown.
          });
        }
        analysersRef.current = [];
        analyserBuffersRef.current = [];
        gainNodesRef.current = [];
        mutedStateRef.current = [];
      });
    };
  }, []);

  // Initialize peaks array when duration or channelCount becomes known
  useEffect(() => {
    if (channelCount === 0 || !Number.isFinite(duration) || duration <= 0)
      return;
    const buckets = computeBucketCount(duration, BUCKETS_PER_SECOND);
    if (buckets === 0) return;
    // Only allocate if not already the right size
    if (
      peaksRef.current.length === channelCount &&
      peaksRef.current[0]?.length === buckets * 2
    )
      return;
    peaksRef.current = createPeaksArrays(channelCount, buckets);
  }, [channelCount, duration]);

  // Silent-tainting detector. CORS-tainted media plays normally but the
  // AnalyserNode receives all-zero (centered at 128) samples — the waveform
  // appears as a flat line forever. We watch for the "still no signal after
  // several seconds of playback" pattern and log a clear warning so
  // researchers debugging a flat waveform know exactly where to look.
  const TAINTING_DETECTION_THRESHOLD_SEC = 5;
  const taintWarnedRef = useRef(false);
  const captureStartTimeRef = useRef<number | null>(null);

  // RAF loop: accumulate peaks while playing. Reads from refs each frame so
  // it picks up newly-allocated peak arrays after duration changes; depends
  // on waveformActive (state) so it re-runs when capture begins mid-playback.
  useEffect(() => {
    if (!waveformActive || isPaused) return;

    function tick() {
      const v = videoRef.current;
      if (!v || v.paused) return;
      const analysers = analysersRef.current;
      const buffers = analyserBuffersRef.current;
      const peaks = peaksRef.current;

      if (analysers.length === 0 || peaks.length === 0) {
        // Capture not yet wired up — skip and try again next frame.
        waveformRafRef.current = requestAnimationFrame(tick);
        return;
      }

      // Initialize capture start time on first tick
      if (captureStartTimeRef.current === null) {
        captureStartTimeRef.current = v.currentTime;
      }

      for (let i = 0; i < analysers.length; i++) {
        analysers[i].getByteTimeDomainData(buffers[i]);
      }

      accumulatePeaks(peaks, buffers, v.currentTime, BUCKETS_PER_SECOND);
      // Bump the render token so consumers (Timeline → WaveformRenderer)
      // know the in-place mutation needs a redraw.
      peaksVersionRef.current += 1;

      // Check for silent tainting: have we played enough but still see zero
      // signal? Almost certainly a CORS issue.
      if (
        !taintWarnedRef.current &&
        v.currentTime - (captureStartTimeRef.current ?? 0) >
          TAINTING_DETECTION_THRESHOLD_SEC &&
        allBuffersSilent(buffers)
      ) {
        taintWarnedRef.current = true;
        console.warn(
          "[MediaPlayer] Waveform capture is producing all-zero data after " +
            `${String(TAINTING_DETECTION_THRESHOLD_SEC)}s of playback. This ` +
            "usually means the media is hosted cross-origin without proper " +
            "CORS headers (Access-Control-Allow-Origin), so the AnalyserNode " +
            "is silently tainted. Configure the media server to allow CORS, " +
            "or host the media same-origin.",
        );
      }

      waveformRafRef.current = requestAnimationFrame(tick);
    }

    waveformRafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(waveformRafRef.current);
  }, [isPaused, waveformActive]);

  // Reset the tainting detector state when capture ends or media changes,
  // so we re-arm for the next capture attempt.
  useEffect(() => {
    if (!waveformActive) {
      taintWarnedRef.current = false;
      captureStartTimeRef.current = null;
    }
  }, [waveformActive, url]);

  // Poll YouTube ~4×/sec (the IFrame API has no timeupdate event). Keep
  // polling while paused so seeks from the controls or a sibling Timeline
  // reach the scrub bar and the Play/Replay button, and so a duration that
  // was 0 at ready fills in. Only playback reaches stopAt (#679).
  useEffect(() => {
    if (!ytHandle) return;
    const id = setInterval(() => {
      if (liveYtHandleRef.current !== ytHandle) return;
      const t = ytHandle.getCurrentTime();
      observeAudio();
      setCurrentTime(t);
      const mediaDuration = ytHandle.getDuration();
      if (mediaDuration > 0) measuredDurationRef.current = mediaDuration;
      setDuration(mediaDuration);
      if (!isPaused && stopAt !== undefined && t >= stopAt) {
        // Signal that the upcoming onPause is from stopAt, not a user action.
        stopAtReachedRef.current = true;
        requestYtPause(ytHandle);
      }
    }, 250);
    return () => clearInterval(id);
  }, [ytHandle, isPaused, stopAt, observeAudio, requestYtPause]);

  // A pause (including a browser power-saving pause), seek or new load can
  // reject an outstanding play request. Observe it without undoing the pause
  // or changing the event log: native media events remain authoritative.
  const playRequestRef = useRef(0);
  // `onRejected` takes over a rejection of this request that no later request
  // or pause has superseded (#844); without it, failures are only reported.
  const playHTML5 = useCallback(
    (onRejected?: (error: unknown) => void) => {
      const video = videoRef.current;
      if (!video || logClosedRef.current) return;
      const source = initialStartRef.current;
      const request = ++playRequestRef.current;
      if (channelCheckRequestedRef.current) startWaveformCapture(false);
      void audioCtxRef.current?.resume().catch(() => {});
      void video.play().catch((error: unknown) => {
        if (
          logClosedRef.current ||
          videoRef.current !== video ||
          initialStartRef.current !== source ||
          playRequestRef.current !== request
        )
          return;
        setIsPaused(video.paused);
        if (onRejected) {
          onRejected(error);
          return;
        }
        if (isAbortError(error)) return;
        // Keep genuine failures diagnosable and leave transport available for
        // a user retry. Native media errors still use the load-error overlay.
        console.error("[MediaPlayer] Unable to start playback:", error);
      });
    },
    [startWaveformCapture],
  );

  // HTML5 PlaybackHandle — exposes this player to sibling components via PlaybackProvider
  const handle = useMemo<PlaybackHandle>(
    () => ({
      play: () => playHTML5(),
      pause: () => videoRef.current?.pause(),
      seekTo: (s: number) => {
        if (videoRef.current) videoRef.current.currentTime = s;
      },
      getCurrentTime: () => videoRef.current?.currentTime ?? 0,
      getDuration: () => videoRef.current?.duration ?? 0,
      isPaused: () => videoRef.current?.paused ?? true,
      isYouTube: false,
      getAudioState: () => readAudioRef.current(),
      participantTracks: groupTracks,
      get annotationError() {
        return captureFailedRef.current;
      },
      requestChannelCheck: () => {
        channelCheckRequestedRef.current = true;
        // Hidden waveforms need only a playback-time count check; leave
        // paused ordinary video on its native path until then. Visible
        // waveforms and group audio initialize separately.
        if (videoRef.current && !videoRef.current.paused)
          startWaveformCapture(false);
      },
      get channelCount() {
        return channelCount;
      },
      get peaks() {
        return peaksRef.current;
      },
      get peaksVersion() {
        return peaksVersionRef.current;
      },
      get durationVersion() {
        return durationVersionRef.current;
      },
      requestWaveformCapture: startWaveformCapture,
      setChannelMuted: (channel: number, muted: boolean) => {
        setChannelGain(gainNodesRef.current, channel, muted);
        if (channel >= 0 && channel < mutedStateRef.current.length) {
          mutedStateRef.current[channel] = muted;
          observeAudio();
        }
      },
      isChannelMuted: (channel: number) =>
        mutedStateRef.current[channel] ?? false,
    }),
    [channelCount, startWaveformCapture, playHTML5, groupTracks, observeAudio], // re-create when channelCount changes so consumers see the update
  );
  // Use the YouTube handle when available, fall back to the HTML5 handle.
  // Register nothing while the URL is unsafe: no <video> is mounted, so the
  // handle would be inert (null videoRef), and registering it would let a
  // sibling Timeline latch onto a dead handle whose identity never changes —
  // so it would never retry waveform capture once the URL recovers (#487).
  // A sibling's pause of YouTube (a Timeline's Space) is marked like the
  // player's own controls'; every other member comes from the real handle.
  const ytSourceHandle = useMemo(
    () =>
      ytHandle &&
      Object.assign(Object.create(ytHandle) as PlaybackHandle, {
        pause: () => requestYtPause(ytHandle),
      }),
    [ytHandle, requestYtPause],
  );
  const sourceHandle = urlIsUnsafe ? null : (ytSourceHandle ?? handle);
  // Siblings seek through a wrapper that keeps them inside this player's
  // window (#675). The window is read through a ref so a changed startAt /
  // stopAt applies without re-registering the handle.
  const seekBoundsRef = useRef({ startAt, stopAt, allowScrubOutsideBounds });
  seekBoundsRef.current = { startAt, stopAt, allowScrubOutsideBounds };
  // Siblings start playback through playRef too, so a Timeline's Space
  // replays the clip at its end just as the play button does (#684).
  const playRef = useRef<() => void>(() => {});
  const participantPlayRef = useRef<() => void>(() => {});
  participantPlayRef.current = () => {
    if (effectivePlaybackRef.current === "once") startInitial();
    else playRef.current();
  };
  // Their seeks are logged here: a Timeline's ruler, playhead drag, arrow
  // keys and mark edits all move the player without its own controls
  // (#682).
  const registeredHandle = useMemo(
    () =>
      sourceHandle &&
      withSeekWindow(
        sourceHandle,
        () => seekWindow(seekBoundsRef.current, sourceHandle.getDuration()),
        () => participantPlayRef.current(),
        (seconds) => {
          const fromTime = sourceHandle.getCurrentTime();
          sourceHandle.seekTo(seconds);
          recordSeek(fromTime, seconds);
        },
        () => {
          const manual = effectivePlaybackRef.current === "manual";
          const attempt = initialStartRef.current;
          return {
            play:
              manual ||
              (!effectiveAutoplayRef.current &&
                attempt.ready &&
                !attempt.started &&
                !attempt.pending &&
                !logClosedRef.current),
            pause: manual,
            seek: manual,
          };
        },
      ),
    [
      sourceHandle,
      recordSeek,
      effectivePlayback,
      effectiveAutoplay,
      initialStartVersion,
      url,
    ],
  );
  useRegisterPlayback(name, registeredHandle);

  // Hold-to-scrub state
  const arrowRepeatCountRef = useRef(0);
  const holdTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Fetch and parse captions when captionsURL changes
  useEffect(() => {
    if (!captionsURL) {
      // Captions were dropped (e.g. a resolvable track edited to an
      // unresolved `asset://` one). The viewer keeps the same Stage across
      // content refreshes, so clear any previously-loaded cues — otherwise
      // stale captions keep showing over the video (#191 review).
      setCues([]);
      setCaptionText(null);
      return;
    }
    // Don't fetch captions for media we're rejecting — the component only
    // renders the invalid-URL alert. Re-runs when urlIsUnsafe flips false so
    // captions still load once the media URL recovers (#487).
    if (urlIsUnsafe) return;
    if (!isSafeURL(captionsURL)) {
      console.warn(
        `[MediaPlayer] Rejected unsafe captions URL: ${captionsURL}`,
      );
      return;
    }
    let cancelled = false;
    fetch(captionsURL)
      .then((r) => r.text())
      .then((text) => {
        if (!cancelled) setCues(parseVTT(text));
      })
      .catch((err: unknown) => {
        console.warn(`[MediaPlayer] Failed to load captions:`, err);
      });
    return () => {
      cancelled = true;
    };
  }, [captionsURL, urlIsUnsafe]);

  // Seek to startAt on mount (or to elapsedTime+startAt when syncToStageTime).
  // Re-runs when urlIsUnsafe flips false so the offset is (re)applied to the
  // <video> that first mounts on an invalid→valid recovery — on the initial
  // unsafe render videoRef is null, the effect no-ops, and without this dep it
  // would never run again, leaving the recovered clip at time 0 (#487).
  useEffect(() => {
    if (!videoRef.current) return;
    if (syncToStageTime) {
      videoRef.current.currentTime =
        getElapsedTimeRef.current() + (startAt ?? 0);
    } else if (startAt !== undefined) {
      videoRef.current.currentTime = startAt;
    }
    // reads current startAt/getElapsedTime when it (re)runs; deliberately not
    // re-applied on every startAt change — only on first mount and recovery.
  }, [urlIsUnsafe, url]);

  // `preceding` events join this save, ahead of `event`: a rewind on return
  // rides on the resume's play (#844).
  const appendEvent = useCallback(
    (event: VideoEvent, preceding: readonly VideoEvent[] = []) => {
      if (logClosedRef.current) return;
      mediaStateRef.current.observeAudio(
        event.type === "removed" && finalAudioRef.current
          ? finalAudioRef.current
          : readAudioRef.current(),
        // Immediate saves observe audio at the transport boundary, keeping
        // removed last even if the clock ticks while sampling. A coalesced
        // seek can be older; newly sampled audio must keep its actual timing.
        () =>
          event.type === "seek"
            ? {
                videoTime: positionRef.current(),
                stageTimeElapsed: getElapsedTimeRef.current(),
              }
            : {
                videoTime: event.videoTime,
                stageTimeElapsed: event.stageTimeElapsed,
              },
      );
      const observed = mediaStateRef.current.drain();
      // A settled seek can predate queued state observations. Preserve its
      // observation time without reordering any previously saved history.
      const batch = [...observed, ...preceding, event].sort(
        (a, b) => a.stageTimeElapsed - b.stageTimeElapsed,
      );
      appendToLog(batch);
      let observedDuration: number | undefined;
      try {
        observedDuration =
          liveYtHandleRef.current?.getDuration() ??
          lastVideoElRef.current?.duration;
      } catch {
        // A destroyed YouTube iframe can no longer answer metadata queries.
      }
      // Metadata may not have arrived on this mount yet. Keep the last known
      // duration in that case; an explicitly infinite stream has no fraction.
      const measuredDuration =
        observedDuration === undefined ||
        Number.isNaN(observedDuration) ||
        observedDuration === 0
          ? measuredDurationRef.current
          : observedDuration;
      measuredDurationRef.current = measuredDuration;
      const knownDuration =
        measuredDuration !== undefined &&
        Number.isFinite(measuredDuration) &&
        measuredDuration > 0
          ? measuredDuration
          : undefined;
      const watchedRanges = computeWatchedRanges(eventsRef.current);
      const record: VideoPlaybackRecord = {
        name,
        url,
        ...(sourceId !== undefined && { sourceId }),
        ...(startAt !== undefined && { startAt }),
        ...(stopAt !== undefined && { stopAt }),
        ...(knownDuration !== undefined && { duration: knownDuration }),
        events: eventsRef.current,
        lastVideoTime: event.videoTime,
        watchedRanges,
        ...computeWatchedCoverage(watchedRanges, {
          startAt,
          stopAt,
          duration: knownDuration,
        }),
        ...playbackMilestones(eventsRef.current),
        ...visibilityRef.current.snapshot(),
        ...(awayEnabledRef.current && awayRef.current.snapshot()),
        mediaStateEventsDropped: mediaStateRef.current.droppedCounts(),
      };
      saveRef.current(saveKey, record);
    },
    [name, url, sourceId, startAt, stopAt, saveKey, appendToLog],
  );
  appendEventRef.current = appendEvent;

  const recordEvent = useCallback(
    (event: VideoEventDetails, preceding?: readonly VideoEvent[]) => {
      logPendingAwayRef.current();
      // A pending seek came first; log it first.
      seekLog.flush();
      appendEvent(
        {
          ...event,
          ...(event.type === "play" ? readAudioRef.current() : {}),
          stageTimeElapsed: getElapsedTimeRef.current(),
        },
        preceding,
      );
      if (event.type === "play")
        mediaStateRef.current.seedAudio(readAudioRef.current());
    },
    [appendEvent, seekLog],
  );

  // The stage can end mid-playback: a submit, or the stage's timer. The
  // stage's elements unmount then (as they do when hideTime or a condition
  // hides the player), with no pause to close the open range, so close it
  // here at the current position; lastVideoTime follows (#677). A pending
  // seek is logged first. The host gets this save after submit() — unlike a
  // response, this records what already happened.
  positionRef.current = () => {
    try {
      const t = ytHandle
        ? ytHandle.getCurrentTime()
        : lastVideoElRef.current?.currentTime;
      if (t !== undefined && Number.isFinite(t)) return t;
    } catch {
      // A YouTube player already torn down; use the last polled time.
    }
    return currentTime;
  };

  // ── Pausing while away (#844) ──
  // The player drives its backend directly, as autoplay and clip-boundary
  // enforcement do: participant transport capabilities (none under playback
  // "once") don't govern its own pause, rewind and resume. Every play from
  // any control ends the absence, so a pause the participant chose is never
  // resumed: nothing is open to resume once they have played and paused.
  // `lasting`: a pause the player will not resume itself, logged even past
  // the cap (see claimLog).
  const logAwayPause = useCallback(
    (lasting = false) => {
      clearAwayTimer();
      const away = awayRef.current;
      const episode = away.episode();
      if (!episode || !away.claimLog(lasting)) return;
      seekLog.flush();
      appendEventRef.current({
        type: "pause",
        videoTime: episode.videoTime,
        // When the participant left, not when the pause was written.
        stageTimeElapsed: episode.stageTimeElapsed,
        reason: episode.reason,
      });
    },
    [clearAwayTimer, seekLog],
  );
  // The participant moved the player during an absence (in practice, the
  // wait to resume): the pause lasted, so it is logged however short. The
  // player's own events never reach this with a pending pause: its resume
  // settles the pause first, and its rewind is appended directly.
  logPendingAwayRef.current = () => {
    if (awayRef.current.episode()?.log === "pending") logAwayPause(true);
  };
  const endAway = useCallback(() => {
    clearAwayTimer();
    clearReturnTimers();
    // A pause requested as the player's own may never report (YouTube can
    // end first); it must not claim the participant's next pause.
    autoPauseRef.current = false;
    awayRef.current.end();
    setAwayNotice(false);
  }, [clearAwayTimer, clearReturnTimers, setAwayNotice]);
  // Playback started while an absence is open: by the player's resume
  // (`resume` set) or by the participant. Returns whether the play belongs
  // in the log. An unlogged pause logs no resume: the log then shows
  // playback that never stopped. A participant's play ends a pause that
  // lasted, so that pause is logged first.
  const endAwayOnPlay = useCallback(
    (resume: { long: boolean } | null): boolean => {
      const away = awayRef.current;
      if (!away.episode()) return true;
      if (resume) away.settleUnlogged(resume.long);
      else logAwayPause(true);
      const logged = away.episode()?.log === "logged";
      endAway();
      return logged;
    },
    [logAwayPause, endAway],
  );
  // A refused resume from YouTube arrives as onAutoplayBlocked.
  const ytResumeBlockedRef = useRef<(() => void) | null>(null);
  // Rebuilt each render, so page events and timers act on the current
  // backend and settings.
  const resumeAfterReturnRef = useRef<(awayMs: number) => void>(() => {});
  resumeAfterReturnRef.current = (awayMs) => {
    const away = awayRef.current;
    if (
      logClosedRef.current ||
      !away.episode() ||
      awayNoticeRef.current ||
      autoResumeRef.current
    )
      return;
    // The live handle: a first play can follow readiness before a re-render.
    const yt = youtubeVideoId ? liveYtHandleRef.current : null;
    const long = awayMs >= AWAY_LOG_THRESHOLD_MS;
    if (long) logAwayPause(!resumeOnReturn);
    else if (!resumeOnReturn) logAwayPause(true);
    // Rewind only after a logged absence: a sub-second one loses nothing,
    // and an unlogged seek would misstate coverage.
    let seek: VideoEvent | undefined;
    const from = positionRef.current();
    const to = Math.max(startAt ?? 0, from - rewindOnResume);
    if (long && away.episode()?.log === "logged" && to < from) {
      if (yt) yt.seekTo(to);
      else if (videoRef.current) videoRef.current.currentTime = to;
      setCurrentTime(to);
      seek = {
        type: "seek",
        videoTime: to,
        fromTime: from,
        stageTimeElapsed: getElapsedTimeRef.current(),
        reason: "return",
      };
    }
    if (!resumeOnReturn) {
      if (seek) {
        seekLog.flush();
        appendEventRef.current(seek);
      }
      setAwayNotice(true);
      return;
    }
    const marker = { long, ...(seek && { seek }) };
    autoResumeRef.current = marker;
    // The resume did not start: refused, or never reported. The pause now
    // lasts until the participant resumes it from the control.
    const failed = (error: unknown, refusal = true) => {
      if (autoResumeRef.current !== marker) return;
      autoResumeRef.current = null;
      ytResumeBlockedRef.current = null;
      clearReturnTimers();
      // An abort is a pause or reload interrupting it, not a refusal.
      if (refusal && !isAbortError(error)) awayRef.current.blocked();
      logAwayPause(true);
      if (marker.seek) {
        seekLog.flush();
        appendEventRef.current(marker.seek);
      }
      setAwayNotice(true);
    };
    awayWatchdogRef.current = setTimeout(() => {
      awayWatchdogRef.current = null;
      failed(undefined);
    }, AWAY_RESUME_WATCHDOG_MS);
    if (yt) {
      ytResumeBlockedRef.current = () => failed(undefined);
      yt.play();
    } else if (videoRef.current) playHTML5(failed);
    else failed(undefined, false);
  };
  const checkAwayRef = useRef<(event?: Event) => void>(() => {});
  checkAwayRef.current = (event) => {
    const doc = containerRef.current?.ownerDocument;
    if (!awayEnabled || !pauseWhen || !doc || logClosedRef.current) return;
    const away = awayRef.current;
    const yt = youtubeVideoId ? liveYtHandleRef.current : null;
    const reason = awayReason(readPageState(doc), pauseWhen);
    if (reason) {
      if (away.episode()) {
        away.noteReason(reason);
        // Left again during the wait to resume: not back after all.
        if (awayReturnTimerRef.current !== null) {
          clearReturnTimers();
          if (
            away.episode()?.log === "pending" &&
            awayTimerRef.current === null
          )
            awayTimerRef.current = setTimeout(
              () => {
                awayTimerRef.current = null;
                logAwayPause();
              },
              Math.max(0, AWAY_LOG_THRESHOLD_MS - away.awayMs()),
            );
        }
        return;
      }
      const paused = yt
        ? yt.isPaused() || ytPauseRequestedRef.current
        : (videoRef.current?.paused ?? true);
      if (paused) return;
      away.begin(reason, positionRef.current(), getElapsedTimeRef.current());
      autoPauseRef.current = true;
      clearAwayTimer();
      awayTimerRef.current = setTimeout(() => {
        awayTimerRef.current = null;
        logAwayPause();
      }, AWAY_LOG_THRESHOLD_MS);
      if (yt) yt.pause();
      else videoRef.current?.pause();
      return;
    }
    // Nothing to resume, or this return is already being handled.
    if (
      !away.episode() ||
      awayNoticeRef.current ||
      autoResumeRef.current ||
      awayReturnTimerRef.current !== null
    )
      return;
    clearAwayTimer();
    // Measured now, at the return, not after the wait below.
    const awayMs = away.awayMs();
    if (event?.type === "focus") {
      awayReturnTimerRef.current = setTimeout(() => {
        awayReturnTimerRef.current = null;
        resumeAfterReturnRef.current(awayMs);
      }, AWAY_RETURN_GRACE_MS);
      return;
    }
    resumeAfterReturnRef.current(awayMs);
  };
  // The resume control: the participant's own play, allowed in every mode.
  // If it is refused, or has not started by the watchdog, the control comes
  // back: under "once" it is the only way to continue. Playback starting
  // ends the absence, which clears the watchdog.
  const resumeFromNotice = () => {
    setAwayNotice(false);
    const reshow = () => {
      ytResumeBlockedRef.current = null;
      clearReturnTimers();
      if (awayRef.current.episode()) setAwayNotice(true);
    };
    clearReturnTimers();
    awayWatchdogRef.current = setTimeout(() => {
      awayWatchdogRef.current = null;
      reshow();
    }, AWAY_RESUME_WATCHDOG_MS);
    const yt = youtubeVideoId ? liveYtHandleRef.current : null;
    if (yt) {
      ytResumeBlockedRef.current = reshow;
      yt.play();
    } else if (videoRef.current) playHTML5(reshow);
    else reshow();
  };
  const pauseWhenKey = awayEnabled ? (pauseWhen?.join() ?? "") : "";
  useEffect(() => {
    const container = containerRef.current;
    if (!pauseWhenKey || !container) return;
    // checkAway reads the page state itself: it is also called on play.
    return watchPageState(container.ownerDocument, (_page, event) =>
      checkAwayRef.current(event),
    );
  }, [pauseWhenKey, url, youtubeVideoId, urlIsUnsafe, playVideo]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const doc = container.ownerDocument;
    const win = doc.defaultView;
    const video = videoRef.current;
    const visibility = () => {
      visibilityRef.current.setVisibility(doc.visibilityState === "hidden");
      visibilityRef.current.setFocused(doc.hasFocus());
    };
    const focus = () => visibilityRef.current.setFocused(doc.hasFocus());
    const queue = (
      event:
        | { type: "fullscreenchange"; fullscreen: boolean }
        | { type: "enterpictureinpicture" | "leavepictureinpicture" },
    ) => {
      if (logClosedRef.current) return;
      mediaStateRef.current.queue({
        ...event,
        videoTime: positionRef.current(),
        stageTimeElapsed: getElapsedTimeRef.current(),
      });
    };
    let fullscreen = container.contains(doc.fullscreenElement);
    const fullscreenChange = () => {
      const next = container.contains(doc.fullscreenElement);
      if (next === fullscreen) return;
      fullscreen = next;
      queue({ type: "fullscreenchange", fullscreen });
    };
    let pictureInPicture =
      video !== null && doc.pictureInPictureElement === video;
    const enterPictureInPicture = () => {
      if (pictureInPicture) return;
      pictureInPicture = true;
      queue({ type: "enterpictureinpicture" });
    };
    const leavePictureInPicture = () => {
      if (!pictureInPicture) return;
      pictureInPicture = false;
      queue({ type: "leavepictureinpicture" });
    };
    visibility();
    doc.addEventListener("visibilitychange", visibility);
    doc.addEventListener("fullscreenchange", fullscreenChange);
    win?.addEventListener("blur", focus);
    win?.addEventListener("focus", focus);
    video?.addEventListener("enterpictureinpicture", enterPictureInPicture);
    video?.addEventListener("leavepictureinpicture", leavePictureInPicture);
    return () => {
      stopObservedPlayback();
      doc.removeEventListener("visibilitychange", visibility);
      doc.removeEventListener("fullscreenchange", fullscreenChange);
      win?.removeEventListener("blur", focus);
      win?.removeEventListener("focus", focus);
      video?.removeEventListener(
        "enterpictureinpicture",
        enterPictureInPicture,
      );
      video?.removeEventListener(
        "leavepictureinpicture",
        leavePictureInPicture,
      );
    };
  }, [url, youtubeVideoId, urlIsUnsafe, playVideo, stopObservedPlayback]);
  useEffect(() => {
    // Reopened by StrictMode's simulated remount.
    logClosedRef.current = false;
    return () => {
      // An unlogged away pause stays open: `removed` closes its range.
      clearAwayTimer();
      clearReturnTimers();
      visibilityRef.current.setPlaying(false);
      seekLog.flush();
      if (!pendingRestoreRef.current && endsMidPlayback(eventsRef.current)) {
        appendEventRef.current({
          type: "removed",
          videoTime: positionRef.current(),
          stageTimeElapsed: getElapsedTimeRef.current(),
        });
      }
      logClosedRef.current = true;
      mediaStateRef.current.cancel();
    };
  }, [seekLog, clearAwayTimer, clearReturnTimers]);

  const handlePlaying = useCallback(() => {
    resumeAfterSeekRef.current = false;
    visibilityRef.current.setPlaying(true);
    markInitialStarted();
  }, [markInitialStarted]);

  const handlePlay = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      // `play` can precede buffering and a rejected play promise. Keep its
      // log semantics; only `playing`/promise success consumes the start.
      setIsPaused(false);
      if (channelCheckRequestedRef.current) startWaveformCapture(false);
      void audioCtxRef.current?.resume().catch(() => {});
      // A stopAt or scrub pause that never produced its "pause" event must
      // not misclassify a later, real one.
      stopAtReachedRef.current = false;
      scrubPauseRef.current = false;
      const resume = autoResumeRef.current;
      autoResumeRef.current = null;
      if (endAwayOnPlay(resume))
        recordEvent(
          {
            type: "play",
            videoTime: e.currentTarget.currentTime,
            ...(resume && { reason: "return" as const }),
          },
          resume?.seek && [resume.seek],
        );
      // Playback that starts while away, e.g. autoplay in a background tab.
      checkAwayRef.current();
    },
    [recordEvent, startWaveformCapture, endAwayOnPlay],
  );

  // One completion per HTML5 play, including a participant pause that
  // beats the next animation frame. Set the latch before pause() because
  // it can deliver another timeupdate, pause, and (at file end) ended.
  const finishAtStopAt = useCallback(
    (video: HTMLVideoElement, presentedFrameTime?: number) => {
      if (stopAt === undefined || stopAtReachedRef.current) return;
      stopAtReachedRef.current = true;
      visibilityRef.current.setPlaying(false);
      resumeAfterSeekRef.current = false;
      if (!video.paused) video.pause();
      // Sample after pause and before correcting the display. An overrun
      // belongs in the log even though it earns no extra clip coverage.
      const observedStop = video.currentTime;
      if (observedStop !== stopAt) video.currentTime = stopAt;
      setCurrentTime(stopAt);
      recordEvent({
        type: "stopAt",
        videoTime: observedStop,
        ...(presentedFrameTime !== undefined && { presentedFrameTime }),
      });
      if (submitOnComplete) onCompleteRef.current?.();
    },
    [stopAt, recordEvent, submitOnComplete],
  );

  // Check the media clock at display cadence (#760). Unlike a decoded
  // frame callback this also covers audio and gaps between video frames.
  // timeupdate remains a fallback when animation frames are suspended.
  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!video || isPaused || stopAt === undefined) return;
    let frame: number;
    let deadline: number | undefined;
    const tick = () => {
      if (video.paused || stopAtReachedRef.current) return;
      const remaining = stopAt - video.currentTime;
      if (remaining <= 0) {
        finishAtStopAt(video);
        return;
      }
      // At 2x an entire 30 fps frame can pass between display refreshes.
      // Wake near the boundary too, rechecking the clock after stalls,
      // rate changes or seeks instead of assuming playback advanced.
      const ms = (1000 * remaining) / video.playbackRate;
      if (ms <= 50 && deadline === undefined) {
        deadline = window.setTimeout(() => {
          deadline = undefined;
          if (!video.paused && video.currentTime >= stopAt)
            finishAtStopAt(video);
        }, Math.ceil(ms));
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    // At 2x the endpoint frame can arrive while currentTime still lags.
    // Bound that lead because Linux WebKit can also report unedited MP4
    // timestamps several frames ahead of the playback timeline.
    let videoFrame: number | undefined;
    if (playVideo && typeof video.requestVideoFrameCallback === "function") {
      const started = performance.now();
      const presented: VideoFrameRequestCallback = (_, metadata) => {
        if (video.paused || stopAtReachedRef.current) return;
        if (
          !video.seeking &&
          metadata.presentationTime >= started &&
          metadata.mediaTime >= stopAt &&
          video.currentTime >= stopAt - MAX_FRAME_LEAD_SECONDS
        ) {
          finishAtStopAt(video, metadata.mediaTime);
        } else {
          videoFrame = video.requestVideoFrameCallback(presented);
        }
      };
      videoFrame = video.requestVideoFrameCallback(presented);
    }
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(deadline);
      if (videoFrame !== undefined) video.cancelVideoFrameCallback(videoFrame);
    };
  }, [isPaused, stopAt, finishAtStopAt, url, playVideo]);

  const handlePause = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      visibilityRef.current.setPlaying(false);
      resumeAfterSeekRef.current = false;
      const fromScrub = scrubPauseRef.current;
      scrubPauseRef.current = false;
      const auto = autoPauseRef.current;
      autoPauseRef.current = false;
      // Suppress the phantom pause event triggered by our own stopAt enforcement.
      if (stopAtReachedRef.current) {
        if (auto) endAway();
        setIsPaused(true);
        return;
      }
      setIsPaused(true);
      if (fromScrub) return;
      const ct = e.currentTarget.currentTime;
      // Playback crossed stopAt between timeupdates and the participant
      // paused first. A "pause" event only follows playback, never a paused
      // seek, so this is the clip reaching stopAt (#679).
      if (stopAt !== undefined && ct >= stopAt) {
        // The clip is over; there is nothing to resume.
        if (auto) endAway();
        finishAtStopAt(e.currentTarget);
        return;
      }
      // The player's own pause: logged after a second away, or never.
      if (auto) return;
      recordEvent({ type: "pause", videoTime: ct });
    },
    [recordEvent, stopAt, finishAtStopAt, endAway],
  );

  const handleEnded = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      if (stopAtReachedRef.current) return;
      visibilityRef.current.setPlaying(false);
      resumeAfterSeekRef.current = false;
      if (awayRef.current.episode()) endAway();
      markInitialStarted();
      setIsPaused(true);
      setCurrentTime(e.currentTarget.currentTime);
      recordEvent({ type: "ended", videoTime: e.currentTarget.currentTime });
      if (submitOnComplete) {
        onCompleteRef.current?.();
      }
    },
    [recordEvent, submitOnComplete, markInitialStarted, endAway],
  );

  const handleLoadedMetadata = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      const v = e.currentTarget;
      initialStartRef.current.ready = true;
      notifyInitialStart();
      setDuration(v.duration);
      measuredDurationRef.current = v.duration;
      durationVersionRef.current += 1;

      // Detect likely server-side range-request misconfiguration for
      // finite-duration media. Skip the check entirely for live streams or
      // unknown durations, where seekable ranges legitimately don't cover
      // the full timeline. See issue #32.
      const hasFiniteDuration = Number.isFinite(v.duration) && v.duration > 0;
      if (!hasFiniteDuration) return;

      // Suppress this derived warning when the pre-flight HEAD check
      // already surfaced the same problem (#424) — the HEAD response
      // headers are the authoritative source; this seekable-based
      // signal is a fallback for cases where HEAD wasn't readable
      // (CORS, network failure, server doesn't support HEAD).
      if (acceptRangesWarnedRef.current) return;
      const seekable = v.seekable;
      const fullySeekable =
        seekable.length > 0 &&
        seekable.end(seekable.length - 1) >= v.duration - 0.5;
      if (!fullySeekable) {
        console.warn(
          `[MediaPlayer] Video at ${v.currentSrc} does not appear fully ` +
            `seekable. A server range-request configuration issue (for ` +
            `example, missing "Accept-Ranges: bytes") may prevent the ` +
            `browser from seeking correctly — seek/step controls may snap ` +
            `back toward the start. ` +
            `(seekable.length=${String(seekable.length)}, ` +
            `duration=${String(v.duration)})`,
        );
      }
    },
    [notifyInitialStart],
  );

  const handleError = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      visibilityRef.current.setPlaying(false);
      resumeAfterSeekRef.current = false;
      const err = e.currentTarget.error;
      const codeMessages: Record<number, string> = {
        1: messages.mediaErrorAborted,
        2: messages.mediaErrorNetwork,
        3: messages.mediaErrorDecode,
        4: messages.mediaErrorFormat,
      };
      const friendly = err
        ? (codeMessages[err.code] ?? messages.mediaErrorCode(err.code))
        : messages.mediaErrorUnknown;
      console.error(
        `[MediaPlayer] Video error (code ${err?.code}): ${err?.message ?? "unknown"}`,
      );
      setLoadError(friendly);
    },
    [messages],
  );

  const handleProgress = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      const v = e.currentTarget;
      if (
        v.buffered.length > 0 &&
        Number.isFinite(v.duration) &&
        v.duration > 0
      ) {
        setBufferedEnd(v.buffered.end(v.buffered.length - 1));
      }
    },
    [],
  );

  const handleTimeUpdate = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      const video = e.currentTarget;
      const { currentTime: ct } = video;
      // Linux WebKit can advance after seeked while remaining at
      // HAVE_CURRENT_DATA, without playing/canplay. Only actual advancement
      // beyond the completed seek position can resume that prior interval.
      if (
        resumeAfterSeekRef.current &&
        seekedPositionRef.current !== null &&
        ct > seekedPositionRef.current &&
        !video.paused &&
        !video.ended &&
        !video.seeking &&
        video.readyState >= 2
      ) {
        visibilityRef.current.setPlaying(true);
        resumeAfterSeekRef.current = false;
      }
      setCurrentTime(ct);

      // A paused seek to the boundary is not completion (#679).
      if (!video.paused && stopAt !== undefined && ct >= stopAt) {
        finishAtStopAt(video);
        return;
      }

      // Caption update
      if (cues.length > 0) {
        const active = cues.find((c) => ct >= c.startTime && ct <= c.endTime);
        setCaptionText(active?.text ?? null);
      }
    },
    [stopAt, cues, finishAtStopAt],
  );

  // Clamp seek target to allowed range — works for both HTML5 and YouTube.
  // A held key or seek button seeks in a stream, logged once it settles
  // (#698); a discrete seek is logged at once.
  const seek = useCallback(
    (delta: number, held = false) => {
      const bounds = { startAt, stopAt, allowScrubOutsideBounds };
      const log = (fromTime: number, videoTime: number) => {
        if (held) recordSeek(fromTime, videoTime);
        else recordEvent({ type: "seek", videoTime, fromTime });
      };
      if (ytHandle) {
        const cur = ytHandle.getCurrentTime();
        const { start: min, end: max } = seekWindow(
          bounds,
          ytHandle.getDuration(),
        );
        const newTime = Math.min(Math.max(cur + delta, min), max);
        ytHandle.seekTo(newTime);
        log(cur, newTime);
        return;
      }
      const v = videoRef.current;
      if (!v) return;
      const fromTime = v.currentTime;
      const { start: min, end: max } = seekWindow(bounds, v.duration);
      v.currentTime = Math.min(Math.max(v.currentTime + delta, min), max);
      log(fromTime, v.currentTime);
    },
    [
      allowScrubOutsideBounds,
      startAt,
      stopAt,
      ytHandle,
      recordEvent,
      recordSeek,
    ],
  );

  // Start playback. At the end of the clip — stopAt, or the end of the file —
  // replay it from the clip's start, logging the jump as a seek (#684).
  // Play-once and stage-synced players never replay. The play button,
  // Space/K and the registered handle all use this; playback started by the
  // browser or YouTube's own surface doesn't come through here.
  const replayable = effectivePlayback === "manual" && !syncToStageTime;
  playRef.current = () => {
    const h = ytHandle ?? handle;
    const t = h.getCurrentTime();
    const clip = clipWindow(startAt, stopAt, h.getDuration());
    if (replayable && atClipEnd(t, ytHandle !== null && ytEnded, clip)) {
      h.seekTo(clip.start);
      setCurrentTime(clip.start);
      recordEvent({ type: "seek", videoTime: clip.start, fromTime: t });
    }
    h.play();
  };

  // Every speed change — the button or the < / > keys — is logged the same
  // way (#676).
  const setSpeed = useCallback(
    (next: number) => {
      const v = videoRef.current;
      if (!v || next === playbackRate) return;
      v.playbackRate = next;
      setPlaybackRate(next);
      recordEvent({
        type: "speed",
        videoTime: v.currentTime,
        playbackRate: next,
      });
    },
    [playbackRate, recordEvent],
  );

  const cycleSpeed = useCallback(() => {
    const idx = SPEEDS.indexOf(playbackRate as (typeof SPEEDS)[number]);
    setSpeed(SPEEDS[(idx + 1) % SPEEDS.length]);
  }, [playbackRate, setSpeed]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // "once" mode: no keyboard controls
      if (effectivePlayback === "once") return;

      // Enter is reserved for Timeline annotation (#263). Preventing
      // default stops focused-button activation so player behavior doesn't
      // depend on which control last had focus.
      if (e.key === "Enter") {
        e.preventDefault();
        return;
      }

      // YouTube: only Space/K play-pause and J/L/Arrow seek work
      if (ytHandle) {
        switch (e.key) {
          case " ":
          case "k":
          case "K":
            e.preventDefault();
            if (ytHandle.isPaused()) playRef.current();
            else requestYtPause(ytHandle);
            break;
          case "j":
          case "J":
            e.preventDefault();
            seek(-10);
            break;
          case "l":
          case "L":
            e.preventDefault();
            seek(10);
            break;
          case "ArrowRight":
            e.preventDefault();
            seek(1, e.repeat);
            break;
          case "ArrowLeft":
            e.preventDefault();
            seek(-1, e.repeat);
            break;
          default:
            break;
        }
        return;
      }
      const v = videoRef.current;
      if (!v) return;
      switch (e.key) {
        case " ":
        case "k":
        case "K":
          e.preventDefault();
          if (v.paused) playRef.current();
          else v.pause();
          break;
        case "ArrowRight":
          e.preventDefault();
          if (e.repeat) {
            arrowRepeatCountRef.current++;
            if (arrowRepeatCountRef.current >= HOLD_REPEAT_THRESHOLD) {
              seek(0.5, true);
            }
          } else {
            arrowRepeatCountRef.current = 0;
            seek(1);
          }
          break;
        case "ArrowLeft":
          e.preventDefault();
          if (e.repeat) {
            arrowRepeatCountRef.current++;
            if (arrowRepeatCountRef.current >= HOLD_REPEAT_THRESHOLD) {
              seek(-0.5, true);
            }
          } else {
            arrowRepeatCountRef.current = 0;
            seek(-1);
          }
          break;
        case "l":
        case "L":
          e.preventDefault();
          seek(10);
          break;
        case "j":
        case "J":
          e.preventDefault();
          seek(-10);
          break;
        case ".":
          e.preventDefault();
          seek(stepDuration);
          break;
        case ",":
          e.preventDefault();
          seek(-stepDuration);
          break;
        // The speed keys follow the speed control: without it, a study's
        // playback speed stays fixed (#676).
        case ">":
          if (!controls?.speed) break;
          e.preventDefault();
          setSpeed(
            SPEEDS.find((s) => s > playbackRate) ?? SPEEDS[SPEEDS.length - 1],
          );
          break;
        case "<":
          if (!controls?.speed) break;
          e.preventDefault();
          setSpeed(
            [...SPEEDS].reverse().find((s) => s < playbackRate) ?? SPEEDS[0],
          );
          break;
        default:
          break;
      }
    },
    [
      effectivePlayback,
      seek,
      stepDuration,
      playbackRate,
      controls?.speed,
      setSpeed,
    ],
  );

  const handleKeyUp = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      arrowRepeatCountRef.current = 0;
    }
  }, []);

  // Button hold-to-scrub — rapid discrete seeks in both directions
  const startButtonHold = useCallback(
    (direction: 1 | -1) => {
      holdTimeoutRef.current = setTimeout(() => {
        holdIntervalRef.current = setInterval(() => {
          seek(direction * 0.5, true);
        }, 100);
      }, 500);
    },
    [seek],
  );

  const endButtonHold = useCallback(() => {
    if (holdTimeoutRef.current !== null) {
      clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = null;
    }
    if (holdIntervalRef.current !== null) {
      clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }
  }, []);
  // A hold still running when the player unmounts would keep firing (#698).
  useEffect(() => endButtonHold, [endButtonHold]);

  // Track whether a hold-to-scrub was active so a single click (no hold)
  // still does a one-step seek.
  const holdWasActive = useCallback(() => {
    return holdIntervalRef.current !== null;
  }, []);

  // ---------------------------------------------------------------------------
  // Callbacks forwarded to HTML5Controls / YouTubeControls
  // ---------------------------------------------------------------------------

  // Seek button: do a single-step seek only if the hold didn't already
  // move the playhead via the interval.
  const onSeekButtonRelease = useCallback(
    (direction: 1 | -1) => {
      const wasHeld = holdWasActive();
      endButtonHold();
      if (!wasHeld) seek(direction);
    },
    [endButtonHold, holdWasActive, seek],
  );

  const onSeekButtonLeave = useCallback(() => endButtonHold(), [endButtonHold]);

  const onPlayPause = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) playRef.current();
    else v.pause();
  }, []);

  // Scrub bar: pause on grab, seek in real-time during drag, resume on
  // release. A grab during playback logs its pause at once, where playback
  // stood, so the watched range ends at the grab; the drag logs as one seek
  // (#682).
  const onScrubStart = useCallback(
    (t: number) => {
      const v = videoRef.current;
      if (!v) return;
      if (!v.paused) {
        scrubWasPlayingRef.current = true;
        scrubPauseRef.current = true;
        recordEvent({ type: "pause", videoTime: v.currentTime });
        v.pause();
      }
      recordSeek(v.currentTime, t);
      v.currentTime = t;
      setCurrentTime(t);
    },
    [recordEvent, recordSeek],
  );

  const onScrubMove = useCallback(
    (t: number) => {
      const v = videoRef.current;
      if (v) {
        recordSeek(v.currentTime, t);
        v.currentTime = t;
      }
      setCurrentTime(t);
    },
    [recordSeek],
  );

  const onScrubEnd = useCallback(
    (t: number) => {
      const v = videoRef.current;
      if (!v) return;
      recordSeek(v.currentTime, t);
      v.currentTime = t;
      setCurrentTime(t);
      if (scrubWasPlayingRef.current) {
        scrubWasPlayingRef.current = false;
        playHTML5();
      }
    },
    [recordSeek, playHTML5],
  );

  // YouTube-specific scrub callbacks
  const ytOnPlayPause = useCallback(() => {
    if (isPaused) playRef.current();
    else requestYtPause(ytHandle);
  }, [isPaused, ytHandle, requestYtPause]);

  const ytOnSeekBack = useCallback(() => {
    seek(-1);
  }, [seek]);

  const ytOnSeekForward = useCallback(() => {
    seek(1);
  }, [seek]);

  // Logged like the HTML5 scrub (#682).
  const ytOnScrubStart = useCallback(
    (t: number) => {
      if (!ytHandle) return;
      if (!ytHandle.isPaused()) {
        scrubWasPlayingRef.current = true;
        scrubPauseRef.current = true;
        recordEvent({ type: "pause", videoTime: ytHandle.getCurrentTime() });
        requestYtPause(ytHandle);
      }
      recordSeek(ytHandle.getCurrentTime(), t);
      ytHandle.seekTo(t);
      setCurrentTime(t);
    },
    [ytHandle, recordEvent, recordSeek],
  );

  const ytOnScrubMove = useCallback(
    (t: number) => {
      if (!ytHandle) return;
      recordSeek(ytHandle.getCurrentTime(), t);
      ytHandle.seekTo(t);
      setCurrentTime(t);
    },
    [ytHandle, recordSeek],
  );

  const ytOnScrubEnd = useCallback(
    (t: number) => {
      if (!ytHandle) return;
      recordSeek(ytHandle.getCurrentTime(), t);
      ytHandle.seekTo(t);
      setCurrentTime(t);
      if (scrubWasPlayingRef.current) {
        scrubWasPlayingRef.current = false;
        ytHandle.play();
      }
    },
    [ytHandle, recordSeek],
  );

  // ---------------------------------------------------------------------------
  // Derived display values
  // ---------------------------------------------------------------------------

  const hasControls =
    !syncToStageTime &&
    controls !== undefined &&
    (controls.playPause || controls.seek || controls.step || controls.speed);
  // Controls are always visible when paused or hovered (video mode).
  // In audio-only mode (playVideo:false) there's no video to obscure, so always show.
  const controlsVisible = hasControls && (isPaused || isHovered || !playVideo);

  // onMouseDown for the control bar and the play-once button (#695). A pointer
  // press never moves focus off something that holds it: a timeline handles
  // Enter only while it holds focus, so clicking the speed button, the scrub
  // bar or a gap between controls must not take focus from it, and a text
  // field elsewhere keeps its caret. Focus moves as the default action of
  // mousedown, so cancelling that leaves Tab and keyboard activation
  // unchanged. When nothing holds focus, the press focuses the player
  // container instead, so Space and the arrow keys then control this player;
  // audio-only mode has no video surface, so this is its only mouse route to
  // them. The same goes when this player's own YouTube iframe holds focus:
  // keys pressed in that cross-origin frame never reach the shortcut handler,
  // and focus stays in this player. And the same goes when focus sits inside
  // a different player (its container or a control): otherwise the next
  // Space after clicking this player's play would toggle the other one, and
  // log the stray play/pause against it. The bar handles it once, since
  // mousedown bubbles from every control in it. Clicking the video surface
  // still focuses the player as before.
  const keepFocusOnPress = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const active = document.activeElement;
    const container = containerRef.current;
    if (
      active === null ||
      active === document.body ||
      (active instanceof HTMLIFrameElement && !!container?.contains(active)) ||
      isInOtherPlayer(active, container)
    ) {
      container?.focus({ preventScroll: true });
    }
  }, []);

  // Focus rescue (#300): when the controls overlay hides (mouse leaves while
  // playing), any control that currently held focus — e.g. the play/pause
  // button the user just keyboard-toggled — unmounts. The browser drops focus
  // to <body>, and a subsequent Space press scrolls the page instead of
  // pausing. We catch that exact transition and move focus to the container
  // (tabIndex=0), which is always mounted; :focus-within keeps the ring lit
  // and the keydown handler keeps Space wired to play/pause.
  // A mouse press on the controls never focuses a control (#695): it focuses
  // the container when nothing held focus, and otherwise leaves focus alone.
  // So this fires after keyboard focus on a control. Focus held elsewhere,
  // such as a timeline, is never moved.
  const prevControlsVisibleRef = useRef(controlsVisible);
  useEffect(() => {
    const prev = prevControlsVisibleRef.current;
    prevControlsVisibleRef.current = controlsVisible;
    if (!prev || controlsVisible) return;
    // Only rescue when the orphaned focus landed on <body>. If the user
    // tabbed or clicked elsewhere, activeElement would be that element and
    // we leave it alone.
    if (
      typeof document !== "undefined" &&
      document.activeElement === document.body &&
      containerRef.current
    ) {
      containerRef.current.focus({ preventScroll: true });
    }
  }, [controlsVisible]);

  // At the clip's end the play button offers a replay (#684).
  const atEnd =
    replayable &&
    isPaused &&
    atClipEnd(
      currentTime,
      ytHandle !== null && ytEnded,
      clipWindow(startAt, stopAt, duration),
    );

  // Scrub bar bounds
  const scrubMin = allowScrubOutsideBounds ? 0 : (startAt ?? 0);
  const scrubMax = allowScrubOutsideBounds
    ? Number.isFinite(duration) && duration > 0
      ? duration
      : 0
    : (stopAt ?? duration);

  // Scrub bar fill percentages
  const playedPct =
    scrubMax > scrubMin
      ? Math.min(
          Math.max(((currentTime - scrubMin) / (scrubMax - scrubMin)) * 100, 0),
          100,
        )
      : 0;
  const bufferedPct =
    scrubMax > scrubMin
      ? Math.min(((bufferedEnd - scrubMin) / (scrubMax - scrubMin)) * 100, 100)
      : 0;

  // Shared props for HTML5Controls (used in both video-overlay and audio-flat layouts)
  // After the player paused while the participant was away and did not
  // resume: their resume refused, or `resumeOnReturn: false` (#844). It
  // plays in every mode, including "once", where there are no controls.
  const renderAwayResume = (overlay: boolean) =>
    awayNotice && (
      <button
        type="button"
        data-testid="mediaPlayer-awayResume"
        dir={localeDir}
        onMouseDown={keepFocusOnPress}
        onKeyDown={keepInitialButtonActivation}
        onClick={resumeFromNotice}
        style={overlay ? AWAY_RESUME_OVERLAY_STYLE : AWAY_RESUME_STYLE}
      >
        {messages.mediaAwayResume}
      </button>
    );
  // A picture-in-picture window plays on with the page hidden, which would
  // be paused anyway; leave no such way around the setting. YouTube's frame
  // is out of reach.
  const pictureInPicture = awayEnabled ? { disablePictureInPicture: true } : {};

  const html5ControlsProps = {
    controls,
    isPaused,
    atEnd,
    stepDuration,
    playbackRate,
    scrubMin,
    scrubMax,
    currentTime,
    duration,
    playedPct,
    bufferedPct,
    onSeek: seek,
    onCycleSpeed: cycleSpeed,
    onSeekButtonPress: startButtonHold,
    onSeekButtonRelease,
    onSeekButtonLeave,
    onPlayPause,
    onScrubStart,
    onScrubMove,
    onScrubEnd,
  };

  // ---------------------------------------------------------------------------
  // Unsafe-URL guard (deferred past all hooks — see urlIsUnsafe above, #484)
  // ---------------------------------------------------------------------------

  if (urlIsUnsafe) {
    return (
      <ErrorCallout data-testid="mediaPlayer">
        {messages.mediaInvalidUrl}
      </ErrorCallout>
    );
  }

  // ---------------------------------------------------------------------------
  // YouTube branch
  // ---------------------------------------------------------------------------

  if (youtubeVideoId) {
    const ytHasControls =
      !syncToStageTime &&
      controls !== undefined &&
      (controls.playPause || controls.seek);
    const ytControlsVisible =
      ytHasControls && (isPaused || isHovered || !playVideo);

    return (
      <div
        ref={containerRef}
        className={containerClass}
        data-testid="mediaPlayer"
        data-stagebook-media-player=""
        // Time-based controls never mirror (Material bidirectionality):
        // lock LTR so neither a host <html dir> nor an RTL study locale
        // flips the transport/scrub axis.
        dir="ltr"
        role="region"
        aria-label={messages.mediaPlayerLabel}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        style={{
          position: "relative",
          // Border-radius matches the focus-ring outset so the ring
          // doesn't appear as sharp corners around an unrounded box;
          // YouTube's iframe is itself rectangular, but the ring sits
          // 2px outside via box-shadow, so a slight radius here keeps
          // the ring visually consistent with the Timeline's rounded
          // container.
          borderRadius: "0.5rem",
        }}
      >
        <style>{`
          /* MediaPlayer focus ring (#382 follow-up).
             Two design choices versus the Timeline / form-input
             rings (which use a single faint blue stroke):

             1. Halo pattern. The video frame can be any color —
                dark on most clips, but sometimes blue or light. A
                single-color ring washes out against same-color
                content (the gallery's test clip happens to be blue,
                which kills a blue ring). Stacked shadows render a
                white inner halo + brand-blue outer ring, robust
                against any background. #610 generalized exactly this
                reasoning to every other control — the halo now comes
                from the shared focusRingCss(), so the rings no longer
                differ between components.
             2. focus-within (not :focus). The container is
                tabbable, but tabbing to interior controls (play /
                scrub / etc.) moves focus to those children, which
                drops :focus on the parent. The user is still
                "in" the MediaPlayer though — keyboard shortcuts
                still fire via the container handlers if they
                bubble up. :focus-within keeps the ring visible
                while any descendant has focus, so the "this is the
                active component" affordance doesn't flicker as
                the user moves between sub-controls. */
          .${containerClass}:focus-within {
            ${focusRingCss()}
          }
        `}</style>
        <div data-testid="mediaPlayer-viewport" style={VIEWPORT_STYLE}>
          <YouTubePlayer
            videoId={youtubeVideoId}
            startAt={startAt}
            // YouTube's own controls and shortcuts would seek outside the
            // event log; stagebook's controls replace them (#699).
            hideNativeControls={hasControls || effectivePlayback === "once"}
            onHandleReady={(h) => {
              liveYtHandleRef.current = h;
              mediaStateRef.current.seedAudio(readAudioRef.current());
              initialStartRef.current.ready = true;
              notifyInitialStart();
              setYtHandle(h);
              const mediaDuration = h.getDuration();
              if (mediaDuration > 0)
                measuredDurationRef.current = mediaDuration;
              setDuration(mediaDuration);
              if (effectiveAutoplay && !initialStartRef.current.attempted)
                startInitial(h);
            }}
            // Finish sampling before teardown, then retire the old handle
            // so it cannot be polled or stand in for the replacement player.
            onHandleGone={() => {
              setIsPaused(true);
              ytPauseRequestedRef.current = false;
              visibilityRef.current.setPlaying(false);
              if (!logClosedRef.current) {
                // Creation settings (startAt/native controls) can replace
                // YouTube's backend while this component remains mounted.
                // Finish any verified seek, then keep the old open interval
                // from swallowing or bridging playback in the new backend.
                mediaStateRef.current.flush();
                seekLog.flush();
                appendToLog(mediaStateRef.current.drain());
                pendingRestoreRef.current = eventsRef.current.length > 0;
              }
              liveYtHandleRef.current = null;
              setYtHandle(null);
              const attempt = initialStartRef.current;
              attempt.ready = false;
              // Creation settings can replace YouTube's player before it
              // starts. Its old pending attempt will never settle now.
              if (!attempt.started) {
                attempt.attempted = false;
                attempt.pending = false;
              }
              notifyInitialStart();
            }}
            onAutoplayBlocked={() => {
              ytResumeBlockedRef.current?.();
              const attempt = initialStartRef.current;
              if (attempt.started) return;
              attempt.pending = false;
              notifyInitialStart();
            }}
            onPlay={(t) => {
              ytPauseRequestedRef.current = false;
              visibilityRef.current.setPlaying(true);
              markInitialStarted();
              setIsPaused(false);
              setYtEnded(false);
              stopAtReachedRef.current = false;
              scrubPauseRef.current = false;
              setCurrentTime(t);
              // As for HTML5 (handlePlay): any play ends an absence.
              const resume = autoResumeRef.current;
              autoResumeRef.current = null;
              ytResumeBlockedRef.current = null;
              const logged = endAwayOnPlay(resume);
              // YouTube reports PLAYING again once a seek during playback
              // has buffered. Nothing changed; logging it would also split
              // a Timeline drag into a seek per report (#682).
              if (
                !logged ||
                (!pendingRestoreRef.current &&
                  endsMidPlayback(eventsRef.current))
              ) {
                checkAwayRef.current();
                return;
              }
              recordEvent(
                {
                  type: "play",
                  videoTime: t,
                  ...(resume && { reason: "return" as const }),
                },
                resume?.seek && [resume.seek],
              );
              checkAwayRef.current();
            }}
            onPause={(t) => {
              ytPauseRequestedRef.current = false;
              visibilityRef.current.setPlaying(false);
              const fromScrub = scrubPauseRef.current;
              scrubPauseRef.current = false;
              const auto = autoPauseRef.current;
              autoPauseRef.current = false;
              setIsPaused(true);
              setCurrentTime(t);
              // The scrub logged this pause itself, at the grab (#682).
              if (fromScrub) return;
              // stopAt reached via the poll — or crossed between ticks and
              // paused by the participant first: record "stopAt" (#679).
              // `isPaused` is this render's value: only a pause that ends
              // playback counts, not a PAUSED report after a paused seek.
              if (
                stopAtReachedRef.current ||
                (!isPaused && stopAt !== undefined && t >= stopAt)
              ) {
                stopAtReachedRef.current = false;
                if (auto) endAway();
                recordEvent({ type: "stopAt", videoTime: t });
                if (submitOnComplete) onCompleteRef.current?.();
                return;
              }
              // The player's own pause: logged after a second away, or never.
              if (auto) return;
              // YouTube also reports PAUSED after a seek made while paused;
              // log only a pause that ends playback (#682).
              if (
                pendingRestoreRef.current ||
                !endsMidPlayback(eventsRef.current)
              )
                return;
              recordEvent({ type: "pause", videoTime: t });
            }}
            onEnded={(t) => {
              ytPauseRequestedRef.current = false;
              visibilityRef.current.setPlaying(false);
              if (awayRef.current.episode()) endAway();
              markInitialStarted();
              setIsPaused(true);
              setYtEnded(true);
              setCurrentTime(t);
              recordEvent({ type: "ended", videoTime: t });
              if (submitOnComplete) onCompleteRef.current?.();
            }}
            onPlaybackInactive={stopObservedPlayback}
          />
          {/* With YouTube's keyboard off (#699), a click into its frame
              would leave keys going nowhere. This layer takes the click
              instead (#724): it plays or pauses as the play button does,
              so it is logged the same way, and as the nearest focusable
              ancestor the player container takes focus, so the shortcuts
              work next. It sits under the control bar, which comes later
              in the DOM. It also keeps clicks off YouTube's own overlays,
              such as suggested videos (#725), and off its double-click
              fullscreen. Pointer-only: keyboard users have the shortcuts. */}
          {(hasControls || effectivePlayback === "once") && (
            <div
              data-testid="mediaPlayer-clickLayer"
              aria-hidden="true"
              onClick={effectivePlayback === "once" ? undefined : ytOnPlayPause}
              style={{ position: "absolute", inset: 0 }}
            />
          )}
          {showPlayOnce && (
            <button
              type="button"
              data-testid="mediaPlayer-playOnce"
              aria-label={messages.mediaPlayVideo}
              tabIndex={0}
              onMouseDown={keepFocusOnPress}
              onKeyDown={keepInitialButtonActivation}
              onClick={() => startInitial()}
              style={{
                position: "absolute",
                top: "50%",
                left: "50%",
                transform: "translate(-50%, -50%)",
                background: "rgba(0,0,0,0.6)",
                border: "none",
                borderRadius: "50%",
                width: 64,
                height: 64,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#fff",
              }}
            >
              <svg
                width={32}
                height={32}
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <polygon points="6,3 20,12 6,21" />
              </svg>
            </button>
          )}
          {renderAwayResume(true)}
          {ytControlsVisible && (
            <div
              data-testid="mediaPlayer-controls"
              onMouseDown={keepFocusOnPress}
              style={{
                position: "absolute",
                bottom: 0,
                left: 0,
                right: 0,
                background:
                  "linear-gradient(to top, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0.65) 70%, rgba(0,0,0,0) 100%)",
                padding: "0.75rem 0.75rem 0.5rem",
                display: "flex",
                flexDirection: "column",
                gap: "0.25rem",
              }}
            >
              <YouTubeControls
                controls={controls}
                isPaused={isPaused}
                atEnd={atEnd}
                scrubMin={scrubMin}
                scrubMax={scrubMax}
                currentTime={currentTime}
                duration={duration}
                playedPct={playedPct}
                onPlayPause={ytOnPlayPause}
                onSeekBack={ytOnSeekBack}
                onSeekForward={ytOnSeekForward}
                onScrubStart={ytOnScrubStart}
                onScrubMove={ytOnScrubMove}
                onScrubEnd={ytOnScrubEnd}
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // HTML5 branch
  // ---------------------------------------------------------------------------

  return (
    <div
      ref={containerRef}
      className={containerClass}
      data-testid="mediaPlayer"
      data-stagebook-media-player=""
      // Time-based controls never mirror — see the video variant's note.
      dir="ltr"
      role="region"
      aria-label={messages.mediaPlayerLabel}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      style={{
        position: "relative",
        borderRadius: "0.5rem",
      }}
    >
      <style>{`
        /* See the comment on the YouTube-path branch above for the
           design rationale (halo pattern + :focus-within). Identical
           rule here so both render paths get the same affordance. */
        .${containerClass}:focus-within {
          ${focusRingCss()}
        }
      `}</style>
      {/* Audio-only: hidden video element (no viewport div) */}
      {!playVideo && (
        <video
          ref={attachVideo}
          data-testid="mediaPlayer-video"
          src={url}
          muted={!playAudio}
          // crossOrigin="anonymous" is required for Web Audio API capture
          // (Timeline waveform). Without it, cross-origin media plays but
          // taints the AnalyserNode → all-zero peaks. Stagebook convention:
          // media MUST be served with proper CORS headers. Same-origin media
          // is unaffected.
          crossOrigin="anonymous"
          {...pictureInPicture}
          onPlay={handlePlay}
          onPlaying={handlePlaying}
          onWaiting={handleWaiting}
          onSeeking={handleSeeking}
          onSeeked={resumeAfterSeek}
          onCanPlay={resumeAfterSeek}
          onEmptied={stopObservedPlayback}
          onAbort={stopObservedPlayback}
          onVolumeChange={observeAudio}
          onPause={handlePause}
          onEnded={handleEnded}
          onLoadedMetadata={handleLoadedMetadata}
          onTimeUpdate={handleTimeUpdate}
          onProgress={handleProgress}
          onError={handleError}
          style={{ display: "none" }}
        >
          <track kind="captions" />
        </video>
      )}

      {/* Video viewport — video + captions + overlay controls */}
      {playVideo && (
        <div data-testid="mediaPlayer-viewport" style={VIEWPORT_STYLE}>
          <video
            ref={attachVideo}
            data-testid="mediaPlayer-video"
            src={url}
            muted={!playAudio}
            // See above — required for waveform capture. Same-origin no-op.
            crossOrigin="anonymous"
            {...pictureInPicture}
            onPlay={handlePlay}
            onPlaying={handlePlaying}
            onWaiting={handleWaiting}
            onSeeking={handleSeeking}
            onSeeked={resumeAfterSeek}
            onCanPlay={resumeAfterSeek}
            onEmptied={stopObservedPlayback}
            onAbort={stopObservedPlayback}
            onVolumeChange={observeAudio}
            onPause={handlePause}
            onEnded={handleEnded}
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            onProgress={handleProgress}
            onError={handleError}
            style={{
              width: "100%",
              aspectRatio: "16/9",
              display: loadError ? "none" : "block",
              background: "#000",
            }}
          >
            <track kind="captions" />
          </video>

          {loadError && (
            <div
              data-testid="mediaPlayer-error"
              role="alert"
              dir={localeDir}
              style={{
                width: "100%",
                aspectRatio: "16/9",
                background: "#1c1c1e",
                color: "#fff",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "0.5rem",
                padding: "1rem",
                textAlign: "center",
                fontSize: "0.875rem",
              }}
            >
              <svg
                width={32}
                height={32}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                style={{ opacity: 0.7 }}
              >
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
              <div style={{ fontWeight: 500 }}>
                {messages.mediaVideoUnavailable}
              </div>
              <div style={{ opacity: 0.75, fontSize: "0.75rem" }}>
                {loadError}
              </div>
            </div>
          )}

          {captionText !== null && (
            <div
              data-testid="mediaPlayer-caption"
              dir={localeDir}
              style={{
                textAlign: "center",
                padding: "0.5rem",
                background: "rgba(0,0,0,0.7)",
                color: "#fff",
              }}
            >
              {captionText}
            </div>
          )}

          {controlsVisible && !loadError && (
            <div
              data-testid="mediaPlayer-controls"
              onMouseDown={keepFocusOnPress}
              style={{
                position: "absolute",
                bottom: 0,
                left: 0,
                right: 0,
                background:
                  "linear-gradient(to top, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0.65) 70%, rgba(0,0,0,0) 100%)",
                padding: "0.75rem 0.75rem 0.5rem",
                display: "flex",
                flexDirection: "column",
                gap: "0.25rem",
              }}
            >
              <HTML5Controls {...html5ControlsProps} />
            </div>
          )}

          {showPlayOnce && (
            <button
              type="button"
              data-testid="mediaPlayer-playOnce"
              aria-label={messages.mediaPlayVideo}
              tabIndex={0}
              onMouseDown={keepFocusOnPress}
              onKeyDown={keepInitialButtonActivation}
              onClick={() => startInitial()}
              style={{
                position: "absolute",
                top: "50%",
                left: "50%",
                transform: "translate(-50%, -50%)",
                background: "rgba(0,0,0,0.6)",
                border: "none",
                borderRadius: "50%",
                width: 64,
                height: 64,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#fff",
              }}
            >
              <svg
                width={32}
                height={32}
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <polygon points="6,3 20,12 6,21" />
              </svg>
            </button>
          )}
          {!loadError && renderAwayResume(true)}
        </div>
      )}

      {/* Audio-only: initial play or blocked-autoplay fallback button */}
      {!playVideo && showPlayOnce && (
        <button
          type="button"
          data-testid="mediaPlayer-playOnce"
          aria-label={messages.mediaPlayAudio}
          dir={localeDir}
          tabIndex={0}
          onMouseDown={keepFocusOnPress}
          onKeyDown={keepInitialButtonActivation}
          onClick={() => startInitial()}
          style={{
            background: "rgba(28,28,30,0.96)",
            border: "1px solid rgba(255,255,255,0.2)",
            borderRadius: "0.5rem",
            padding: "0.75rem 1.5rem",
            cursor: "pointer",
            color: "#fff",
            fontSize: "0.875rem",
            fontWeight: 500,
          }}
        >
          {messages.mediaPlay}
        </button>
      )}

      {!playVideo && !loadError && renderAwayResume(false)}

      {/* Audio-only: flat controls bar (always visible — no hover needed) */}
      {!playVideo && controlsVisible && !loadError && (
        <div
          data-testid="mediaPlayer-controls"
          onMouseDown={keepFocusOnPress}
          style={{
            background: "rgba(28,28,30,0.96)",
            borderRadius: "0.5rem",
            padding: "0.5rem 0.75rem",
            display: "flex",
            flexDirection: "column",
            gap: "0.25rem",
          }}
        >
          <HTML5Controls {...html5ControlsProps} />
        </div>
      )}

      {/* Audio-only: error placeholder when load fails */}
      {!playVideo && loadError && (
        <div
          data-testid="mediaPlayer-error"
          role="alert"
          dir={localeDir}
          style={{
            background: "#1c1c1e",
            color: "#fff",
            borderRadius: "0.5rem",
            padding: "1rem",
            display: "flex",
            alignItems: "center",
            gap: "0.75rem",
            fontSize: "0.875rem",
          }}
        >
          <svg
            width={24}
            height={24}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ opacity: 0.7, flexShrink: 0 }}
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
          <div>
            <div style={{ fontWeight: 500 }}>
              {messages.mediaAudioUnavailable}
            </div>
            <div style={{ opacity: 0.75, fontSize: "0.75rem" }}>
              {loadError}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
