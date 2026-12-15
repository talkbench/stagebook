# Page Elements

Elements are the building blocks of every stage. The `elements` array is rendered top-to-bottom as a single column.

## Element typology

A few element types look superficially redundant but encode distinct intents — they answer different authoring questions, so they stay distinct.

| Type          | Intent                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audio`       | Non-interactive audio (chimes, alerts, ambient sound). One-shot; no participant controls expected. `audio` ≠ `mediaPlayer with playVideo: false`. |
| `image`       | Non-interactive image display. Static picture; conceptually parallel to `audio`, not `display`. `image` ≠ `display`.                              |
| `mediaPlayer` | Interactive audio/video with playback controls (play, pause, scrub, speed). Participant interacts with the clip.                                  |
| `display`     | Shows stored or supplied data as a plain-text blockquote: a referenced response or task-specific `text`.                                          |

Use `audio` for a chime, `mediaPlayer` for a video, `image` for a picture, and `display` to show a data value. The four types are intentionally separate. A display's data can come from a stored response or an external task field; both use the same presentation. General instructions that stay consistent across participants belong in `prompt` files.

## Common fields

All element types accept these common fields:

| Field               | Type     | Description                                                         |
| ------------------- | -------- | ------------------------------------------------------------------- |
| `name`              | string   | Label for saved content and timing data                             |
| `displayTime`       | integer  | Seconds into the stage before showing this element                  |
| `hideTime`          | integer  | Seconds into the stage after which to hide this element             |
| `showToPositions`   | int[]    | Only show to these participant positions                            |
| `hideFromPositions` | int[]    | Hide from these participant positions                               |
| `conditions`        | array    | Complex conditional display rules (see [Conditions](conditions.md)) |
| `tags`              | string[] | Optional tags for grouping or filtering                             |

## Visibility

Five fields control when and to whom an element is rendered: `displayTime`, `hideTime`, `showToPositions`, `hideFromPositions`, and `conditions`. They combine with **implicit AND** — an element is visible only when _every_ field that's set evaluates to "show." If any of them fails, the element is hidden.

| Field               | Frame           | What it does                                                              |
| ------------------- | --------------- | ------------------------------------------------------------------------- |
| `displayTime`       | stage seconds   | Show after this many seconds into the stage. Omit to show from the start. |
| `hideTime`          | stage seconds   | Hide after this many seconds into the stage. Omit to keep visible.        |
| `showToPositions`   | int[]           | Allow-list of player positions. Only listed positions see the element.    |
| `hideFromPositions` | int[]           | Deny-list of player positions. Listed positions don't see the element.    |
| `conditions`        | predicate array | All conditions must evaluate to true. See [Conditions](conditions.md).    |

### Time reference frame

`displayTime` and `hideTime` are measured in seconds from when the stage started. See [Time fields and reference frames](#time-fields-and-reference-frames) for the full picture, including how stage-frame fields relate to `mediaPlayer`'s media-frame fields and how `syncToStageTime` bridges the two when you need them aligned.

### Intro steps

Intro steps run per-participant, before group assignment. Position is meaningless there, so `showToPositions` and `hideFromPositions` aren't allowed on elements inside intro steps — the validator rejects them at preflight. `displayTime`, `hideTime`, and `conditions` work the same as in game stages.

Exit steps run after the game stages, when position assignment is already known, so position-based visibility works there the same as in game stages.

### Combining all four mechanisms

A prompt element using all four visibility mechanisms together:

```yaml
- type: prompt
  file: prompts/post_position.prompt.md
  displayTime: 30 # appear after 30s of stage time
  hideTime: 90 # disappear after 90s of stage time
  showToPositions: [0, 1] # only players 0 and 1 see it
  conditions:
    - reference: self.prompt.consent
      comparator: equals
      value: yes # and only if they consented
```

This element is visible to players 0 and 1, between stage time 30s and 90s, only if `self.prompt.consent` is `"yes"`. Any one of those failing hides the element. (Every reference starts with a position selector — `self`, `shared`, `all`, or a numeric slot index — per [#298](conditions.md); the conditions guide has the full rules.)

See [Timing and Visibility Examples](#timing-and-visibility-examples) at the bottom of this page for more patterns.

## Prompt

Renders a question or informational text from a Markdown file. This is the most common element type.

```yaml
- type: prompt
  file: game/discussion_prompt.prompt.md
  name: topicA_prompt # optional — names the saved response
  shared: true # optional — single response editable by all participants
```

See [Prompt Files](prompts.md) for the Markdown format.

## Display

Shows stored or supplied data as a styled plain-text blockquote. Specify exactly one of `text` and `reference`.

For an annotation task, the host can supply a different transcript for each clip without generating a prompt file per task:

```yaml
- type: display
  text: ${transcript}
```

The host binds `transcript` through the existing `fillTemplates` / `substituteFields` mechanism. Use `text` for data that changes from task to task, especially text being annotated. Keep stable participant instructions in Markdown prompt files.

To show one participant what another wrote, use a reference:

```yaml
- type: display
  reference: 1.prompt.topicA_prompt # show position 1's response
```

The position selector is the first segment of the reference: a numeric index (`0`, `1`, …), `self` (current participant — the default behavior pre-#298), `shared`, or `all`.

| Field       | Type             | Description                                                         |
| ----------- | ---------------- | ------------------------------------------------------------------- |
| `text`      | string or number | Literal or task-supplied data. Mutually exclusive with `reference`. |
| `reference` | reference        | A stored value to read. Mutually exclusive with `text`.             |

Both sources use the same blockquote styling and locale direction. Markdown and HTML characters render literally: `text: "*oh* <b>no</b>"` shows exactly those characters. Line breaks and whitespace are preserved; use a YAML block scalar for multiline text:

```yaml
- type: display
  text: |-
    mm-hmm
    oh no
```

Numbers (including zero) render as text. A whole-field placeholder preserves the supplied type even when quoted in YAML, so a numeric `transcript` is also valid. Booleans, objects, arrays, and `null` are not valid `text` values.

An explicit `text: ""` is valid and retains an empty blockquote; it does not hide the element. An unbound `${transcript}` is an unresolved placeholder, not an empty transcript. The usual visibility fields (`conditions`, `displayTime`, and so on) apply to either source. Displays save no response; task-supplied text remains part of the resolved treatment.

Optional formatting and opt-in Markdown rendering are planned separately in [#672](https://github.com/talkbench/stagebook/issues/672); displays currently render plain text.

## Submit Button

Adds a button participants click when they're done with the stage. Without a submit button, stages advance only when the timer expires.

```yaml
- type: submitButton
  buttonText: Continue # default: "Next"
  name: readiness_check # optional — gives you submission timing data
```

**Important:** Every intro and exit step needs a submit button (or a Qualtrics/video element that auto-submits).

## Timer

Displays a progress bar tied to stage time. Turns red when time is running low.

```yaml
- type: timer
  startTime: 0 # when the bar starts counting (default: displayTime, or 0)
  endTime: 600 # when the bar reaches 100% (default: hideTime, or stage duration)
  warnTimeRemaining: 60 # seconds before end when bar turns red
