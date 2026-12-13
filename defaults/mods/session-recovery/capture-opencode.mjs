import { captureContextKey, openCodeId, openCodePluginId } from './capture-more.js';
import { envValue } from './shared.js';
import { captureNativeReport, contextFrom, sameOpenCodeCwd } from './capture-more-report.mjs';

// OpenCode v1.19.6 TuiPluginModule. The lead must be in the actual TUI route,
// with its session row exposed by the same client's hydrated session state.
export async function observeOpenCodeSelection(api, env = process.env, { poll = 100 } = {}) {
  const raw = envValue(env, captureContextKey);
  if (!raw || !envValue(env, 'KAVEX_RECOVERY_REPORT_TOKEN')) return false;
  const agent = contextFrom('opencode', env) ? 'opencode' : 'opencode2';
  const context = contextFrom(agent, env);
  if (context?.launchContext.mode !== 'legacy' || typeof api?.state?.session?.get !== 'function' ||
      typeof api?.lifecycle?.onDispose !== 'function') return false;

  return new Promise(resolve => {
    let retired = false;
    let reporting = false;
    let selected;
    const timer = setInterval(check, poll);
    function stop() {
      retired = true;
      clearInterval(timer);
    }
    function check() {
      if (retired || reporting) return;
      try {
        const route = api.route?.current;
        const id = route?.name === 'session' ? route.params?.sessionID : undefined;
        if (typeof id !== 'string' || id === selected || !openCodeId.test(id) ||
            (!selected && context.expectedId !== undefined && context.expectedId !== id)) return;
        const session = api.state.session.get(id);
        if (session?.id !== id || session.parentID !== undefined || !sameOpenCodeCwd(context, session.directory)) return;
        reporting = true;
        void captureNativeReport(agent, { sessionID: id, cwd: session.directory }, env).then(ok => {
          if (ok) selected = id;
          else stop();
          reporting = false;
          resolve(ok);
        });
      } catch {
        stop();
        resolve(false);
      }
    }
    api.lifecycle.onDispose(() => {
      stop();
      resolve(false);
    });
    check();
  });
}

export default {
  id: openCodePluginId,
  tui(api) { void observeOpenCodeSelection(api).catch(() => {}); },
};
