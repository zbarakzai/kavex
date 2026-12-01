// Keep existing agent commands and personal shortcuts opening Settings > Recovery.
import { View, div } from "gpui-kit";
import { closeOverlay, props, run } from "herdr";

export default class SessionRecovery extends View {
  init(_props, cx) {
    cx.spawn(async cx => {
      await cx.sleep(0);
      closeOverlay(props()?.overlay);
      run("app.settings", { section: "recovery" });
    });
  }

  render() {
    return div();
  }
}
