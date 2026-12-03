import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, props, run, shared, theme } from "herdr";
import { look, MONO } from "./look.js";
import { projectCommand, recentProjects, RECENT_PROJECTS } from "./history.js";

const ROW = 48;
const GAP = 2;
const VISIBLE = 7;
// The popup: 8 px padding, the title's 31 px, and up to VISIBLE rows (spaces/main.js opens it).
export const RECENT_WIDTH = 380;
export const RECENT_HEIGHT = 2 * 8 + 31 + VISIBLE * (ROW + GAP) - GAP;

export function recentHistory() {
  const data = shared(RECENT_PROJECTS);
  return Array.isArray(data) ? data.filter((item) => item?.folder && typeof item.folder === "string"
    && typeof item.id === "string" && typeof item.name === "string") : [];
}

function subtitle(project, home) {
  const folder = project.folder;
  const local = home && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder;
  const label = project.machine ? `${project.machine} · ${folder}` : local;
  const chars = [...label];
  return chars.length <= 40 ? label : `${chars.slice(0, 16).join("")}…${chars.slice(-23).join("")}`;
}

export function drawRecentSpaces(currentProjects, home) {
  const k = look(theme());
  const projects = recentProjects(recentHistory(), currentProjects());
  const height = Math.min(VISIBLE, projects.length) * (ROW + GAP) - GAP;
  const row = (project) => h_flex().id(`recent-space-${project.id}-${project.folder}`).h(ROW).px(10).gap(10).items_center()
    .flex_none().rounded(10).cursor_pointer().when(project.active, (el) => el.bg(k.selected))
    .hover((el) => el.bg(k.hover))
    .on_click(() => {
      const [command, args] = projectCommand(project, currentProjects());
      closeOverlay(props().overlay);
      run(command, args);
    })
    .child(h_flex().size(28).flex_none().items_center().justify_center().rounded(9).bg(k.pill).text_color(k.text_secondary)
      .child(svg("mods/workspace-chrome/icons/heroicons/folder.svg").size(16).flex_none()))
    .child(v_flex().flex_1().min_w(0).gap(2)
      .child(div().truncate().text_size(13).text_color(k.foreground).child(project.name))
      .child(div().truncate().font_family(MONO).text_size(11).text_color(k.muted).child(subtitle(project, home))))
    .when(project.open, (el) => el.child(div().flex_none().px(7).py(1).rounded(8).bg(k.pill).text_size(11).text_color(k.muted).child("Open")));

  return v_flex().w_full().min_h(0).p(8)
    .child(div().px(10).pt(6).pb(8).flex_none().text_size(13).font_semibold().text_color(k.foreground).child("Recent projects"))
    .child(projects.length
      ? v_flex().id("recent-project-list").w_full().h(height).min_h(0).flex_shrink(1).overflow_y_scrollbar()
        .gap(GAP).when(projects.length > VISIBLE, (el) => el.pr(16)).children(projects.map(row))
      : div().px(10).pt(10).pb(14).text_size(13).text_color(k.muted).child("Projects appear here after you open a space."));
}
