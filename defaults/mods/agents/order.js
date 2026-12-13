// Only the Agents list is rearranged. IDs survive renames, status changes and folds.
import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { shared, setShared, settings } from "herdr";

const ORDER = "agents.order";
const address = a => a.address;
const space = g => g.id;
const snapshot = groups => groups.filter(g => g.id !== "pinned").map(g => ({ id: g.id, agents: g.members.map(address) }));
const rowKey = r => r.agent ? `${r.group.id}/${r.agent.address}` : r.group.id;

// A stable sort keeps new arrivals in model order after the saved ones.
function arrange(items, ids, key) {
  const rank = new Map(ids.map((id, i) => [id, i]));
  items.sort((a, b) => (rank.get(key(a)) ?? ids.length) - (rank.get(key(b)) ?? ids.length));
}

export function manualOrder(groups, saved = shared(ORDER)) {
  if (!Array.isArray(saved)) return;
  const members = new Map(saved.map(g => [g.id, g.agents]));
  arrange(groups, ["pinned", ...members.keys()], space);
  for (const g of groups) {
    const ids = members.get(g.id);
    if (Array.isArray(ids)) arrange(g.members, ids, address);
  }
}

// Move to the target's position. Like Spaces, going down lands after it and going up before it.
function move(items, from, to) {
  const start = items.indexOf(from), end = items.indexOf(to);
  if (start < 0 || end < 0 || start === end) return false;
  items.splice(start, 1);
  items.splice(end, 0, from);
  return true;
}

// Match the Tabs column. The held item tracks the pointer without spring lag.
export const ROW = 40, HEADING = 24, GROUP_GAP = 7, ROW_GAP = 1;
// Neither the rows nor the drop targets include gpui-kit's scrollbar lane.
export const BAR = 16;
export const SETTLE_MS = 170;
const SLIDE = { response: 150, damping: 1 };
const HELD = { response: 0 };
const SETTLE = { response: SETTLE_MS, damping: 0.82 };

// Measure in list coordinates. A block is either a whole space, or a parent with its
// visible descendants. A heading has extra space above it unless it comes first.
function place(blocks, field) {
  let y = 0;
  for (const b of blocks) {
    if (y && b.heading) y += GROUP_GAP;
    b[field] = y;
    y += b.height + ROW_GAP;
  }
}

export class AgentDrag {
  constructor(group, agent, event, groups, rows, serial) {
    this.group = group.id;
    this.agent = agent?.address;
    this.space = agent?.space;
    this.start = event.position;
    this.zoom = settings().zoom;
    this.grab = (event.local_position?.y ?? 0) / this.zoom;
    this.order = snapshot(groups);
    this.serial = serial;
    this.keys = rows.map(rowKey);
    this.blocks = [];
    this.moved = false;
    this.landing = false;

    rows.forEach(({ group, agent, nested }, i) => {
      if (!agent || (this.agent && !nested)) {
        this.blocks.push({ key: this.target(group, agent), heading: !agent, first: i, height: 0, count: 0 });
      }
      const block = this.blocks.at(-1);
      block.height += (block.count ? ROW_GAP : 0) + (agent ? ROW : HEADING);
      block.count++;
    });
    place(this.blocks, "top");
    this.peers = this.blocks.filter(b => b.key != null);
    this.home = this.peers.find(b => b.key === (this.agent ?? this.group));
    const index = this.peers.indexOf(this.home);
    this.before = this.peers[index - 1];
    this.after = this.peers[index + 1];
    this.over = this.home;
    this.y = this.home.top;
    // Moving down puts the held block after the target, with their bottom edges
    // aligned. Moving up inserts it at the target's original top.
    for (const b of this.peers) {
      b.slot = b.top <= this.home.top ? b.top : b.top + b.height - this.home.height;
    }
  }

  matches(rows) {
    return this.keys.length === rows.length && rows.every((r, i) => rowKey(r) === this.keys[i]);
  }

  target(g, a) {
    if (!this.agent) return g.id === "pinned" ? null : g.id;
    return g.id === this.group && a?.space === this.space ? a?.address ?? null : null;
  }

