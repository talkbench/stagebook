import { z } from "zod";

// Missing observations are omitted. Hosts supply snapshots, never event logs.
const seconds = z.number().finite().nonnegative();
const count = z.number().int().nonnegative();
const durations = {
  disconnectedSeconds: seconds,
  hiddenSeconds: seconds,
  unfocusedSeconds: seconds,
  activeSeconds: seconds,
  inactiveSeconds: seconds,
};

export const presenceRecordSchema = z
  .strictObject({
    connected: z.boolean(),
    hidden: z.boolean(),
    unfocused: z.boolean(),
    active: z.boolean(),
    ...durations,
  })
  .partial();
export type PresenceRecord = z.infer<typeof presenceRecordSchema>;

export const stageMetricsSchema = z
  .strictObject({
    ...durations,
    durationSeconds: seconds,
    connectedSeconds: seconds,
    longestDisconnectedSeconds: seconds,
    disconnectedAtEndSeconds: seconds,
    disconnectedCount: count,
    hiddenCount: count,
    blurCount: count,
    activeFraction: z.number().min(0).max(1),
  })
  .partial();
export type StageMetrics = z.infer<typeof stageMetricsSchema>;

// At the group start no time has elapsed. The fraction and terminal stretch
// are absent. Counts depend on the initial state, so leave them unconstrained.
export const stageEntryMetrics: StageMetrics = {
  durationSeconds: 0,
  connectedSeconds: 0,
  disconnectedSeconds: 0,
  longestDisconnectedSeconds: 0,
  hiddenSeconds: 0,
  unfocusedSeconds: 0,
  activeSeconds: 0,
  inactiveSeconds: 0,
};
