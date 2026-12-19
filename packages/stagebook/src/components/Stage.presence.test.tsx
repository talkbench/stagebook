// @vitest-environment jsdom
import React, { act } from "react";
import { expect, test, vi } from "vitest";
import {
  StagebookProvider,
  type StagebookContext,
} from "./StagebookProvider.js";
import { Stage } from "./Stage.js";
import { createRoot } from "react-dom/client";

test("a fresh host snapshot shows a reminder at 60 seconds without a connection event", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const reminder = (
    <Stage
      stage={{
        name: "negotiation",
        duration: 120,
        elements: [
          {
            type: "submitButton",
            buttonText: "Check in",
            conditions: {
              reference: "1.presence.disconnectedSeconds",
              comparator: "isAtLeast",
              value: 60,
            },
          },
        ],
      }}
      onSubmit={vi.fn()}
    />
  );
  function render(disconnectedSeconds: number) {
    const value: StagebookContext = {
      get: (key, scope) =>
        key === "presence" && scope === "1"
          ? [{ connected: disconnectedSeconds === 0, disconnectedSeconds }]
          : [],
      save: vi.fn(),
      getElapsedTime: () => 10,
      submit: vi.fn(),
      getAssetURL: (path) => path,
      getTextContent: () => Promise.resolve(""),
      progressLabel: "game_1_negotiation",
      playerId: "p",
      position: 0,
      playerCount: 2,
      isSubmitted: false,
    };
    act(() =>
      root.render(
        <StagebookProvider value={value}>{reminder}</StagebookProvider>,
      ),
    );
  }
  try {
    render(59);
    expect(container.textContent).not.toContain("Check in");
    render(60);
    expect(container.textContent).toContain("Check in");
    render(0);
    expect(container.textContent).not.toContain("Check in");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
