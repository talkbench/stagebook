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