  // Hit-test the fixed list, never the moving rows. Sliding into the gap cannot
  // make a neighbour switch the target back underneath a stationary pointer.
  follow(event, cx) {
    if (this.landing) return;
    const dx = event.position.x - this.start.x, dy = event.position.y - this.start.y;
    if (!this.moved && Math.hypot(dx, dy) < 4 * this.zoom) return;
    this.moved = true;
    this.pointer = event.position;
    const bounds = event.bounds ?? this.viewport;
    this.inBar = bounds && event.position.x >= bounds.x + bounds.width - BAR * this.zoom;
    const y = event.local_position ? event.local_position.y / this.zoom : this.home.top + this.grab + dy / this.zoom;
    this.locate(y, cx);
  }

  // Native scrolling moves the list under a stationary pointer without sending
  // a mouse move. Account for the wheel delta only as far as the list can scroll.
  scroll({ bounds, delta }, cx) {
    const view = this.viewport;
    if (!this.moved || this.landing || !view || !bounds || bounds.height <= view.height) return;
    const top = Math.max(view.y + view.height - bounds.height, Math.min(view.y, bounds.y + delta.y));
    this.locate((this.pointer.y - top) / this.zoom, cx);
  }

  locate(y, cx) {
    const hit = y >= 0 && this.blocks.find(b => y < b.top + b.height + ROW_GAP);
    if (this.inBar || hit?.key == null) return this.withdraw(cx);

    // The pointer chooses the destination. A tall tree can reach the end of
    // its travel several headings before the pointer gets there.
    const top = y - this.grab;
    this.over = hit;
    if (hit === this.home && this.group !== "pinned") {
      // Start making room as soon as the adjacent row is halfway covered.
      if (this.before && top < (this.home.top + this.before.slot) / 2) this.over = this.before;
      if (this.after && top > (this.home.top + this.after.slot) / 2) this.over = this.after;
    }
    // Keep the entire lifted tree inside its space, even if the pointer is
    // still in the first row of a much taller parent or group.
    const last = hit === this.home ? this.after ?? this.home : hit;
    const limit = last.top > this.home.top && last.height < this.home.height ? last.slot : this.peers.at(-1).slot;
    this.y = Math.max(this.peers[0].top, Math.min(top, limit));
    this.clamped = this.y !== top;
    cx.notify();
  }

  withdraw(cx) {
    if (!this.moved || this.landing) return;
    this.over = null;
    cx.notify();
  }

  // Only legal peers change slots. In Pinned, unrelated spaces keep their slots too.
  preview() {
    const peers = [...this.peers];
    move(peers, this.home, this.over);
    let i = 0;
    const projected = this.blocks.map(b => b.key == null ? b : peers[i++]);
    place(projected, "next");
    return projected;
  }

  drop(groups, owner) {
    if (!this.over || this.over === this.home) return;
    const g = groups.find(g => g.id === this.group);
    if (!g) return;
    if (this.agent) {
      const ids = g.members.filter(a => a.space === this.space).map(address);
      if (!move(ids, this.agent, this.over.key)) return;
      if (g.id === "pinned") {
        const visible = new Set(ids);
        let i = 0;
        owner.setPins(owner.pins.map(id => visible.has(id) ? ids[i++] : id));
        return;
      }
      arrange(g.members, ids, address);
    } else {
      if (!move(groups, g, groups.find(g => g.id === this.over.key))) return;
    }
    setShared(ORDER, snapshot(groups));
    if (shared("agents.sort") !== "manual") setShared("agents.sort", "manual");
  }

  // Leave the original footprint in flow so scroll bounds stay fixed. All other
  // rows spring towards their projected positions. Paint the lifted tree last.
  paint(rows, k) {
    this.preview();
    const content = [];
    for (const block of this.blocks) {
      if (block === this.home && this.moved) {
        const margin = block.heading && block.first ? GROUP_GAP : 0;
        content.push(div().flex_none().h(block.height + margin));
        continue;
      }
      for (let i = block.first; i < block.first + block.count; i++) {
        content.push(rows[i].el.relative().top(block.next - block.top).spring("top", this.moved ? SLIDE : HELD));
      }
    }
    if (!this.moved) return content;
    const { first, count, next, heading } = this.home;
    const lifted = rows.slice(first, first + count).map(r => r.el);
    if (heading) lifted[0].mt(0);
    const motion = !this.over || this.clamped ? SLIDE : HELD;
    content.push(v_flex().id(`agent-drag-${this.serial}`).absolute().left(0).right(BAR)
      .top(this.landing || !this.over ? next : this.y)
      .spring("top", this.landing ? SETTLE : motion)
      .gap(ROW_GAP).rounded(9).bg(k.pill)
      .when(this.over, el => el.shadow_md())
      .children(lifted));
    return content;
  }
}
