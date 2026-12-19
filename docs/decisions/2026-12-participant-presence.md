# Live presence and named game-stage measurements

Accepted for implementation in [#860](https://github.com/talkbench/stagebook/issues/860)
and [#862](https://github.com/talkbench/stagebook/issues/862). Session `m8q4vx`.

Researchers need to know both how long someone has been gone **right now**
and how much of a particular stage they missed **in total**. Both views use
the same connection, visibility and focus observations. Stagebook defines the
references and their meaning. The host observes, times and exports them
([Runner #1375](https://github.com/talkbench/runner/issues/1375)).

## Two clocks

Use `<position>.presence.<field>` for the current state and uninterrupted
streak, and `<position>.stage.<name>.<field>` for measurements within one
game stage, including solo stages. Use the explicit stage name, unique in
the expanded treatment. A discussion has its own name and record.

Stage time runs from the server's stage start to the current snapshot while
running, then freezes at the server's stage end. Every assigned seat has
the same `durationSeconds`, even on early termination. Exclude gaps between
stages. The configured time limit is only a limit.

If Alice clicks a button named `finish` at 40 seconds and the group stage
ends at 90 seconds, `self.submitButton.finish.time` records about 40 for
Alice and `self.stage.briefing.durationSeconds` freezes at 90 for everyone.
Keep observing Alice through the 50 seconds of waiting. If she stays
connected, visible and focused throughout the stage, her active fraction
is 1. If she hides the tab for the entire wait, it is 40/90. This measures
foreground presence across the group stage, including waiting. A study
interested in speed of completion should use [button timing](../researcher/conditions.md#submit-button-timing).
A timeout or forced advance need not produce a button click.

## Fields

| Signal | Live `presence` | Cumulative `stage.<name>` |
| --- | --- | --- |
| Stage clock | — | `durationSeconds` |
| Server connection | `connected`, `disconnectedSeconds` | `connectedSeconds`, `disconnectedSeconds`, `disconnectedCount`, `longestDisconnectedSeconds`, `disconnectedAtEndSeconds` |
| Hidden page | `hidden`, `hiddenSeconds` | `hiddenSeconds`, `hiddenCount` |
| Visible page without focus | `unfocused`, `unfocusedSeconds` | `unfocusedSeconds`, `blurCount` |
| Combined | `active`, `activeSeconds`, `inactiveSeconds` | `activeSeconds`, `inactiveSeconds`, `activeFraction` |

The four live state fields are booleans. Durations are finite nonnegative
seconds, counts are nonnegative integers and fractions range from 0 to 1.
Use the shared page-state helpers from [#848](https://github.com/talkbench/stagebook/pull/848).
Measure state transitions independently of any threshold for saving episode
details. Count each stretch intersecting a stage once, including one in
progress at entry. Clip all stage durations, including longest and terminal
stretches, to the stage. `disconnectedAtEndSeconds` is final only and is zero
if connected at the end.

Active means connected, visible and focused. This says nothing about
attention, idle warnings, rendering, call membership or equipment. Inactive
time is the union of known disconnection, hidden and visible-but-unfocused
time. A direct change from hidden to disconnected continues the inactive
streak. Never double count overlapping reasons. A known false state gives
zero for its current streak. Reconnection resets the live disconnection
clock and preserves accumulated stage totals.

With complete coverage, active plus inactive seconds equal stage duration.
Divide active seconds by elapsed stage duration for `activeFraction`. Return
`Missing` at zero duration. Preserve unknown intervals separately in the
export. When a gap makes an exact value unknowable, return `Missing` for
that value, including a fraction or streak affected by the gap. Do not
bridge an unknown gap by assuming the prior state continued.

Disconnection establishes inactivity even when browser state is unknown.
A seat disconnected for an entire 90-second stage has 0 connected and
active seconds, 90 inactive seconds and an active fraction of 0. Hidden and
unfocused time are unknown. A skipped or unreached stage has no record.
An early submission alone never implies a skipped stage.

## Conditions and host contract

For a participant who disconnected 50 seconds before briefing ended, this
element condition becomes true 10 seconds into negotiation.

```yaml
conditions:
  reference: 1.presence.disconnectedSeconds
  comparator: isAtLeast
  value: 60
```

If they reconnect 20 seconds into negotiation, the two stage totals are
50 and 20. The live value returns to zero. Hosts must refresh a consistent
snapshot and trigger reevaluation as time passes. Test 59 and 60 seconds
without another connection event.

Use frozen measurements for exclusion. For example, this rule excludes a
group if any assigned participant was active for less than half of briefing.

```yaml
groupExclusionCriteria:
  gameEnd:
    any:
      reference: everyone.stage.briefing.activeFraction
      comparator: isBelow
      value: 0.5
```

- Follow [typed host references](2026-10-host-reference-schemas.md) and
  [missing-answer semantics](2026-10-missing-answers-in-conditions.md).
  Support dotted and structured forms, `self`, numeric seats and `everyone`.
  Retain disconnected seats in roster order. Reject `shared`. Preserve
  existing exclusion position restrictions and disallow live values in
  `gameEnd` and `batchClose`. Finalize stage records before evaluating them.
- Reject unknown and future stages per expanded treatment. Allow same-stage
  element reads. Check stage entry gates against values available at entry,
  preserving satisfiable alternatives and absence checks. The existing reference walker
  rejects live presence in game-stage gates. Keep it available to element
  and discussion conditions.
- A ready snapshot distinguishes missing data from loading. Keep raw
  histories private. Expose only authorized summaries to clients. The host
  confirms consequential actions. A named discussion's `discussionFailed`
  records a separate outcome. Neither signal sets or implies the other.

## Deferred

Revisit game-wide aggregates when a study needs cumulative time across
separate episodes, such as three 20-second outages separated by returns.
The live clock resets on each return. A future game denominator would need
an explicit rule for inter-stage gaps. No game source or new
[missing-participant policy](https://github.com/talkbench/stagebook/issues/864)
is added here. Publish researcher examples and the host integration guide
with the implementation.
