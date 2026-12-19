import { expect, test } from "vitest";
import { fillTemplates } from "./fillTemplates.js";
import { ExpansionSourceMap } from "./sourceMap.js";

test("source tracking preserves expansion and follows Cartesian products, lists and object fields", () => {
  const templates = [
    {
      name: "pair",
      content: [
        { name: "${label}", settings: "${settings}" },
        { name: "constant" },
      ],
    },
  ];
  const broadcast = {
    d0: [{ label: "one" }, { label: "two" }],
    d1: [{ settings: { duration: 1 } }, { settings: { duration: 2 } }],
  };
  const obj = [{ template: "pair", broadcast }, { name: "next" }];
  const sourceMap = new ExpansionSourceMap();
  const tracked = fillTemplates({ obj, templates, sourceMap });
  expect(tracked).toEqual(fillTemplates({ obj, templates }));
  expect(sourceMap.resolve([4, "name"]).path).toEqual([
    0,
    "broadcast",
    "d0",
    1,
    "label",
  ]);
  expect(sourceMap.resolve([4, "settings", "duration"]).path).toEqual([
    0,
    "broadcast",
    "d1",
    0,
    "settings",
    "duration",
  ]);
  expect(sourceMap.resolve([7, "name"]).path).toEqual([
    "templates",
    0,
    "content",
    1,
    "name",
  ]);
  expect(sourceMap.resolve([8, "name"]).path).toEqual([1, "name"]);
});

test("tracks the last supplier in chained field and broadcast substitutions", () => {
  const templates = [
    { name: "stage", content: { duration: "${a}", settings: "${object}" } },
  ];
  const fields = {
    a: "${b}",
    b: "broken",
    object: { nested: "${value}" },
    value: { count: "invalid" },
  };
  const obj = [
    { template: "stage", fields },
    { template: "stage", broadcast: { d0: [fields] } },
  ];
  const sourceMap = new ExpansionSourceMap();
  const expanded = fillTemplates({
    obj,
    templates,
    sourceMap,
  });
  const stage = {
    duration: "broken",
    settings: { nested: { count: "invalid" } },
  };
  expect(expanded.result).toEqual([stage, stage]);
  for (const [i, prefix] of [
    [0, "fields"],
    [1, "broadcast", "d0", 0],
  ].entries()) {
    expect(sourceMap.resolve([i, "duration"]).path).toEqual([...prefix, "b"]);
    expect(sourceMap.resolve([i, "settings", "nested", "count"]).path).toEqual([
      ...prefix,
      "value",
      "count",
    ]);
  }
});
