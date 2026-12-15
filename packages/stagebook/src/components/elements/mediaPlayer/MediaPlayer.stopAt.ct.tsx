import { test, expect } from "@playwright/experimental-ct-react";
import { MockLoggedPlayer } from "../../testing/MockLoggedPlayer.js";
import type { VideoPlaybackRecord } from "../../../schemas/mediaPlayerRecord.js";

// 39 s of black video with a frame counter, generated with ffmpeg:
// -f lavfi -i color=size=160x90:rate=30:duration=39
// -vf "drawtext=text='%{n}':fontsize=32:fontcolor=white:x=10:y=20"
// -c:v libx264 -bf 0 -g 30 -movflags +faststart frame-counter.mp4
// Disable B-frames so the raw PTS and the edited playback timeline have
// the same origin. Linux WebKit exposes the former in frame callbacks.
for (const [rate, clicks] of [
  [1, 0],
  [0.5, 4],
  [2, 3],
] as const) {
  test(`HTML5 stops at the authored frame at ${rate}x (#760)`, async ({
    mount,
  }) => {
    test.setTimeout(25000);
    const component = await mount(
      <MockLoggedPlayer url="/frame-counter.mp4" startAt={33} stopAt={37} />,
    );
    const video = component.getByTestId("mediaPlayer-video");
    await expect
      .poll(() =>
        video.evaluate(
          (v: HTMLVideoElement) =>
            !v.seeking && v.readyState >= 2 && v.paused && v.currentTime === 33,
        ),
      )
      .toBe(true);
    for (let i = 0; i < clicks; i++)
      await component.getByTestId("mediaPlayer-speed").click();
    await expect(video).toHaveJSProperty("playbackRate", rate);
    await video.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      // Sample the stopped clock independently, before any corrective seek.
      const pause = v.pause.bind(v);
      v.pause = () => {
        pause();
        v.dataset.observedStop = String(v.currentTime);
      };
      let max = -1;
      const track: VideoFrameRequestCallback = (_, frame) => {
        max = Math.max(max, frame.mediaTime);
        v.dataset.maxFrame = String(max);
        v.requestVideoFrameCallback(track);
      };
      v.requestVideoFrameCallback(track);
    });
    await component.getByTestId("mediaPlayer-playPause").click();
    const log = component.getByTestId("save-log");
    await expect(log).toContainText('"type":"stopAt"', { timeout: 16000 });
    await expect(video).toHaveJSProperty("paused", true);
    await expect(video).toHaveJSProperty("seeking", false);
    const max = Number(await video.getAttribute("data-max-frame"));
    expect(max).toBeGreaterThan(36);
    expect(max).toBeLessThanOrEqual(37 + 1 / 30 + 0.001);
    expect(
      await video.evaluate((v: HTMLVideoElement) => v.currentTime),
    ).toBeCloseTo(37, 2);
    const saves = JSON.parse((await log.textContent())!) as {
      value: VideoPlaybackRecord;
    }[];
    const record = saves.at(-1)!.value;
    const observed = Number(await video.getAttribute("data-observed-stop"));
    expect(observed).toBeGreaterThanOrEqual(37 - 1 / 30);
    if (observed < 37) {
      expect(record.firstEnd?.presentedFrameTime).toBeGreaterThanOrEqual(37);
    }
    expect(record.events.filter((e) => e.type === "stopAt")).toEqual([
      expect.objectContaining({ videoTime: observed }),
    ]);
    expect(record.firstEnd?.videoTime).toBe(observed);
    expect(record.lastVideoTime).toBe(observed);
    expect(record.watchedRanges).toEqual([[expect.any(Number), observed]]);
    expect(record.watchedSeconds).toBeCloseTo(
      Math.min(observed, 37) - Math.max(33, record.watchedRanges[0][0]),
      6,
    );
    expect(record.watchedFraction).toBeLessThanOrEqual(1);
  });
}