```

`startTime` accepts zero or a positive number of seconds. If supplied, `endTime` and `warnTimeRemaining` must be strictly positive. All three fields must be finite numbers.

## Separator

A horizontal line to break up long pages.

```yaml
- type: separator
  style: thick # "thin", "regular" (default), or "thick"
```

## Audio

Plays an audio file once when the stage loads.

```yaml
- type: audio
  file: shared/chime.mp3
```

Browsers often block autoplay until the participant has interacted with the page, so playback may not start if they land on the stage without a prior gesture (for example, after refreshing the page). Stagebook attempts to play on load and records a `playFailed` event if the browser blocks it, so don't rely on audio firing as the sole carrier of critical instructions.

## Image

Displays an image.

```yaml
- type: image
  file: shared/diagram.png
  altText: "Bar chart: 2020 vs 2024 turnout" # describe the image; "" = decorative
  width: 50 # optional — percentage of available width
```

`altText` is the text screen readers announce in place of the image; it becomes
the `<img alt>` attribute. Describe what the image conveys so a participant using
assistive technology gets the same information a sighted participant does. Set
`altText: ""` for a purely decorative image (a divider, a flourish) to hide it
from screen readers — that's the correct choice only when the image carries no
information. Omitting `altText` entirely raises a validation warning nudging you
to make that choice explicitly.

## Media Player

Embeds a video or audio file with optional researcher-controlled playback UI. All interactions — play, pause, seek, speed changes — are recorded with timestamps.

Use a direct URL for any video/audio file, or a YouTube URL for embedded YouTube videos.

```yaml
- type: mediaPlayer
  name: intro_video
  file: https://example.com/study/clip.mp4
```

### Play-once mode (default)

By default the video autoplays once with no participant controls. If the browser blocks autoplay (no prior user interaction on the page), a play button appears for the first viewing. Once playback starts, it cannot be started again through Stagebook. This applies to uploaded files and YouTube videos.

Attached timelines respect the same restriction: `Space`, seek/step keys, ruler clicks and playhead drags cannot pause, seek or replay the clip. Participants can still focus the timeline, press `Enter` to mark the current moment, and create or edit annotations. If autoplay is blocked, use the player’s play button to start; clicking it preserves existing timeline focus.

The restriction lasts for this mounted player and media source. Changing the source, reloading or remounting starts a new viewing attempt; once mode does not make annotations append-only or persist viewing attempts across reloads.

```yaml
- type: mediaPlayer
  name: intro_video
  file: https://example.com/study/clip.mp4
```

You can also set this explicitly:

```yaml
- type: mediaPlayer
  name: intro_video
  file: https://example.com/study/clip.mp4
  playback: once
```

### Participant-started once playback

Set `autoplay: false` with `playback: once` when the participant should choose when the single viewing starts. This separates the initial start from the transport restriction: an initial play button lets them start when the media is ready, and `Space` on a focused linked timeline can also start it. Neither route permits pausing, seeking or replaying after playback begins.

```yaml
- type: mediaPlayer
  name: coding_clip
  file: https://example.com/clips/scene1.mp4
  playback: once
  autoplay: false
- type: timeline
  source: coding_clip
  name: coding_marks
  selectionType: point
  multiSelect: true
```

Click or Tab to the timeline, press `Space` to start, then press `Enter` to mark moments while watching. The timeline stays focused; it does not receive focus automatically. The player's initial play button is also keyboard accessible, and clicking it preserves existing timeline focus.

Only one start request can be pending at a time. If the browser rejects the request, the participant can retry. Once playback starts, the initial-start route closes for that viewing, including after `stopAt` or the end of the file. Once mode does not support pause and resume.

Omitting `autoplay` keeps the existing behavior: once mode attempts autoplay, and a blocked attempt must be started with the player's fallback button. Timeline `Space` is available for the initial start only when `autoplay: false` is explicit.

### Manual mode (with controls)

When you add `controls`, the playback mode automatically switches to `manual` — the participant controls their own playback. You can also set `playback: manual` explicitly.

Manual mode waits for participant input by default. Set `autoplay: true` to attempt playback when the player is ready; if the browser blocks it, a play button allows a retry. After that initial attempt, the configured manual controls keep their usual pause, seek and replay behavior.

```yaml
- type: mediaPlayer
  name: coding_clip
  file: https://example.com/clips/scene1.mp4
  controls:
    playPause: true
    seek: true # ±1s seek buttons + scrub bar
    step: true # step by stepDuration
    speed: true # 0.5×–2× speed cycling
  stepDuration: 0.5 # seconds per step (default: 1)
  startAt: 30 # seek to 30s on load
  stopAt: 90 # pause and record event at 90s
```

`step` and `speed` apply to uploaded media files, not YouTube videos: stagebook's YouTube player has only play/pause and seek. The validator warns when a YouTube `mediaPlayer` turns either one on. If it has neither `playPause` nor `seek` as well, participants see no on-screen control at all, since YouTube's own controls are turned off whenever stagebook's are on.

**At the end of the clip.** Playback pauses at `stopAt`, or at the end of the file. The play button then shows a replay icon: pressing it (or `Space` / `K`, or `Space` on a linked timeline) replays the clip from `startAt` (or 0). The jump is logged as a `seek`. Only playback reaches `stopAt`: a seek that lands there while paused records no `stopAt` event and doesn't trigger `submitOnComplete`.

**HTML5 timing.** The player checks the media clock at display refreshes, at video frame presentation and near the endpoint. Playback stops when the clock reaches `stopAt` or a presented frame reaches it while the clock is at most 33⅓ ms short. The player records the browser’s media time at pause before positioning the playhead at the intended endpoint. When a frame callback triggers the stop, the event also includes its raw media timestamp in `presentedFrameTime`. Frame timestamps can have a different origin from the playback clock when the file uses an MP4 edit list. These timestamps can reveal overruns but cannot establish exactly which frames the participant saw. For a 30 fps video in a foreground tab, the target is at most one frame (33 ms) of visible overrun. A busy or backgrounded browser can delay the check. If participants must never see or hear material beyond the clip, trim the source file before serving it.

### Synchronized mode

For native audio/video, positions the clip once using stage elapsed time when the player loads. This is an initial seek, not continuous synchronization: waiting, buffering or pausing can let playback drift from the stage clock. The schema disallows `controls` and explicit `playback: once` with `syncToStageTime`.

YouTube currently uses `startAt` without applying the stage-time offset.

Both `autoplay` values are allowed. This configuration uses effective manual mode, so omitted `autoplay` is `false`; set `autoplay: true` to request an automatic start after the initial positioning.

```yaml
- type: mediaPlayer
  name: group_video
  file: https://example.com/clips/group.mp4
  syncToStageTime: true
  autoplay: true
  submitOnComplete: true # stage advances when video ends
