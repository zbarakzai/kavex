import { test, expect } from "bun:test";
import { fitRow } from "../defaults/mods/agents/fit.js";
import { SIDEBAR_MIN, SIDEBAR_RAIL, snapTarget } from "../defaults/mods/workspace-chrome/snap.js";

// The shipped sidebar is 272px: a row gets 248 after the sidebar's padding and the scrollbar's room.
const DEFAULT = 248;
const row = (over: object = {}) => ({ name: "Claude Code", number: 6, machine: null, kids: 0, percent: "55%", time: "1d", loud: null, open: null, hovered: false, pin: "Pin", ...over });

test("a wide row shows everything", () => {
  expect(fitRow(320, row({ loud: "Needs you" }))).toEqual({ percent: true, time: true });
  expect(fitRow(Infinity, row({ loud: "Needs you", kids: 4 }))).toEqual({ percent: true, time: true });
});

test("rows at the default width are as designed", () => {
  expect(fitRow(DEFAULT, row())).toEqual({ percent: true, time: true });
  expect(fitRow(DEFAULT, row({ name: "Codex", number: 4, percent: "41%", time: "5m", loud: "Needs you" }))).toEqual({ percent: true, time: true });
  expect(fitRow(DEFAULT, row({ number: 11, kids: 4, percent: "62%", time: "4h" }))).toEqual({ percent: true, time: true });
});

test("narrowing drops the percent first, then the time: the name shortens only after both", () => {
  expect(fitRow(190, row())).toEqual({ percent: false, time: true });
  expect(fitRow(170, row())).toEqual({ percent: false, time: false });
  expect(fitRow(60, row())).toEqual({ percent: false, time: false });
});

test("Needs you and Failed are always spelled out, so the numbers make room for them", () => {
  expect(fitRow(DEFAULT, row({ loud: "Needs you" }))).toEqual({ percent: false, time: true });
  expect(fitRow(DEFAULT, row({ loud: "Failed" }))).toEqual({ percent: false, time: true });
  expect(fitRow(DEFAULT, row({ name: "Codex", number: 4, loud: "Failed" }))).toEqual({ percent: true, time: true });
});

test("an opened status word takes room, and closing it gives the room back", () => {
  expect(fitRow(220, row({ open: "Working" }))).toEqual({ percent: false, time: false });
  expect(fitRow(220, row())).toEqual({ percent: true, time: true });
});

test("a hovered row shows its pin in place of the time and the status, and keeps its percent while it fits", () => {
  expect(fitRow(DEFAULT, row({ hovered: true }))).toEqual({ percent: true, time: false });
  expect(fitRow(200, row({ hovered: true }))).toEqual({ percent: false, time: false });
});

test("a remote machine's name and a sub-agent count need room as the name does", () => {
  expect(fitRow(DEFAULT, row({ machine: "build-box" }))).toEqual({ percent: false, time: true });
  expect(fitRow(DEFAULT, row({ kids: 12, loud: "Needs you" }))).toEqual({ percent: false, time: false });
});

test("a row with nothing extra to show drops nothing it doesn't have", () => {
  expect(fitRow(DEFAULT, row({ percent: null, time: null }))).toEqual({ percent: false, time: false });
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

test("at the minimum, a quiet row still shows how long ago it changed", () => {
  expect(fitRow(SIDEBAR_MIN - 24, row())).toEqual({ percent: false, time: true });
});
