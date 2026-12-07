//! Watching the home folder for the files people and agents edit (settings,
//! keys, programs, themes, layouts, mods), so changes apply live without
//! looking at the disk on a timer. One OS watcher (FSEvents, inotify) for all.

use notify::{RecursiveMode, Watcher as _};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// What changed, relative to the home folder.
pub type Changed = Vec<PathBuf>;

/// Starts watching `home`; None if the OS watcher can't start (the app then
/// polls as before).
pub fn watch(home: &Path) -> Option<async_channel::Receiver<Changed>> {
    static WATCHER: OnceLock<std::sync::Mutex<notify::RecommendedWatcher>> = OnceLock::new();
    let (tx, rx) = async_channel::unbounded();
    let root = home.canonicalize().unwrap_or_else(|_| home.to_path_buf());
    let base = root.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        if matches!(event.kind, notify::EventKind::Access(_)) {
            return;
        }
        let changed: Changed = event
            .paths
            .iter()
            .filter_map(|p| p.strip_prefix(&base).ok())
            .filter(|p| watched(p))
            // Windows also reports a folder as modified when a file in it is
            // written (each mod's typings on a first start: a reload of every
            // mod, about half a second). The file reports itself, or is ignored.
            .filter(|p| !(cfg!(windows) && folder_touched(&event.kind, p)))
            .map(Path::to_path_buf)
            .collect();
        if !changed.is_empty() {
            let _ = tx.send_blocking(changed);
        }
    })
    .map_err(|e| tracing::warn!("file watching unavailable ({e}); polling instead"))
    .ok()?;
    watcher.watch(&root, RecursiveMode::Recursive).map_err(|e| tracing::warn!("cannot watch {} ({e}); polling instead", root.display())).ok()?;
    WATCHER.set(std::sync::Mutex::new(watcher)).ok()?;
    Some(rx)
}

/// The files that change what the app shows. The app's own state files
/// (view.json, shared.json, data/) change all the time and aren't.
fn watched(rel: &Path) -> bool {
    let mut parts = rel.components();
    let first = parts.next().and_then(|c| c.as_os_str().to_str()).unwrap_or_default();
    match first {
        "mods" => mod_file_counts(parts),
        // Click state lives under `layouts/.state/` (and `.tmp` siblings while writing).
        "layouts" => !rel.components().any(|c| c.as_os_str().to_str().is_some_and(|s| s.starts_with('.'))),
        "themes" | "fonts" => true,
        "settings.json" | "keys.json" | "programs.json" => parts.next().is_none(),
        _ => false,
    }
}

/// A mod's own folder (`mods/<name>`) only modified, not made, moved or
/// removed: something in it changed, and that path is reported on its own.
fn folder_touched(kind: &notify::EventKind, rel: &Path) -> bool {
    let bare_mod = mod_of(rel).is_some() && rel.components().count() == 2;
    bare_mod && matches!(kind, notify::EventKind::Modify(m) if !matches!(m, notify::event::ModifyKind::Name(_)))
}

/// A change inside `mods/` that should reload a mod. The runtime writes its
/// typings and jsconfig into each mod on load, and editors drop hidden and
/// backup files: none of those are the mod's code.
fn mod_file_counts(rest: std::path::Components) -> bool {
    let parts: Vec<&str> = rest.filter_map(|c| c.as_os_str().to_str()).collect();
    if parts.iter().any(|p| p.starts_with('.') || p.ends_with('~') || *p == "node_modules") {
        return false;
    }
    if parts.last().is_some_and(|p| p.ends_with(".d.ts")) {
        return false;
    }
    !matches!(parts.as_slice(), [_, "jsconfig.json"])
}

/// Folders mods watch (`watchFolder`): one OS watcher each, shared by every
/// mod waiting on it. Changes collect while nobody waits, so none are missed.
struct Folder {
    _watcher: notify::RecommendedWatcher,
    waiters: Vec<async_channel::Sender<Vec<String>>>,
    pending: Vec<String>,
    pending_set: std::collections::HashSet<String>,
    flush_at: Option<std::time::Instant>,
}

static FOLDERS: OnceLock<(std::sync::Mutex<std::collections::HashMap<PathBuf, Folder>>, std::sync::Condvar)> = OnceLock::new();
/// Changes are batched this long (an editor's save is several events).
const BATCH: std::time::Duration = std::time::Duration::from_millis(150);
/// At most this many folders watched for mods at once.
const MAX_FOLDERS: usize = 64;