```

### Pausing while away

`pauseWhen` pauses playback while the participant is away from the page and resumes it when they return ([#844](https://github.com/talkbench/stagebook/issues/844)). It is off by default.

```yaml
- type: mediaPlayer
  name: rating_clip
  file: clips/rating.mp4
  pauseWhen: [hidden] # or [unfocused]
  rewindOnResume: 2 # step back 2 s on return
```

Choose the trigger as a study policy:

- **`hidden`** pauses when the page is hidden: another tab in front, the window minimized, or the screen locked.
- **`unfocused`** also pauses when the window loses focus while still visible. This catches windows side by side, including several accounts open at once, but it also pauses a participant who watches on one screen while working on another. Focus inside a frame on the page, such as a YouTube player's own controls, still counts as present. Once focus is inside that frame, switching to a window beside it raises no event the page can see, so that case pauses only if the page also becomes hidden. Stagebook's own controls keep clicks out of the YouTube frame.

On return, playback resumes only if the player paused it. A pause the participant chose stays paused. `rewindOnResume` steps back that many seconds, stopping at `startAt`. This works in `playback: once` too, where the participant has no controls: the player resumes and rewinds on its own. An absence shorter than a second resumes where it left off, with no rewind. Under `once`, each rewind lets the participant see a few seconds again, so leaving repeatedly adds re-watching; each rewind is logged.

A return by focus (clicking back into the window) waits half a second before resuming, so a click on the play button that brought the window back counts as the participant's own play rather than pausing the clip again.

If the browser refuses to resume (an autoplay policy), or playback has not started three seconds after the attempt, the player shows a "Paused while you were away. Press to continue." button. With `resumeOnReturn: false` it shows that button on every return instead of resuming. The button plays in every mode, including `once`.

`pauseWhen` turns off picture-in-picture for uploaded files, since a picture-in-picture window would keep playing with the page hidden. It cannot be combined with `syncToStageTime`, whose playback follows the stage clock.

**Saved data.** Absences of a second or more are logged as `pause` events with `reason: "hidden"` or `"unfocused"`, timed at the moment the participant left. The automatic resume is a `play` event with `reason: "return"`, preceded by a `seek` with the same reason when it rewinds. The resume and its rewind are written in one save. A shorter absence is not logged, provided playback resumes; the log shows playback that never stopped. A pause that lasts, because the resume was refused or `resumeOnReturn` is `false`, is always logged, however short the absence. The participant's own transport events carry no `reason`. The first 50 automatically resumed away pauses per player are logged; later ones only change the counters.

Under `unfocused`, a tab switch can report losing focus before the page hides; such an absence is logged as `hidden`. A pause made with YouTube's own controls or media keys, rather than Stagebook's, reaches the page late. If the participant leaves within that moment, the pause can be taken for the player's own and resumed on return.

| Field | Meaning |
| ----- | ------- |
| `awayPauseCount` | Automatic pauses, including sub-second and unlogged ones. |
| `awayPausedSeconds` | Wall-clock seconds spent paused this way, until playback resumed, by the player or the participant. |
| `resumeBlockedCount` | Returns where the browser refused to resume. |
| `awayPausesDropped` | Automatically resumed away pauses of a second or more whose events the 50-pause cap left out. Past the cap, the player resumes without rewinding. |

These fields appear only when `pauseWhen` is set, and like the other counters they are written with existing saves. With pausing on, [`hiddenPlaybackSeconds`](#audio-and-page-state-observations) should stay near zero, and so should `unfocusedPlaybackSeconds` under `unfocused`. A larger value means playback continued while away: the pause failed or was bypassed. Conditions can read all of these, e.g. `self.mediaPlayer.rating_clip.awayPauseCount`.

### Options

| Field                     | Type                   | Default  | Description                                                                                                                                    |
| ------------------------- | ---------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`                    | string                 | required | Direct media URL, YouTube URL, asset:// URI, or relative path to a local file                                                                  |
| `playback`                | `"once"` or `"manual"` | `"once"` | `"once"`: one viewing with no pause, seek or replay; `"manual"`: participant transport. Defaults to `"once"` unless `controls` or `syncToStageTime` is set |
| `autoplay`                | boolean                | mode-dependent | Attempt an automatic initial start. Defaults to `true` in effective once mode and `false` in effective manual mode; `once` + `false` allows a participant-started single viewing |
| `playVideo`               | boolean                | `true`   | Show the video track (set `false` for audio-only)                                                                                              |
| `playAudio`               | boolean                | `true`   | Unmute audio                                                                                                                                   |
| `captionsFile`            | string                 | —        | Path to a `.vtt` captions file                                                                                                                 |
| `startAt`                 | number                 | —        | Jump to this timestamp (seconds) on load                                                                                                       |
| `stopAt`                  | number                 | —        | Pause and record a `stopAt` event when playback reaches this timestamp                                                                         |
| `allowScrubOutsideBounds` | boolean                | `false`  | Let participants scrub outside `startAt`/`stopAt` window                                                                                       |
| `stepDuration`            | number                 | `1`      | Seconds per step button / `,` `.` key press                                                                                                    |
| `syncToStageTime`         | boolean                | `false`  | Position native media once at `startAt` + stage elapsed time; cannot be combined with `controls` or explicit `playback: once` |
| `submitOnComplete`        | boolean                | `false`  | Auto-submit the stage when the video ends                                                                                                      |
| `pauseWhen`               | list of `hidden`, `unfocused` | — | Pause while the participant is away and resume on return; see [pausing while away](#pausing-while-away). Cannot be combined with `syncToStageTime` |
| `resumeOnReturn`          | boolean                | `true`   | Resume automatically on return; `false` offers a resume button instead. Requires `pauseWhen` |
| `rewindOnResume`          | number                 | `0`      | Seconds to step back when playback resumes after an absence of a second or more, stopping at `startAt`. Requires `pauseWhen` |
| `controls.playPause`      | boolean                | —        | Show play/pause button                                                                                                                         |
| `controls.seek`           | boolean                | —        | Show ±1s seek buttons and scrub bar                                                                                                            |
| `controls.step`           | boolean                | —        | Show step-back / step-forward buttons (uploaded files only, not YouTube)                                                                       |
| `controls.speed`          | boolean                | —        | Show speed-cycle button (0.5×, 0.75×, 1×, 1.25×, 1.5×, 2×); uploaded files only, not YouTube                                                   |

### Keyboard shortcuts

When the player has focus:

| Key            | Action                             |
| -------------- | ---------------------------------- |
| `Space` / `K`  | Play / pause; replay at the end    |
| `←` / `→`      | Seek ±1 second                     |
| `J` / `L`      | Seek ±10 seconds                   |
| `,` / `.`      | Step ±`stepDuration` seconds       |
| `<` / `>`      | Decrease / increase speed one step |
| Hold `←` / `→` | Fast-scrub at 2×                   |

`<` / `>` work only when `controls.speed` is on, so a study without the speed control plays at a fixed speed.

### Saved data

Playback events and queued state observations are saved under the element's name:

```json
{
  "name": "coding_clip",
  "url": "https://example.com/clips/scene1.mp4",
  "startAt": 30,
  "stopAt": 90,
  "duration": 120,
  "lastVideoTime": 90.0,
  "events": [
    { "type": "play", "videoTime": 30.0, "stageTimeElapsed": 4.1, "muted": false, "volume": 1 },
    {
      "type": "seek",
      "videoTime": 50.0,
      "stageTimeElapsed": 12.0,
      "fromTime": 37.9
    },
    { "type": "pause", "videoTime": 57.3, "stageTimeElapsed": 19.3 },
    {
      "type": "speed",
      "videoTime": 57.3,
      "stageTimeElapsed": 20.1,
      "playbackRate": 1.5
    },
    { "type": "play", "videoTime": 57.3, "stageTimeElapsed": 20.5, "muted": false, "volume": 1 },
    { "type": "stopAt", "videoTime": 90.0, "stageTimeElapsed": 42.3 }
  ],
  "watchedRanges": [
    [30.0, 37.9],
    [50.0, 90.0]
  ],
  "watchedSeconds": 47.9,
  "watchedFraction": 0.7983333333333333,
  "hiddenPlaybackSeconds": 0,
  "unfocusedPlaybackSeconds": 0,
  "visibilityChangesDuringPlayback": 0,
  "mediaStateEventsDropped": {
    "volumechange": 0,
    "fullscreenchange": 0,
    "enterpictureinpicture": 0,
    "leavepictureinpicture": 0
  },
  "firstPlay": { "type": "play", "videoTime": 30.0, "stageTimeElapsed": 4.1, "muted": false, "volume": 1 },
  "firstEnd": { "type": "stopAt", "videoTime": 90.0, "stageTimeElapsed": 42.3 }
}
```

Event types:

- `play`, `pause`. With [`pauseWhen`](#pausing-while-away), the player's own pauses and resumes carry a `reason`: `"hidden"` or `"unfocused"` on a pause, `"return"` on a play or its rewind `seek`.
- `ended`: the file played to its natural end
- `stopAt`: playback reached `stopAt`
- `removed`: the player was removed from the page during playback — usually because the stage ended (the participant submitted, or the stage timed out), but also if `hideTime` or a condition hides the player mid-stage. Logged at the position playback had reached, so the last stretch still counts as watched.
- `restored`: the player continued a matching saved log after a reload or remount, or the same authored source's backend reloaded (a refreshed playback URL or a YouTube creation-setting change). Separates observations across that boundary and is published with the next existing playback-event save; mounting alone does not save. It discards any unclosed range from before the break, because playback after its last saved event cannot be established. Earlier closed ranges remain.
- `seek`: includes `fromTime`, the position before the seek. Logged for every seek made through stagebook: the player's seek buttons and keys, its scrub bar, an attached timeline (ruler, playhead drag, arrow keys, mark edits), and play replaying the clip from the end. A continuous seek (a drag, held keys on the timeline, or holding the player's arrow keys or seek buttons) is logged once it settles, as one seek from where it started to where it landed. A held arrow key's first step is logged at once. When `controls` turns on any of stagebook's controls, a YouTube video's own in-frame controls and keyboard shortcuts are turned off; in manual mode without Stagebook controls, YouTube's own controls stay on and seeks made with them aren't logged. Once mode disables YouTube's native controls and keyboard as well.
- `speed`: includes `playbackRate`. Logged for the speed button and the `<` / `>` keys.
- `volumechange`: the last observed audio state in a burst of changes, including `muted`, `volume`, and `channelMuted` when available. Changes settle after 500 ms of quiet; an existing playback save can include the pending state sooner. The event retains the last change's media/stage timestamps.
- `fullscreenchange`: includes `fullscreen`, a boolean for this player's observed fullscreen state.
- `enterpictureinpicture`, `leavepictureinpicture`: observed picture-in-picture transitions for the native media element.

Audio and presentation events are queued in memory for the next save that
already occurs. They do not cause a save of their own. See
[audio and page-state observations](#audio-and-page-state-observations) for their
sampling limits. `lastVideoTime` remains the position at the playback event
that triggered the save.

`watchedRanges` is derived from the event log: closed `[start, end]` intervals (in video seconds) of the portions the participant actually watched, with overlapping or touching intervals merged. A range runs from a `play` to the next `pause`, `ended`, `stopAt` or `removed`. A seek during playback ends the range where the seek left and starts a new one where it landed, so skipped footage never counts as watched. Open intervals (a `play` with no closing event — e.g. a mid-playback disconnect) are excluded. A `restored` marker discards a pending open interval instead of joining it to playback in the new mount.

The record also carries coverage amounts for [conditions](conditions.md#media-player-playback) and analysis:

| Field | Meaning |
| ----- | ------- |
| `duration` | The media's duration, when known and finite; this is the full media length, not the clip-window length. |
| `watchedSeconds` | Length of the union of closed watched ranges, clipped to `[startAt ?? 0, min(stopAt ?? duration, duration)]` when duration is known and positive. With unknown duration, an explicit `stopAt` still bounds seconds; without it, only the lower bound applies. |
| `watchedFraction` | `watchedSeconds` divided by the clip-window length. Absent until the media duration is finite and positive and the window has positive length. |

The coverage window ends at the known media duration even if the authored `stopAt` is later. A ten-second file with `stopAt: 20` therefore reaches a fraction of `1` after all ten seconds play.

These fields are calculated on existing playback-event saves for both HTML5 and YouTube. There is no extra interval that saves progress. While playback continues uninterrupted, an open range does not contribute until a pause, seek, end, or removal closes it. A threshold such as 75% can therefore open later than the instant that much footage has played. Metadata arriving alone does not save a record. Older records may omit the new fields until another playback event saves them.

Raw `watchedRanges` preserve observed playback outside the clip, including overshoots and playback after an allowed seek outside the window. Only the portion inside the intended clip contributes to `watchedSeconds` and `watchedFraction`. For example, if playback starts at 33 seconds and pauses at 37.1 seconds with `stopAt: 37`, the range is `[33, 37.1]` and coverage is 4 seconds. Rewatching overlapping footage doesn't increase the amounts twice. Coverage counts video seconds, regardless of speed: 30 seconds played at 2× counts as 30, not 15. No endpoint or interior-gap tolerance is applied. A threshold of `0.98`, for example, accepts up to 2% missing footage in total; choose it as a study policy, not as proof that every interior frame played.

`firstPlay` and `firstEnd` are playback milestones, copied from the event log: the first `play`, and the first `ended` or `stopAt`. Each is absent until it happens and doesn't change afterwards. They let conditions gate on starting or reaching the end, e.g. `self.mediaPlayer.<name>.firstPlay` with `exists`. Reaching the end alone does not establish full coverage. [Migrating a watched-range gate](conditions.md#migrating-a-watched-range-gate) shows how to replace `watchedRanges.0` with a fraction threshold, optionally combined with `firstEnd`.

**Restoring a player.** When the host supplies a saved record before the player mounts, the player seeds its log once from a record with the same name, source, and clip bounds. Authored elements save their `file` path or asset URI as `sourceId`, so a host can rotate a signed playback URL while keeping the same source. If either side lacks `sourceId` (including older records), the media URL must still match. Conditional hide/show and page reload can then preserve earlier closed ranges and milestones. The next saved event appends `restored` followed by the new event; an interrupted open range is discarded. No save occurs merely because the player mounts, and later host updates don't replace a running player's log.

Restoring the log does not seek to `lastVideoTime`, resume playback, or persist the `playback: once` attempt restriction. `startAt`, `syncToStageTime`, and `autoplay` retain their existing behavior; once mode still applies to each mounted player and source. Hosts must load restored participant data before mounting the player. See the [coverage and restoration decision](../decisions/2026-10-media-coverage-restore.md) for the host contract and deferred live-progress work.

### Audio and page-state observations

[#825](https://github.com/talkbench/stagebook/issues/825) adds descriptive audio,
page-visibility, and focus observations to existing media saves. Each new
`play` event records `muted` and `volume` from the backend. Volume is normalized
to `[0, 1]`; YouTube values are converted from its percentage scale. Either
value can be null when the backend cannot report it. Older events can omit
these fields altogether. Unknown and missing values must not be interpreted
as an unmuted player at full volume.

When the player's channel controls have been initialized, play and volume
events also include `channelMuted`, a boolean array in the player's channel
index order: the order used by its Timeline rows and `isChannelMuted(index)`.
For group recordings this follows the configured participant-channel mapping,
not necessarily the physical decoded-channel order. The field is absent before
channel state is available. These are the player's own gain/mute settings.

The record adds three cumulative measurements:

| Field | Meaning |
| ----- | ------- |
| `hiddenPlaybackSeconds` | Elapsed wall-clock seconds of observed playback while `document.visibilityState` is `hidden`. |
| `unfocusedPlaybackSeconds` | Elapsed wall-clock seconds of observed playback while `document.hasFocus()` is false. |
| `visibilityChangesDuringPlayback` | Changes between hidden and visible state while playback is active. Repeated reports of the same state and focus-only changes do not increment it. |

These intervals begin when HTML media reports `playing` or YouTube reports
PLAYING. They stop on observed buffering/waiting, seeking, pause, end, error,
or backend replacement. A new playing report resumes them; so does completion
of a buffered native seek when previously observed playback is still unpaused
and ready to continue. A paused or initial seek does not start an interval.
A `play` event
still has its established meaning: an accepted playback request, which can
precede actual playback. The new counters do not change that event or watched
coverage. They use a monotonic clock and elapsed seconds, independent of speed:
ten seconds of playback at 2× contributes ten seconds here, although it may
cover twenty media seconds. Hidden and unfocused intervals can overlap; do not
add them to obtain a total time away.

Volume changes are coalesced in memory, including per-channel mute changes.
These events describe observed state differences, not necessarily participant
adjustments: learning the channel state when the graph initializes can produce
a `volumechange` event too.
YouTube audio state is sampled through the player's existing 250 ms poll and
at playback saves; no additional polling loop is added. Changes that occur
entirely between samples can be missed. Presentation events are observed when
the containing page receives the relevant native event; YouTube's cross-origin
iframe can hide its internal fullscreen or picture-in-picture transitions.

Only the first 50 events of each new kind (`volumechange`, `fullscreenchange`,
`enterpictureinpicture`, `leavepictureinpicture`) are retained in the player's
log. Later observations increment the corresponding fixed-category entry in
`mediaStateEventsDropped`. This is an early-event sample, not a random sample,
and the existing transport-event history keeps its existing retention policy.
The cap and drop counts continue across a matching restored record.

None of these observations add host saves, periodic writes, or a teardown
save. The next existing play/pause/seek/speed/end/removal save carries pending
events and current counters. A pending volume gesture is included when that
save occurs, even before its quiet period ends. State changes after the last
save can be lost when a paused player disappears, because paused removal does
not already produce a playback save. Valid matching restored records preserve
their totals, but downtime between mounts is never counted. A backend reload
for the same source stops the current interval and retains prior totals; a
different source starts its own measurement.
Older records that lack these totals contain unmeasured prior history; adding
the fields later does not reconstruct that history as visible or focused time.

These fields do not establish audibility, viewing, attention, or whether a
respondent is a bot. They cannot establish device/system volume, working
speakers, actual sound reaching the participant, or every Web Audio condition.
A visible page may be occluded, scrolled away, or showing audio-only content;
picture-in-picture can remain visible while its page is hidden. Muted playback
with captions and work in another window can be legitimate. No automatic gate
or exclusion is added. `audibleVisibleSeconds` is deferred until its coverage
semantics are settled with [#719](https://github.com/talkbench/stagebook/issues/719)
and [#760](https://github.com/talkbench/stagebook/issues/760).

## Timeline

A form input for marking ranges (intervals) or points (moments) on a media player's timeline. Like a slider saves a number or a radio group saves a choice, the timeline saves a list of time-stamped selections. Use it for annotation and coding tasks — e.g., "mark every segment where Speaker A interrupts Speaker B" or "mark each time the participant nods."

The timeline links to a sibling `mediaPlayer` element by name via the `source` field. It is always a consumer: it reads playback state and sends transport actions through the player, so the player's playback mode and window apply. With `playback: manual`, `Space` plays or pauses and can replay at the clip's end. With `playback: once` and explicit `autoplay: false`, focused timeline `Space` can request the initial start when the player is ready. Once playback starts, transport actions are unavailable, while annotation input remains available. Default once playback still starts automatically or through the player's fallback button.

```yaml
- type: mediaPlayer
  name: coding_video
  file: shared/interview.mp4
  controls:
    playPause: true
    seek: true

- type: timeline
  source: coding_video # links to the player above by name
  name: interruptions
  selectionType: range # "range" or "point"
  multiSelect: true # allow multiple selections
```

### Player windows

When the source `mediaPlayer` has `startAt` and/or `stopAt`, the timeline covers only that window: the track spans `[startAt, stopAt]`, and participants can't seek, mark or drag outside it. Times are still **media time** — seconds from the start of the file — in the ruler, the saved data and the player's clock, so marks join directly to the recording. Set `allowScrubOutsideBounds: true` on the player to show and mark the whole file instead.

```yaml
- type: mediaPlayer
  name: clip
  file: shared/long_recording.mp4
  startAt: 60
  stopAt: 90
  controls:
    playPause: true
    seek: true

- type: timeline
  source: clip # track spans 1:00–1:30; marks save as 60–90
  name: nods
  selectionType: point
  multiSelect: true
```

### Range mode vs point mode

**Range mode** (`selectionType: range`) — for marking intervals with a start and end time. Participants click-and-drag on the waveform to create a range.

**Point mode** (`selectionType: point`) — for marking individual moments. Participants click on the waveform to place a point marker.

### Selection scope

By default (`selectionScope: all`), selections span all audio channels. In `track` mode, each selection belongs to the specific speaker track the participant clicks on — two speakers can have overlapping time ranges across tracks, but not within the same track.

```yaml
- type: timeline
  source: coding_video
  name: assertions
  selectionType: range
  selectionScope: track # selections are per-speaker
  multiSelect: true
  trackLabels: # custom labels for the track gutter
    - "Interviewer"
    - "Participant"
```

For **ordinary media**, `trackLabels` controls the row labels; omitted labels fall back to “Track 0”, “Track 1”, etc.

For **group recordings**, the platform supplies the recording's participant mapping and browser calibration. Stagebook displays one row per participant, sorted by study position. The platform can supply neutral speaker labels; otherwise the labels are “Track 1…N”. `trackLabels` is ignored, and study positions are not revealed in the default labels. A breakout room containing positions 0 and 5 has two rows; the second row belongs to position 5.

Group recordings must use the new participant-only audio layout. Legacy recordings containing extra mix channels need to be re-composed. If the platform supplies invalid mapping/calibration, the player and Timeline show an error and no annotations can be saved. Playback mixes all participants into both ears; muting a row removes only that participant.

### Use case examples

| `selectionType` | `multiSelect` | `selectionScope` | Use case                                                   |
| --------------- | ------------- | ---------------- | ---------------------------------------------------------- |
| `range`         | `false`       | `all`            | "Select when the story starts and ends"                    |
| `range`         | `true`        | `all`            | "Mark every pause longer than 3 seconds"                   |
| `range`         | `true`        | `track`          | "Mark every segment where each speaker makes an assertion" |
| `point`         | `false`       | `all`            | "Mark the moment the participant changes their mind"       |
| `point`         | `true`        | `all`            | "Mark each time someone laughs"                            |
| `point`         | `true`        | `track`          | "Mark each time each speaker nods"                         |

### Options

| Field            | Type                   | Default  | Description                                                                                 |
| ---------------- | ---------------------- | -------- | ------------------------------------------------------------------------------------------- |
| `source`         | string                 | required | `name` of a sibling `mediaPlayer` element to link to                                        |
| `name`           | string                 | required | Storage key for saved selections                                                            |
| `selectionType`  | `"range"` or `"point"` | required | Whether participants mark intervals or moments                                              |
| `selectionScope` | `"all"` or `"track"`   | `"all"`  | Whether selections span all tracks or belong to a specific speaker track                    |
| `multiSelect`    | boolean                | `false`  | Allow multiple selections. When `false`, creating a new selection replaces the previous one |
| `showWaveform`   | boolean                | `true`   | Show the audio waveform visualization (fills in as the clip plays)                          |
| `trackLabels`    | string[]               | —        | Ordinary-media row labels; ignored for mapped group recordings                              |

### Mouse interactions

**Range mode:**

| Gesture                       | Action                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| Click on empty space          | Create a 1-second range starting there                                                  |
| Click-and-drag on empty space | Create a new range (clamped to free space — ranges cannot overlap within a track/scope) |
| Click on an existing range    | Select it (shows handles)                                                               |
| Drag a handle                 | Adjust the range boundary (clamped so ranges cannot overlap or invert)                  |
| Click outside all ranges      | Deselect                                                                                |

**Point mode:**

| Gesture                    | Action                                     |
| -------------------------- | ------------------------------------------ |
| Click on empty space       | Place a new point (the playhead stays put) |
| Click on an existing point | Select it                                  |
| Drag a selected point      | Reposition it                              |

In both selection modes, click or drag the time ruler (or drag the playhead) to seek when the source player allows seeking. These gestures are disabled for `playback: once`.

### Keyboard shortcuts

These keys work while the timeline has focus (click it or Tab to it). For `playback: once`, playhead seek/step shortcuts are disabled. `Space` is available only for the initial start with explicit `autoplay: false`, while the player is ready and no start request is pending. The help shows only currently available shortcuts. Annotation shortcuts, including `Enter`, still work. Editing a selected annotation changes its saved time without seeking the video in once mode.

**Nothing selected:**

| Key                | Action                                                         |
| ------------------ | -------------------------------------------------------------- |
| `Space`            | Manual mode: play / pause; participant-started once mode: initial start only |
| `Left` / `Right`   | Move the playhead +-1 second                                   |
| `,` / `.`          | Move the playhead +-1 frame (~0.033s)                          |
| `Enter`            | Point mode: place a point at the playhead                      |
| Hold `Enter`       | Range mode: mark a range from press to release                 |
| `[` / `]`          | Select the previous / next annotation (the playhead stays put) |
| `Ctrl+Z` / `Cmd+Z` | Undo last action                                               |

A mark made with `Enter` isn't selected, so the arrow keys keep moving the playhead while you mark in real time when seeking is allowed. To adjust a mark, select it with `[` / `]` or a click. Marks made by clicking or dragging are selected, so the keys below apply to them right away.

**Range mode (handle active):**

| Key                    | Action                                                          |
| ---------------------- | --------------------------------------------------------------- |
| `Left` / `Right`       | Adjust active handle +-1 second (video seeks to show the frame only when seeking is allowed) |
| `,` / `.`              | Adjust active handle +-1 frame (~0.033s)                        |
| `Tab`                  | Switch active handle (start / end)                              |
| `Delete` / `Backspace` | Remove the selected range                                       |
| `Ctrl+Z` / `Cmd+Z`     | Undo last action                                                |
| `Escape`               | Deselect                                                        |

**Point mode (point selected):**

| Key                    | Action                    |
| ---------------------- | ------------------------- |
| `Left` / `Right`       | Reposition +-1 second     |
| `,` / `.`              | Reposition +-1 frame      |
| `Delete` / `Backspace` | Remove the selected point |
| `Ctrl+Z` / `Cmd+Z`     | Undo last action          |
| `Escape`               | Deselect                  |

### Zoom and minimap

The footer bar contains `[+]` and `[-]` buttons for zooming in and out. When zoomed in:

- A **minimap** appears above the time ruler showing a compressed overview of the full duration. Click the minimap to pan, or drag the viewport rectangle.
- The viewport **auto-scrolls** during playback when the playhead reaches 90% of the visible area.
- A **seek or scrub** (via the media player's controls or clicking the timeline) snaps the viewport so the playhead is ~25% from the left edge.

The footer also shows a selection summary (count when nothing is active, time readout when a selection is focused) and a `[?]` help button that opens a keyboard shortcut reference.

### Waveform

The waveform tracks fill in progressively as the participant plays the clip — empty at first, fully drawn after one complete playthrough. This uses the Web Audio API's AnalyserNode and requires no pre-processing or extra files.

If the media file has multiple audio channels (e.g., per-speaker audio from a group video composition), each channel is displayed as a separate track. Mono or stereo files show a single track.

While the waveform is captured, the tracks shown play mixed together in both ears, each at an equal share, and muting a track silences only that track. A speaker recorded on one channel is heard in both ears, and stereo media plays as mono.

**CORS requirement:** The media must be served with proper CORS headers (`Access-Control-Allow-Origin`). Without them, the waveform tracks render as flat lines (the browser silently taints the audio stream). Same-origin media is unaffected. If this happens, a console warning appears after 5 seconds of playback.

### Saved data

Saved under `timeline_<name>`. The value is always a chronologically sorted array — even when `multiSelect: false` (the array has at most one item). Times are seconds from the start of the media file, even when the player shows a `startAt`/`stopAt` window.

**Group recordings:** per-track selections use `position` instead of `track`. For example, a point on the second row of a room containing positions 0 and 5 saves `[{ "time": 12.5, "position": 5 }]`. Range selections use the same identity field. Selections spanning all tracks have neither field. The `track` examples below apply to ordinary media.

**Range mode, `selectionScope: "all"`:**

```json
[
  { "start": 12.5, "end": 18.3 },
  { "start": 45.0, "end": 52.1 }
]
```

**Range mode, `selectionScope: "track"`:**

```json
[
  { "track": 0, "start": 12.5, "end": 18.3 },
  { "track": 1, "start": 14.0, "end": 20.5 }
]
```

**Point mode, `selectionScope: "all"`:**

```json
[{ "time": 8.2 }, { "time": 31.0 }, { "time": 55.7 }]
```

**Point mode, `selectionScope: "track"`:**

```json
[
  { "track": 0, "time": 8.2 },
  { "track": 1, "time": 15.4 }
]
```

Selections are saved on each user action (creating, adjusting, deleting, or undoing). Keyboard adjustments (holding arrow keys) are debounced — the save fires ~500ms after the last keypress. Handle drags save once on release, not on every pixel of motion.

Saved selections are **restored on reload** — if a participant refreshes mid-stage, their existing marks reappear.

## Survey instruments

> **Breaking change ([#669](https://github.com/talkbench/stagebook/issues/669)).** The host-rendered `type: survey` element (deprecated in #250) has been removed. A literal `type: survey` — written in source or produced by a filled template — now fails validation with a pointer to this section, `survey` is no longer a reference source, and the host API has no `renderSurvey` slot. Studies pinned to earlier Stagebook releases keep working as they are; nothing about their stored data needs migrating.

A survey instrument is authored as prompt elements — one `.prompt.md` per item — packaged as a module template and pulled in with `imports:`. Stagebook renders the items itself, so the same instrument renders identically on every host, and each answer is an ordinary prompt response.

```yaml
# modules/tipi.stagebook.yaml — the reusable instrument
templates:
  - name: tipi_questions
    contentType: elements
    content:
      - type: prompt
        name: ${prefix}_extraverted
        file: tipi_extraverted.prompt.md
      - type: prompt
        name: ${prefix}_critical
        file: tipi_critical.prompt.md
```

```yaml
# study.stagebook.yaml — the consumer
imports:
  - ./modules/tipi.stagebook.yaml

introSequences:
  - name: onboarding
    introSteps:
      - name: Personality
        elements:
          - template: tipi_questions
            fields:
              prefix: pre_TIPI
          - type: submitButton # a prompt module does not advance the step by itself
```

Answers are referenced per item — `self.prompt.pre_TIPI_extraverted`. Invoke the template again with a different `prefix:` to re-administer the instrument later (see [the `prefix:` convention](templates.md#the-prefix-convention-for-reusable-modules)). Composite scores computed across several items belong to [#299](https://github.com/talkbench/stagebook/issues/299); until that lands, compute scores in analysis rather than in the treatment file.

**Migrating from `type: survey`:**

| Before (removed)                                             | After                                                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `- type: survey` + `surveyName: TIPI` + `name: pre_TIPI`     | `- template: tipi_questions` + `fields: { prefix: pre_TIPI }`, followed by `- type: submitButton` |
| `self.survey.pre_TIPI.responses.q1`                          | `self.prompt.pre_TIPI_q1`                                                                         |
| `self.survey.pre_TIPI.result.<score>` (computed by the host) | Per-item prompt references today; composite scores are #299                                       |
| Host implements `renderSurvey`                               | Nothing — Stagebook renders prompts                                                               |

The [annotated walkthrough](../../examples/annotated-walkthrough/README.md) demonstrates the pattern (`modules/personality.stagebook.yaml`) and is validated in CI.

## Qualtrics

Embeds an external Qualtrics survey in an iframe. When the participant reaches Qualtrics' standard end-of-survey screen, Stagebook receives Qualtrics' completion signal and **auto-submits the stage for that participant** — exactly like a submit button (in a multi-participant stage it marks that one participant done; the stage advances once everyone has submitted or the timer expires). The survey must therefore end on that standard screen, or the submission never fires.

```yaml
- type: qualtrics
  name: exit
  url: https://upenn.qualtrics.com/jfe/form/SV_xxx
  urlParams:
    - key: condition
      value: topicA
    - key: role
      reference: self.entryUrl.params.role # resolved per-participant
```

`url` must be an `http(s)://` URL (other schemes are rejected by validation).

**Completion metadata.** On completion, the named element above writes
`qualtrics_exit` with `surveyURL`, `surveyId`, and `sessionId`, plus the current
`step` and `stageTimeElapsed`. For example, `self.qualtrics.exit.sessionId`
resolves after the completion signal. If `name` is omitted, the progress label
is used. Full survey responses and scores depend on the host's Qualtrics data
integration; Stagebook's completion record does not supply them.

**Linking responses back to the participant.** Stagebook automatically appends two query parameters to the survey URL:

- `stableParticipantId` — the anonymized, release-safe participant id (sourced from `attributes.stableParticipantId`, **not** the internal `playerId`). Appended in every phase whenever it is available.
- `sampleId` — the per-assignment data-row id. Only exists from the game phase onward, so it is omitted during intro stages.

To join Qualtrics responses to your Stagebook data, add embedded-data fields named exactly `stableParticipantId` and `sampleId` in your Qualtrics survey flow. If `stableParticipantId` is unavailable when the stage renders, Stagebook logs a warning — the survey still loads, but its response can't be linked back to the participant.

**Custom URL parameters.** Each `urlParams` entry has a `key` and either a literal `value` or a `reference` string (not both). The position selector in the reference (`self`, `0`, etc.) chooses which participant to read from. (`urlParams.<key>` as a _reference source_ was renamed to `entryUrl.params.<key>` in [#246](conditions.md#url-parameters); the `urlParams:` element field here, which sets _outgoing_ query parameters, is unchanged.)

> **Privacy.** Forwarding a raw recruitment id (e.g. `PROLIFIC_PID`) sends identifying data to the external survey. Prefer the auto-appended anonymized `stableParticipantId`; only forward a raw id when platform-side reconciliation genuinely requires it, and treat the survey export as identifiable data if you do.

## Tracked Link

An instrumented external link that records click/blur/focus events and time spent away.

```yaml
- type: trackedLink
  name: signup_link
  url: https://example.org/form
  displayText: Complete the bonus signup form
  urlParams:
    - key: participant
      reference: self.attributes.stableParticipantId
    - key: source
      value: deliberation_lab
```

By default a short helper line appears below the link reminding participants the
link opens in a new tab. Override it with `helperText` to give task-specific
guidance, or set it to an empty string to hide the helper entirely:

```yaml
- type: trackedLink
  name: signup_link
  url: https://example.org/form
  displayText: Complete the bonus signup form
  helperText: "You'll need about 5 minutes. Return here when you're done."
```

| Field         | Type   | Required | Description                                                                                                                               |
| ------------- | ------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | string | yes      | Storage key for the tracking record                                                                                                       |
| `url`         | string | yes      | Destination URL. Must be an `http(s)://` URL (other schemes are rejected by validation).                                                  |
| `displayText` | string | yes      | Visible link text                                                                                                                         |
| `helperText`  | string | no       | Text shown below the link. Defaults to "Link opens in a new tab. Return to this tab to complete the study." Pass an empty string to hide. |
| `urlParams`   | list   | no       | Query parameters appended to the URL (see Qualtrics example)                                                                              |

## Shared Notepad (via `shared: true` prompt)

A collaborative text editor where multiple participants edit a single saved value. Use a `prompt` element with `shared: true` and an `openResponse` prompt file:

```yaml
- type: prompt
  name: group_notes
  file: prompts/group_notes.prompt.md
  shared: true
```

Where `prompts/group_notes.prompt.md` is a minimal openResponse file:

```markdown
---
type: openResponse
---

# Group notes

(Optional framing for the notepad goes in the body.)

---

> Start typing your group's notes here
```

Placeholder text (the `> ` line) works exactly as in a non-shared open response: it appears as grey hint text inside the editor and disappears once anyone types. It is a hint only — it is never seeded into the shared document as starting text and is never part of the saved value.

The host platform implements the collaborative semantics via the `renderSharedNotepad` context slot. The standalone `sharedNotepad` element type was removed in #250; shared prompts are the single path now.

On hosts implementing the shared-edit callbacks, `shared.prompt.group_notes`
updates during the stage: after 2 seconds without local typing, after at most
5 seconds of continuous local typing, or when a participant leaves a field with
an uncommitted local edit. The snapshot contains the latest merged text, and
late merges after a commit trigger a correction within the same cadence. This
lets conditions and displays read the group's answer during its own stage.
The host still takes a final snapshot when the stage ends. An automatic cutoff
can discard an uncommitted tail, just as for solo open responses.

## Time fields and reference frames

Several element fields are measured in seconds, but they don't all share the same reference frame. Knowing which frame a field uses matters when you mix them — most often when a `mediaPlayer` is timed against the stage clock.

### Stage-relative time

Measured in seconds from when the **stage** started. (All fields below are top-level keys on their element type — the Element column says where each lives.)

| Field         | Element     | Says                                          |
| ------------- | ----------- | --------------------------------------------- |
| `displayTime` | any element | Show after this many seconds into the stage   |
| `hideTime`    | any element | Hide after this many seconds into the stage   |
| `startTime`   | `timer`     | When the timer's progress bar starts counting |
| `endTime`     | `timer`     | When the timer's progress bar reaches 100%    |
| `duration`    | stage       | How long the stage lasts                      |

### Media-relative time

Measured in seconds from the beginning of the **media file**.

| Field                  | Element               | Says                                                                       |
| ---------------------- | --------------------- | -------------------------------------------------------------------------- |
| `startAt`              | `mediaPlayer`         | Position in the clip where playback begins                                 |
| `stopAt`               | `mediaPlayer`         | Position in the clip where playback pauses                                 |
| `time`, `start`, `end` | `timeline` saved data | Marked moments and intervals, including inside a `startAt`/`stopAt` window |

### Durations (no frame)

Lengths of intervals, not points in time — they have no reference frame.

| Field               | Element       | Says                                        |
| ------------------- | ------------- | ------------------------------------------- |
| `stepDuration`      | `mediaPlayer` | How much each "step" key advances           |
| `warnTimeRemaining` | `timer`       | Seconds-from-end at which the bar turns red |

(`stage.duration` doubles as a duration but is listed in the stage-relative table since it also bounds the stage clock.)

### Bridging the two frames: `syncToStageTime`

For native audio/video, when `mediaPlayer.syncToStageTime: true` is set, the player performs a one-time seek on mount: the clip is positioned at `startAt + (current stage elapsed time)` so that, if the participant lets the clip play through, a stage-second corresponds to a media-second from that moment forward. There's no continuous re-sync after mount — if the clip waits to start, pauses or buffers, the alignment drifts. `autoplay: true` requests a start after that positioning; `false` waits for participant input. Omitting it preserves the effective manual mode's default of `false`. The schema enforces that `controls` cannot be set when `syncToStageTime: true`, since participant scrubbing would also break alignment.

### Combining frames on one element

A `mediaPlayer` element using both frames at once:

```yaml
- type: mediaPlayer
  file: https://example.com/clip.mp4
  displayTime: 5 # stage time: appear 5s into the stage
  hideTime: 60 # stage time: hide 55s later
  startAt: 30 # media time: begin playback 30s into the clip
  stopAt: 90 # media time: pause 60s of clip later
```

Reading top to bottom: the player appears 5s after the stage begins and hides 55s of stage time later. While visible, the clip plays from media-time 30s toward media-time 90s — that's 60 seconds of clip targeted in only 55 seconds of stage time, so the element hides before `stopAt` is reached. Widening the visibility window (e.g. `hideTime: 65`) lets the clip reach `stopAt`. Setting `syncToStageTime: true` and `autoplay: true` instead would have the clip mount at media-time `(stage elapsed at mount) + 30 = 35` and request playback through to media-time 90 as the element hides at stage-time 60 — provided playback starts promptly and runs uninterrupted.

## Timing and Visibility Examples

Show a submit button after 10 seconds:

```yaml
- type: submitButton
  buttonText: Continue
  displayTime: 10
```

Show wrap-up instructions in the last minute:

```yaml
- type: prompt
  file: game/wrapup.prompt.md
  displayTime: 540 # 9 minutes into a 10-minute stage
```

Show an element only to position 0, only after a condition is met:

```yaml
- type: prompt
  file: game/leader_instructions.prompt.md
  showToPositions: [0]
  conditions:
    - reference: self.prompt.readiness_check
      comparator: exists
```
