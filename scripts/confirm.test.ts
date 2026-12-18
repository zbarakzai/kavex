import { test, expect, mock } from "bun:test";

const node: any = new Proxy({}, { get: () => () => node });
let props: any;
const ran: [string, unknown][] = [];
mock.module("gpui-kit", () => ({ View: class {}, div: () => node, svg: () => node, image: () => node }));
mock.module("gpui-base", () => ({ h_flex: () => node, v_flex: () => node }));
mock.module("herdr", () => ({
  run: (name: string, args: unknown) => { ran.push([name, args]); },
  props: () => props,
  closeOverlay: () => {},
  theme: () => ({}),
}));
const { default: Confirm } = await import("../defaults/mods/confirm/main.js");

test("the confirm dialog runs its cancel when it closes without Confirm, and only then", () => {
  props = { overlay: "o1", command: { name: "x.do", args: { id: 1 } }, cancel: { name: "x.cancel" } };
  const confirmed = new Confirm();
  confirmed.yes();
  confirmed.close();
  expect(ran).toEqual([["x.do", { id: 1 }]]);
  new Confirm().close();
  expect(ran.at(-1)).toEqual(["x.cancel", {}]);
  props = { overlay: "o2", command: { name: "x.do" } };
  new Confirm().close();
  expect(ran).toHaveLength(2);
});