fn folders() -> &'static (std::sync::Mutex<std::collections::HashMap<PathBuf, Folder>>, std::sync::Condvar) {
    FOLDERS.get_or_init(|| {
        let _ = std::thread::Builder::new().name("watch-debounce".into()).spawn(|| {
            loop {
                let (lock, cv) = folders();
                let mut all = lock.lock().unwrap();
                let now = std::time::Instant::now();
                let mut next: Option<std::time::Instant> = None;
                for f in all.values_mut() {
                    if let Some(at) = f.flush_at {
                        if at <= now {
                            f.flush_at = None;
                            if !f.waiters.is_empty() {
                                f.pending_set.clear();
                                let batch = std::mem::take(&mut f.pending);
                                for w in f.waiters.drain(..) {
                                    let _ = w.try_send(batch.clone());
                                }
                            }
                        } else {
                            next = Some(next.map_or(at, |n| n.min(at)));
                        }
                    }
                }
                match next {
                    None => {
                        drop(cv.wait(all).unwrap());
                    }
                    Some(at) => {
                        let wait = at.saturating_duration_since(std::time::Instant::now());
                        if !wait.is_zero() {
                            drop(cv.wait_timeout(all, wait).unwrap());
                        }
                    }
                }
            }
        });
        (std::sync::Mutex::new(std::collections::HashMap::new()), std::sync::Condvar::new())
    })
}

/// The next changes under `path` (recursive), as absolute paths: at once if
/// some came since the last call, else when the next batch lands.
pub async fn next_change(path: String) -> Result<Vec<String>, String> {
    let root = Path::new(&path).canonicalize().map_err(|e| format!("{path}: {e}"))?;
    let rx = {
        let (lock, _) = folders();
        let mut all = lock.lock().unwrap();
        if !all.contains_key(&root) {
            if all.len() >= MAX_FOLDERS {
                return Err(format!("already watching {MAX_FOLDERS} folders"));
            }
            all.insert(
                root.clone(),
                Folder {
                    _watcher: start_folder(&root)?,
                    waiters: Vec::new(),
                    pending: Vec::new(),
                    pending_set: std::collections::HashSet::new(),
                    flush_at: None,
                },
            );
        }
        let f = all.get_mut(&root).unwrap();
        if !f.pending.is_empty() && f.flush_at.is_none() {
            f.pending_set.clear();
            return Ok(std::mem::take(&mut f.pending));
        }
        let (tx, rx) = async_channel::bounded(1);
        f.waiters.push(tx);
        rx
    };
    rx.recv().await.map_err(|_| "stopped watching".to_owned())
}

fn start_folder(root: &Path) -> Result<notify::RecommendedWatcher, String> {
    let key = root.to_path_buf();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        if matches!(event.kind, notify::EventKind::Access(_)) {
            return;
        }
        let (lock, cv) = folders();
        let mut all = lock.lock().unwrap();
        let Some(f) = all.get_mut(&key) else { return };
        for p in event.paths {
            let p = p.to_string_lossy().into_owned();
            if f.pending_set.insert(p.clone()) {
                f.pending.push(p);
            }
        }
        if f.flush_at.is_none() {
            f.flush_at = Some(std::time::Instant::now() + BATCH);
            cv.notify_one();
        }
    })
    .map_err(|e| format!("cannot watch: {e}"))?;
    watcher.watch(root, RecursiveMode::Recursive).map_err(|e| format!("cannot watch {}: {e}", root.display()))?;
    Ok(watcher)
}

