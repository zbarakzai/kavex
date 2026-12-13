import { test, expect } from "bun:test";
import { fitRow } from "../defaults/mods/agents/fit.js";
import { SIDEBAR_MIN, SIDEBAR_RAIL, snapTarget } from "../defaults/mods/workspace-chrome/snap.js";

// The shipped sidebar is 272px: a row gets 248 after the sidebar's padding and the scrollbar's room.
const DEFAULT = 248;
const row = (over: object = {}) => ({ machine: null, context: 55, time: "1d", word: null, ...over });

test("the percentage and age fit even at minimum sidebar width", () => {
  const normal = { percent: true, time: true };
  expect(fitRow(DEFAULT, row())).toEqual(normal);
  expect(fitRow(SIDEBAR_MIN - 24, row({ time: "14m", context: 100 }))).toEqual(normal);
  expect(fitRow(DEFAULT, row({ indent: 24, time: null }))).toEqual({ ...normal, time: false });
});

test("working rows use the space freed by the missing icon and its gap", () => {
  const nested = row({ time: "14m", context: 100, indent: 48 });
  expect(fitRow(160, nested)).toEqual({ percent: false, time: true });
  expect(fitRow(160, { ...nested, icon: false })).toEqual({ percent: true, time: true });
});

test("deeply nested rows keep urgent status words when the percent no longer fits", () => {
  const width = SIDEBAR_MIN - 24;
  const urgent = { time: "14m", context: 100, word: "Needs you" };
  expect(fitRow(width, row(urgent))).toEqual({ percent: true, time: false });
  expect(fitRow(width, row({ ...urgent, context: 55, indent: 24 }))).toEqual({ percent: true, time: false });
  expect(fitRow(width, row({ ...urgent, indent: 48 }))).toEqual({ percent: false, time: false });
  expect(fitRow(width, row({ ...urgent, context: null }))).toMatchObject({ percent: false, time: true });
});

test("status words and timers fit together even for a nested worker at the usual width", () => {
  for (const word of ["Needs you", "Failed", "Working", "Idle", "Done"]) {
    expect(fitRow(DEFAULT, row({ word, time: "23m", context: 100, indent: 24 }))).toEqual({ percent: true, time: true });
  }
});

test("remote rows leave room for the server icon and machine name", () => {
  const remote = row({ machine: "build-box" });
  expect(fitRow(DEFAULT, remote)).toEqual({ percent: true, time: true });
  expect(fitRow(SIDEBAR_MIN - 24, remote)).toEqual({ percent: true, time: true });
  expect(fitRow(SIDEBAR_MIN - 24, { ...remote, word: "Needs you" })).toEqual({ percent: false, time: false });
});

test("a pending dash and a measured zero both have space when present", () => {
  expect(fitRow(DEFAULT, row({ context: null, time: null }))).toEqual({ percent: false, time: false });
  expect(fitRow(DEFAULT, row({ context: "–" }))).toMatchObject({ percent: true });
  expect(fitRow(DEFAULT, row({ context: 0 }))).toMatchObject({ percent: true });
});

test("the sidebar is the rail or at least the minimum", () => {
  expect(snapTarget(SIDEBAR_RAIL)).toBeNull();
  expect(snapTarget(230)).toBeNull();
  expect(snapTarget(SIDEBAR_MIN)).toBeNull();
  expect(snapTarget(SIDEBAR_MIN - 10)).toBe(SIDEBAR_MIN);
  expect(snapTarget(44)).toBe(SIDEBAR_RAIL);
  expect(snapTarget(76)).toBe(SIDEBAR_RAIL);
  expect(snapTarget(undefined)).toBeNull();
});