/// The mod a changed path belongs to (`mods/<name>/...`).
pub fn mod_of(rel: &Path) -> Option<String> {
    let mut parts = rel.components();
    (parts.next()?.as_os_str() == "mods").then_some(())?;
    parts.next()?.as_os_str().to_str().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_people_edit_counts() {
        assert!(watched(Path::new("settings.json")));
        assert!(watched(Path::new("mods/agents/main.js")));
        assert!(watched(Path::new("layouts/main.json")));
        assert!(!watched(Path::new("layouts/.state/main.json")));
        assert!(!watched(Path::new("layouts/.state/main.json.tmp.1.0")));
        assert!(!watched(Path::new("view.json")));
        assert!(!watched(Path::new("shared.json")));
        assert!(!watched(Path::new("data/x")));
        assert_eq!(mod_of(Path::new("mods/agents/main.js")).as_deref(), Some("agents"));
    }

    #[test]
    fn a_mod_folder_touched_by_a_file_inside_it_is_not_a_change_but_made_moved_or_removed_is() {
        use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
        use notify::EventKind::{Create, Modify, Remove};
        let folder = Path::new("mods/probe");
        // What Windows says of a mod's folder when its typings are first written into it.
        assert!(folder_touched(&Modify(ModifyKind::Any), folder));
        assert!(folder_touched(&Modify(ModifyKind::Metadata(notify::event::MetadataKind::WriteTime)), folder));
        assert!(!folder_touched(&Create(CreateKind::Any), folder));
        assert!(!folder_touched(&Remove(RemoveKind::Any), folder));
        assert!(!folder_touched(&Modify(ModifyKind::Name(RenameMode::To)), folder));
        // A file in it still reloads the mod.
        assert!(!folder_touched(&Modify(ModifyKind::Any), Path::new("mods/probe/main.js")));
        assert!(!folder_touched(&Modify(ModifyKind::Any), Path::new("mods")));
        assert!(!folder_touched(&Modify(ModifyKind::Any), Path::new("layouts/main.json")));
    }

    #[test]
    fn files_the_runtime_or_an_editor_writes_into_a_mod_do_not_reload_it() {
        assert!(watched(Path::new("mods/probe")));
        assert!(watched(Path::new("mods/probe/ui.js")));
        assert!(watched(Path::new("mods/probe/lib/jsconfig.json")));
        assert!(!watched(Path::new("mods/probe/jsconfig.json")));
        assert!(!watched(Path::new("mods/probe/gpui-kit.d.ts")));
        assert!(!watched(Path::new("mods/probe/.main.js.swp")));
        assert!(!watched(Path::new("mods/probe/.vscode/settings.json")));
        assert!(!watched(Path::new("mods/probe/main.js~")));
        assert!(!watched(Path::new("mods/probe/lib/gpui-kit.d.ts")));
        assert!(!watched(Path::new("mods/probe/node_modules/x/index.js")));
        assert!(!watched(Path::new("mods/probe/.git/HEAD")));
        assert!(watched(Path::new("mods/probe/mod.json")));
        assert_eq!(mod_of(Path::new("layouts/main.json")), None);
    }

    /// Drives a future to its end on this thread (the tests have no executor).
    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        use std::task::{Context, Poll, Wake, Waker};
        struct Unpark(std::thread::Thread);
        impl Wake for Unpark {
            fn wake(self: std::sync::Arc<Self>) {
                self.0.unpark();
            }
        }
        let waker = Waker::from(std::sync::Arc::new(Unpark(std::thread::current())));
        let mut f = std::pin::pin!(f);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            assert!(std::time::Instant::now() < deadline, "timed out waiting for the expected file change");
            match f.as_mut().poll(&mut Context::from_waker(&waker)) {
                Poll::Ready(v) => return v,
                Poll::Pending => std::thread::park_timeout(std::time::Duration::from_millis(50)),
            }
        }
    }

    async fn changes_including(path: String, name: &str) -> Vec<String> {
        loop {
            let changed = next_change(path.clone()).await.unwrap();
            // FSEvents can deliver the newly created watch folder before the
            // writer's file. Require that file, not a particular batch order.
            if changed.iter().any(|p| Path::new(p).file_name() == Some(std::ffi::OsStr::new(name))) {
                return changed;
            }
        }
    }

    #[test]
    fn a_watched_folder_reports_changes_and_misses_none_between_waits() {
        let dir = std::env::temp_dir().join(format!("herdr-watch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.to_string_lossy().into_owned();
        // Start watching, then change something while the first wait is on.
        let writer = {
            let dir = dir.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(300));
                std::fs::write(dir.join("a.md"), "one").unwrap();
            })
        };
        let first = block_on(changes_including(path.clone(), "a.md"));
        writer.join().unwrap();
        assert!(first.iter().any(|p| p.ends_with("a.md")), "{first:?}");
        // A change while nobody waits comes back on the next call.
        std::fs::write(dir.join("b.md"), "two").unwrap();
        std::thread::sleep(BATCH * 3);
        let second = block_on(changes_including(path, "b.md"));
        assert!(second.iter().any(|p| p.ends_with("b.md")), "{second:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
