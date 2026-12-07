//! Mods: folders of JavaScript under ~/.config/kavex/mods that agents write and
//! Kavex runs live (gpui-shell), plus the `herdr` module they import.

use crate::layout::Node;
use gpui::App;
use gpui_shell::{Capabilities, ExecuteGrant, HostError, HostModule, HostObject, HostValue, NetworkGrant};
use serde::Deserialize;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

include!(concat!(env!("OUT_DIR"), "/default_mods.rs"));
include!(concat!(env!("OUT_DIR"), "/frame_mods.rs"));

#[cfg(test)]
mod render_tests;
#[cfg(test)]
mod lifecycle_tests;

/// The frame's own mods (welcome, ...): the app's, not the person's. Restored
/// from the binary on every start, so no edit or broken mod can break them.
/// Loaded as `frame-<name>`.
pub fn frame_dir() -> PathBuf {
    app_dir().join("frame")
}

pub fn home() -> PathBuf {
    // HOME, or the profile folder on Windows.
    std::env::home_dir().unwrap_or_else(|| "/".into())
}

/// The fonts on this machine (`fonts()`): read when the window opens and
/// again when the home brings new ones.
static FONTS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
static FONTS_HOST: std::sync::Mutex<Option<HostValue>> = std::sync::Mutex::new(None);

pub fn note_fonts(cx: &gpui::App) {
    note_fonts_from(cx.text_system().all_font_names());
}

pub fn note_fonts_from(all: Vec<String>) {
    // Names starting with "." are the system's private UI fonts (macOS).
    let mut names: Vec<String> = all.into_iter().filter(|n| !n.starts_with('.')).collect();
    names.sort_by_key(|n| n.to_lowercase());
    names.dedup();
    let host = HostValue::Array(names.iter().map(|s| HostValue::Str(s.clone())).collect());
    *FONTS.lock().unwrap() = names;
    *FONTS_HOST.lock().unwrap() = Some(host);
}

/// The app's home: `$HERDR_APP_HOME` (tests, experiments), else
/// `$XDG_CONFIG_HOME/kavex`, else `~/.config/kavex`, on every OS.
pub fn app_dir() -> PathBuf {
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    env("HERDR_APP_HOME").unwrap_or_else(|| env("XDG_CONFIG_HOME").unwrap_or_else(|| home().join(".config")).join("kavex"))
}

pub fn mods_dir() -> PathBuf {
    app_dir().join("mods")
}

const AGENTS_MD: &str = include_str!("../defaults/AGENTS.md");

/// Writes the agent guide and API types, and installs or updates the default
/// mods. Shipped mods are replaced whole; edits are first moved to a clone.
/// `dir` is the app's home. It reads no environment: it runs on its own
/// thread beside `core_bin::use_core` setting PATH (main.rs).
pub fn write_workspace(dir: &Path) -> std::io::Result<()> {
    let mods = dir.join("mods");
    std::fs::create_dir_all(&mods)?;
    write_if_changed(&dir.join("AGENTS.md"), AGENTS_MD)?;
    // Agents read AGENTS.md now; the pointer file we used to write goes (only ours).
    if std::fs::read_to_string(dir.join("CLAUDE.md")).is_ok_and(|s| s == "@AGENTS.md\n") {
        let _ = std::fs::remove_file(dir.join("CLAUDE.md"));
    }
    write_if_changed(&dir.join("herdr.d.ts"), DECLARATIONS)?;
    let types = gpui_shell::type_declarations(&gpui_shell::FrozenComponentRegistry::default());
    write_if_changed(&dir.join("gpui-kit.d.ts"), &types)?;
    let stamps_path = dir.join("installed-stamps.json");
    let mut stamps: Stamps = serde_json::from_str(&std::fs::read_to_string(&stamps_path).unwrap_or_default()).unwrap_or_default();
    sync_frame_hashed(&dir.join("frame"), FRAME_MODS_HASHED, FRAME_MODS_HASH, &mut stamps)?;
    let result = sync_defaults_hashed(&mods, &dir.join("installed.json"), DEFAULT_MODS_HASHED, &mut stamps);
    write_if_changed(&stamps_path, serde_json::to_string(&stamps).unwrap() + "\n")?;
    result
}

/// What installed files looked like on disk (size, modified time in ns) when
/// they were last read and found as shipped, by `mods/<name>` and `frame`,
/// with `of`, the fingerprint of what they were checked against. Files that
/// still look the same weren't touched since, so a start doesn't read them
/// again. Any write gives a file a new modified time; only times at least
/// `SETTLED` old are kept, so an edit right after one can't share it.
type Stamps = std::collections::BTreeMap<String, Stamp>;

#[derive(serde::Serialize, Deserialize, PartialEq, Clone, Debug)]
struct Stamp {
    of: String,
    files: Looks,
}

type Looks = std::collections::BTreeMap<String, [u64; 2]>;

const SETTLED: Duration = Duration::from_secs(2);

/// Every file under `root` (as `as_shipped` sees them: hidden names skipped,
/// and whatever `skip` says) with its size and modified time, from the folder
/// listings alone: no file is opened. None if `root` can't be listed or holds
/// anything but files and folders.
fn look(root: &Path, skip: &dyn Fn(&str) -> bool) -> Option<Looks> {
    fn walk(root: &Path, dir: &Path, skip: &dyn Fn(&str) -> bool, out: &mut Looks) -> Option<()> {
        for e in std::fs::read_dir(dir).ok()? {
            let e = e.ok()?;
            if e.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let kind = e.file_type().ok()?;
            if kind.is_dir() {
                walk(root, &e.path(), skip, out)?;
            } else if kind.is_file() {
                let rel = e.path().strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
                if skip(&rel) {
                    continue;
                }
                let meta = e.metadata().ok()?;
                let modified = meta.modified().ok()?.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_nanos();
                out.insert(rel, [meta.len(), u64::try_from(modified).ok()?]);
            } else {
                return None;
            }
        }
        Some(())
    }
    let mut out = Looks::new();
    walk(root, root, skip, &mut out)?;
    Some(out)
}

/// Looks worth keeping: none modified in the last `SETTLED` before `now`.
fn settled(looks: Option<Looks>, now: SystemTime) -> Option<Looks> {
    let limit = now.checked_sub(SETTLED)?.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_nanos();
    looks.filter(|l| l.values().all(|[_, modified]| u128::from(*modified) <= limit))
}

fn files_fingerprint(files: &Files) -> String {
    fingerprint(files.iter().map(|(p, f)| format!("{p}\0{f}\n")).collect::<String>().as_bytes())
}

/// The frame's mods, exactly as shipped: left alone when they already are,
/// else written again whole.
#[cfg(test)]
fn sync_frame(frame: &Path, shipped: &[(&str, &[u8])], stamps: &mut Stamps) -> std::io::Result<()> {
    let hashes: Vec<String> = shipped.iter().map(|(_, b)| fingerprint(b)).collect();
    let hashed: Vec<(&str, &str, &[u8])> = shipped.iter().zip(&hashes).map(|((p, b), h)| (*p, h.as_str(), *b)).collect();
    let files: Files = hashed.iter().map(|(p, h, _)| ((*p).to_owned(), (*h).to_owned())).collect();
    let of = files_fingerprint(&files);
    sync_frame_hashed(frame, &hashed, &of, stamps)
}

fn sync_frame_hashed(frame: &Path, shipped: &[(&str, &str, &[u8])], of: &str, stamps: &mut Stamps) -> std::io::Result<()> {
    let now = SystemTime::now();
    let shipped_paths: std::collections::HashSet<&str> = shipped.iter().map(|(p, _, _)| *p).collect();
    // gpui-shell writes its editor helpers into each mod it loads.
    let helper = |rel: &str| matches!(rel.split_once('/'), Some((_, "gpui-kit.d.ts" | "jsconfig.json"))) && !shipped_paths.contains(rel);
    // Looked at before any read: an edit after this is the next start's to see.
    let seen = look(frame, &helper);
    let known = stamps.remove("frame").filter(|s| s.of == of);
    if let (Some(seen), Some(known)) = (&seen, known) {
        if *seen == known.files {
            stamps.insert("frame".into(), known);
            return Ok(());
        }
    }
    let as_shipped = seen.as_ref().is_some_and(|seen| seen.len() == shipped.len()
        && shipped.iter().all(|(p, _, bytes)| seen.contains_key(*p) && std::fs::read(frame.join(p)).is_ok_and(|b| b == *bytes)));
    if as_shipped {
        if let Some(files) = settled(seen, now) {
            stamps.insert("frame".into(), Stamp { of: of.to_owned(), files });
        }
        return Ok(());
    }
    let _ = std::fs::remove_dir_all(frame);
    let raw: Vec<(&str, &[u8])> = shipped.iter().map(|(p, _, b)| (*p, *b)).collect();
    write_files(frame, &raw)
}

static SYNC_NOTES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

pub fn take_sync_notes() -> Vec<String> {
    std::mem::take(&mut *SYNC_NOTES.lock().unwrap())
}

fn edited_note(clone: &str) {
    SYNC_NOTES.lock().unwrap().push(clone.to_owned());
}

fn edited_name(parent: &Path, name: &str, suffix: &str) -> String {
    (1..).map(|i| if i == 1 { format!("{name}-edited") } else { format!("{name}-edited-{i}") })
        .find(|n| !parent.join(format!("{n}{suffix}")).exists()).unwrap()
}

#[cfg(test)]
fn sync_defaults(mods: &Path, installed_path: &Path, shipped_mods: &[(&str, &[u8])], stamps: &mut Stamps) -> std::io::Result<()> {
    let hashes: Vec<String> = shipped_mods.iter().map(|(_, b)| fingerprint(b)).collect();
    let hashed: Vec<(&str, &str, &[u8])> = shipped_mods.iter().zip(&hashes).map(|((p, b), h)| (*p, h.as_str(), *b)).collect();
    sync_defaults_hashed(mods, installed_path, &hashed, stamps)
}

fn sync_defaults_hashed(mods: &Path, installed_path: &Path, shipped_mods: &[(&str, &str, &[u8])], stamps: &mut Stamps) -> std::io::Result<()> {
    let now = SystemTime::now();
    // Only what this start finds again is kept.
    let (mut known, others): (Stamps, Stamps) = std::mem::take(stamps).into_iter().partition(|(k, _)| k.starts_with("mods/"));
    *stamps = others;
    let text = std::fs::read_to_string(installed_path).unwrap_or_default();
    let mut installed: Installed = serde_json::from_str(&text).unwrap_or_default();
    let mut grouped: std::collections::BTreeMap<&str, (Files, Vec<(&str, &[u8])>)> = std::collections::BTreeMap::new();
    for &(path, hash, bytes) in shipped_mods {
        let Some((name, rel)) = path.split_once('/') else { continue };
        let entry = grouped.entry(name).or_default();
        entry.0.insert(rel.to_owned(), hash.to_owned());
        entry.1.push((path, bytes));
    }
    let dropped: Vec<String> = installed.keys().filter(|n| !n.starts_with("layout:") && !grouped.contains_key(n.as_str())).cloned().collect();
    for name in dropped {
        let target = mods.join(&name);
        if installed.get(&name).is_some_and(|was| target.exists() && as_shipped(&target, was)) {
            std::fs::remove_dir_all(&target)?;
        }
        installed.remove(&name);
    }

    // Fast path for a completely empty mods directory (fresh install): write all
    // shipped files in one parallel batch so small mods don't serialize on Windows.
    let empty_fresh = installed.is_empty()
        && std::fs::read_dir(mods).ok().is_some_and(|mut it| it.next().is_none());
    if empty_fresh {
        let all: Vec<(&str, &[u8])> = shipped_mods.iter().map(|&(p, _, b)| (p, b)).collect();
        write_files(mods, &all)?;
        for (name, (shipped, _)) in grouped {
            installed.insert(name.to_owned(), shipped);
        }
        return write_if_changed(installed_path, serde_json::to_string_pretty(&installed).unwrap() + "\n");
    }

    // Parallel verification of already-installed mods on warm starts.
    let mut unchanged_candidates: Vec<(&str, &Files, Option<Stamp>)> = Vec::new();
    for (&name, (shipped, _)) in &grouped {
        if installed.get(name) == Some(shipped) {
            let key = format!("mods/{name}");
            unchanged_candidates.push((name, shipped, known.remove(&key)));
        }
    }
    let mut verified: std::collections::HashMap<&str, Option<Stamp>> = std::collections::HashMap::with_capacity(unchanged_candidates.len());
    if unchanged_candidates.len() >= 4 {
        let results: Vec<(&str, bool, Option<Stamp>)> = std::thread::scope(|s| {
            let chunk_size = unchanged_candidates.len().div_ceil(4);
            let handles: Vec<_> = unchanged_candidates
                .chunks(chunk_size)
                .map(|chunk| {
                    s.spawn(move || {
                        let mut out = Vec::with_capacity(chunk.len());
                        for &(name, shipped, ref prev) in chunk {
                            let target = mods.join(name);
                            let of = files_fingerprint(shipped);
                            let seen = look(&target, &|rel| matches!(rel, "gpui-kit.d.ts" | "jsconfig.json") && !shipped.contains_key(rel));
                            if let Some(stamp) = prev.as_ref().filter(|st| st.of == of && Some(&st.files) == seen.as_ref()) {
                                out.push((name, true, Some(stamp.clone())));
                            } else if target.exists() && as_shipped(&target, shipped) {
                                out.push((name, true, settled(seen, now).map(|files| Stamp { of, files })));
                            } else {
                                out.push((name, false, None));
                            }
                        }
                        out
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        });
        for (name, ok, stamp) in results {
            if ok {
                verified.insert(name, stamp);
            }
        }
    } else {
        for (name, shipped, prev) in unchanged_candidates {
            let target = mods.join(name);
            let of = files_fingerprint(shipped);
            let seen = look(&target, &|rel| matches!(rel, "gpui-kit.d.ts" | "jsconfig.json") && !shipped.contains_key(rel));
            if let Some(stamp) = prev.filter(|st| st.of == of && Some(&st.files) == seen.as_ref()) {
                verified.insert(name, Some(stamp));
            } else if target.exists() && as_shipped(&target, shipped) {
                verified.insert(name, settled(seen, now).map(|files| Stamp { of, files }));
            }
        }
    }

    for (name, (shipped, own)) in grouped {
        if let Some(stamp) = verified.remove(name) {
            if let Some(stamp) = stamp {
                stamps.insert(format!("mods/{name}"), stamp);
            }
            continue;
        }
        let target = mods.join(name);
        if target.exists() {
            if !as_shipped(&target, installed.get(name).unwrap_or(&shipped)) {
                let clone = edited_name(mods, name, "");
                std::fs::rename(&target, mods.join(&clone))?;
                edited_note(&clone);
            } else {
                std::fs::remove_dir_all(&target)?;
            }
        }
        // One mod at a time: a failed write leaves every later mod as it was.
        write_files(mods, &own)?;
        installed.insert(name.to_owned(), shipped);
    }
    write_if_changed(installed_path, serde_json::to_string_pretty(&installed).unwrap() + "\n")
}

/// Writes these files under `root`, a few at once when they are many: on
/// Windows creating a file is slow (the virus scan), and a first start
/// writes hundreds. Returns once every one is written or has failed.
fn write_files(root: &Path, files: &[(&str, &[u8])]) -> std::io::Result<()> {
    let mut parents: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for (path, _) in files {
        if let Some((parent, _)) = path.rsplit_once('/') {
            parents.insert(parent);
        }
    }
    for parent in parents {
        std::fs::create_dir_all(root.join(parent))?;
    }
    let write = |part: &[(&str, &[u8])]| -> std::io::Result<()> {
        for (path, bytes) in part {
            std::fs::write(root.join(path), bytes)?;
        }
        Ok(())
    };
    if files.len() < 16 {
        return write(files);
    }
    let threads = if cfg!(windows) { 8 } else { 4 };
    let per_thread = files.len().div_ceil(threads);
    std::thread::scope(|s| {
        let parts: Vec<_> = files.chunks(per_thread).map(|part| s.spawn(move || write(part))).collect();
        parts.into_iter().map(|p| p.join().unwrap_or_else(|_| Err(std::io::Error::other("a write stopped")))).collect()
    })
}

pub fn sync_layouts(home: &Path, layouts: &[(&str, &str)]) -> std::io::Result<()> {
    let record = home.join("installed.json");
    let mut installed: Installed = serde_json::from_str(&std::fs::read_to_string(&record).unwrap_or_default()).unwrap_or_default();
    let dir = home.join("layouts");
    std::fs::create_dir_all(&dir)?;
    if dir.join(".base").exists() {
        std::fs::remove_dir_all(dir.join(".base"))?;
    }
    let dropped: Vec<String> = installed.keys().filter(|k| k.strip_prefix("layout:").is_some_and(|n| !layouts.iter().any(|(name, _)| *name == n))).cloned().collect();
    for key in dropped {
        let path = dir.join(format!("{}.json", &key["layout:".len()..]));
        if path.exists() && installed[&key].get("json").is_some_and(|hash| std::fs::read_to_string(&path).is_ok_and(|text| layout_fingerprint(&text) == *hash)) {
            std::fs::remove_file(path)?;
            let _ = std::fs::remove_file(dir.join(".state").join(format!("{}.json", &key["layout:".len()..])));
        }
        installed.remove(&key);
    }
    for (name, text) in layouts {
        let key = format!("layout:{name}");
        let hash = layout_fingerprint(text);
        let path = dir.join(format!("{name}.json"));
        if path.exists() {
            let existing = std::fs::read_to_string(&path)?;
            if existing == *text && installed.get(&key).and_then(|f| f.get("json")) == Some(&hash) {
                continue;
            }
            let current = if existing == *text { hash.clone() } else { layout_fingerprint(&existing) };
            let Some(was) = installed.get(&key).and_then(|f| f.get("json")) else {
                // From 0.1.x, which recorded no layouts: whether it was edited is
                // unknowable, so no rescue copy and no toast; kept aside, quietly.
                if current != hash {
                    std::fs::rename(&path, dir.join(format!("{name}.json.before-{}", env!("CARGO_PKG_VERSION"))))?;
                }
                if existing != *text {
                    std::fs::write(&path, text)?;
                }
                installed.insert(key, [("json".into(), hash)].into());
                continue;
            };
            if current != *was && current != hash {
                let clone = edited_name(&dir, name, ".json");
                copy_layout_state(home, name, &clone)?;
                std::fs::rename(&path, dir.join(format!("{clone}.json")))?;
                edited_note(&clone);
            } else if existing == *text {
                installed.insert(key, [("json".into(), hash)].into());
                continue;
            }
        }
        std::fs::write(&path, text)?;
        installed.insert(key, [("json".into(), hash)].into());
    }
    write_if_changed(&record, serde_json::to_string_pretty(&installed).unwrap() + "\n")
}

fn layout_fingerprint(text: &str) -> String {
    let canonical = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')).ok().map(|mut v| {
        crate::layout_sync::normalize(&mut v);
        v.sort_all_objects();
        v.to_string()
    });
    fingerprint(canonical.as_deref().unwrap_or(text).as_bytes())
}

pub fn copy_layout_state(home: &Path, name: &str, to: &str) -> std::io::Result<()> {
    let dir = home.join("layouts/.state");
    match std::fs::copy(dir.join(format!("{name}.json")), dir.join(format!("{to}.json"))) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !dir.join(format!("{name}.json")).exists() => {
            match std::fs::remove_file(dir.join(format!("{to}.json"))) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            }
        }
        Err(e) => Err(e),
    }
}

pub fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn clone_mod(name: &str, to: &str) -> std::io::Result<()> {
    clone_mod_at(&mods_dir(), name, to)
}

fn clone_mod_at(mods: &Path, name: &str, to: &str) -> std::io::Result<()> {
    if !valid_name(name) || !valid_name(to) {
        return Err(std::io::Error::other("names use letters, digits, - or _"));
    }
    let source = mods.join(name);
    let target = mods.join(to);
    if !source.is_dir() {
        return Err(std::io::Error::other("no such mod"));
    }
    std::fs::create_dir(&target)?;
    fn copy(source: &Path, target: &Path, from: &str, to: &str) -> std::io::Result<()> {
        for entry in std::fs::read_dir(source)? {
            let entry = entry?;
            let dest = target.join(entry.file_name());
            if entry.file_type()?.is_dir() {
                std::fs::create_dir(&dest)?;
                copy(&entry.path(), &dest, from, to)?;
            } else {
                let bytes = std::fs::read(entry.path())?;
                std::fs::copy(entry.path(), &dest)?;
                if let Ok(text) = std::str::from_utf8(&bytes) {
                    let mut text = text.replace(&format!("mods/{from}/"), &format!("mods/{to}/"))
                        .replace(&format!("\"mods/{from}\""), &format!("\"mods/{to}\""))
                        .replace(&format!("'mods/{from}'"), &format!("'mods/{to}'"));
                    for key in ["mod", "\"mod\"", "'mod'"] {
                        for space in ["", " "] {
                            for quote in ["\"", "'"] {
                                text = text.replace(&format!("{key}:{space}{quote}{from}{quote}"), &format!("{key}:{space}{quote}{to}{quote}"));
                            }
                        }
                    }
                    std::fs::write(dest, text)?;
                }
            }
        }
        Ok(())
    }
    let result = (|| {
        copy(&source, &target, name, to)?;
        let path = target.join("mod.json");
        let mut meta: Value = if path.exists() { serde_json::from_str(&std::fs::read_to_string(&path)?)? } else { json!({}) };
        let Some(object) = meta.as_object_mut() else {
            return Err(std::io::Error::other("mod.json must be an object"));
        };
        object.insert("cloned_from".into(), json!({ "name": name, "version": env!("CARGO_PKG_VERSION") }));
        std::fs::write(path, serde_json::to_string_pretty(&meta)?)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(target);
    }
    result
}

/// Mods in use by kind, for telemetry: the shipped ones as shipped (by
/// name), how many shipped ones were edited, how many are the person's own
/// (never their names).
pub fn kinds(names: &std::collections::BTreeSet<String>) -> (Vec<String>, usize, usize) {
    let text = std::fs::read_to_string(app_dir().join("installed.json")).unwrap_or_default();
    let installed: Installed = serde_json::from_str(&text).unwrap_or_default();
    let shipped = |n: &str| DEFAULT_MODS.iter().any(|(p, _)| p.split('/').next() == Some(n));
    let (mut builtin, mut edited, mut custom) = (Vec::new(), 0, 0);
    for name in names {
        if !shipped(name) {
            custom += 1;
        } else if installed.get(name).is_some_and(|files| as_shipped(&mods_dir().join(name), files)) {
            builtin.push(name.clone());
        } else {
            edited += 1;
        }
    }
    (builtin, edited, custom)
}

/// Exactly as installed: every file unchanged and none added.
fn as_shipped(dir: &Path, files: &Files) -> bool {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if e.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = e.path();
            if path.is_dir() {
                walk(root, &path, out);
            } else if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    let mut found = Vec::new();
    walk(dir, dir, &mut found);
    // gpui-shell writes these editor helpers when it loads a mod.
    found.retain(|f| !matches!(f.as_str(), "gpui-kit.d.ts" | "jsconfig.json") || files.contains_key(f));
    found.len() == files.len() && found.iter().all(|f| files.contains_key(f)) && untouched(dir, files)
}

/// File path (inside the mod) to content fingerprint.
type Files = std::collections::BTreeMap<String, String>;
/// Default mods Kavex installed, with the files as installed.
type Installed = std::collections::BTreeMap<String, Files>;

/// FNV-1a: stable across builds, unlike std's hasher.
pub(crate) fn fingerprint(bytes: &[u8]) -> String {
    let h = bytes.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100000001b3));
    format!("{h:016x}")
}

/// Remove a retired text asset only when it still matches a shipped version.
pub(crate) fn retire_shipped_file(path: &Path, versions: &[&str]) -> std::io::Result<bool> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    let hash = fingerprint(text.replace("\r\n", "\n").as_bytes());
    if !versions.contains(&hash.as_str()) {
        return Ok(false);
    }
    std::fs::remove_file(path)?;
    Ok(true)
}

#[test]
fn retired_text_assets_preserve_personal_edits() {
    let root = std::env::temp_dir().join(format!("kavex-retired-assets-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("preview.svg");
    let original = "<svg>\n</svg>\n";
    let hash = fingerprint(original.as_bytes());
    std::fs::write(&path, original.replace('\n', "\r\n")).unwrap();
    assert!(retire_shipped_file(&path, &[&hash]).unwrap());
    assert!(!path.exists());
    assert!(!retire_shipped_file(&path, &[&hash]).unwrap());
    let personal = "<svg>personal drawing</svg>\n";
    std::fs::write(&path, personal).unwrap();
    assert!(!retire_shipped_file(&path, &[&hash]).unwrap());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), personal);
    std::fs::remove_file(path).unwrap();
    std::fs::remove_dir(root).unwrap();
}

/// Whether every file Kavex installed is still there as installed.
fn untouched(dir: &Path, files: &Files) -> bool {
    files.iter().all(|(path, want)| std::fs::read(dir.join(path)).is_ok_and(|b| fingerprint(&b) == *want))
}

fn write_if_changed(path: &Path, content: impl AsRef<[u8]>) -> std::io::Result<()> {
    let content = content.as_ref();
    if std::fs::read(path).ok().as_deref() != Some(content) {
        std::fs::write(path, content)?;
    }
    Ok(())
}

/// Where a mod would like to go the first time it appears (mod.json).
#[derive(Deserialize, Default, Clone)]
pub struct Hint {
    #[serde(default)]
    pub place: Option<String>,
    #[serde(default)]
    pub size: Option<f32>,
}

#[derive(Clone)]
pub struct Found {
    pub id: String,
    pub dir: PathBuf,
    pub hint: Hint,
    pub stamp: SystemTime,
}

/// Every mod folder that has a main.js.
pub fn scan() -> Vec<Found> {
    let mut found = scan_dir(&mods_dir(), "");
    found.extend(scan_dir(&frame_dir(), "frame-"));
    found.sort_by(|a, b| a.id.cmp(&b.id));
    found
}

fn scan_dir(root: &Path, prefix: &str) -> Vec<Found> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| e.path().join("main.js").is_file())
        .filter_map(|e| {
            let id = format!("{prefix}{}", e.file_name().to_str()?);
            if id.starts_with('.') {
                return None;
            }
            let dir = e.path();
            let hint = std::fs::read_to_string(dir.join("mod.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
            let stamp = std::fs::read_dir(&dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|f| {
                    let name = f.file_name();
                    let name = name.to_string_lossy();
                    name != "jsconfig.json" && !name.ends_with(".d.ts")
                })
                .filter_map(|f| f.metadata().ok()?.modified().ok())
                .max()
                .unwrap_or(SystemTime::UNIX_EPOCH);
            Some(Found { id, dir, hint, stamp })
        })
        .collect()
}

/// What mods ask of the window.
pub enum Request {
    BrowserFocus { copy: u64, id: String },
    BrowserRelease { key: String },
    Run { name: String, args: Value },
    OpenOverlay { id: String, spec: Value },
    RevealTerminalNote { terminal: String, anchor: Option<String>, text: String, reply: async_channel::Sender<bool> },
    CloseOverlay { id: String },
    Refresh(Option<String>),
    /// From `kavex do` / `kavex status` (control.rs); answer on `reply`.
    Control { cmd: Value, reply: std::sync::mpsc::Sender<Value> },
}

static REQUESTS: OnceLock<async_channel::Sender<Request>> = OnceLock::new();

thread_local! {
    static FINAL_KILLS: RefCell<Option<(std::sync::Arc<crate::hc::Core>, std::time::Instant)>> = const { RefCell::new(None) };
}

/// The event loop stops before queued commands run at quit. Send final terminal
/// kills to the core now, bounded by the same deadline as the mod's cleanup.
pub fn final_cleanup(core: std::sync::Arc<crate::hc::Core>, deadline: std::time::Instant, body: impl FnOnce()) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) { FINAL_KILLS.with_borrow_mut(|slot| { slot.take(); }); }
    }
    FINAL_KILLS.with_borrow_mut(|slot| {
        assert!(slot.is_none(), "nested final cleanup");
        *slot = Some((core, deadline));
    });
    let _reset = Reset;
    body();
}

/// Navigation order set by the mod that lists agents, with stale entries removed and new agents appended.
pub fn agent_order(available: Vec<String>) -> Vec<String> {
    AGENT_ORDER.with(|s| {
        let mut order = Vec::new();
        for addr in s.borrow().iter().chain(available.iter()) {
            if available.contains(addr) && !order.contains(addr) {
                order.push(addr.clone());
            }
        }
        order
    })
}

pub fn shared(key: &str) -> Option<Value> {
    with_shared(|s| s.values.get(key).cloned())
}

/// Sets a value every mod can read (persisted in shared.json); mods that read `key` re-render.
pub fn set_shared(key: String, value: Value) {
    if with_shared(|s| s.set(key.clone(), value)) {
        request(Request::Refresh(Some(key)));
    }
}

fn with_shared<R>(f: impl FnOnce(&mut SharedStore) -> R) -> R {
    SHARED.with_borrow_mut(|slot| f(slot.get_or_insert_with(|| SharedStore::load(app_dir().join("shared.json")))))
}

/// Called after mod close handlers, so their last changes reach disk before exit.
pub fn finish_shared() {
    SHARED.with_borrow_mut(|slot| {
        if let Some(store) = slot {
            store.finish();
        }
    });
}

struct SharedStore {
    values: serde_json::Map<String, Value>,
    path: PathBuf,
    writable: bool,
    writer: Option<(std::sync::mpsc::Sender<(String, Value)>, std::thread::JoinHandle<()>)>,
}

impl SharedStore {
    fn load(path: PathBuf) -> Self {
        let mut writable = true;
        let values = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(values) => values,
                Err(error) => {
                    let backup = crate::window::aside(&path, "corrupt");
                    match std::fs::rename(&path, &backup) {
                        Ok(()) => tracing::warn!("{} is invalid ({error}); kept in {}", path.display(), backup.display()),
                        Err(e) => {
                            writable = false;
                            tracing::warn!("{} is invalid ({error}); cannot keep it aside: {e}; shared persistence disabled", path.display());
                        }
                    }
                    serde_json::Map::new()
                }
            },
            Err(error) => {
                if error.kind() != std::io::ErrorKind::NotFound {
                    writable = false;
                    tracing::warn!("cannot read {}: {error}; shared persistence disabled", path.display());
                }
                serde_json::Map::new()
            }
        };
        Self { values, path, writable, writer: None }
    }

    fn set(&mut self, key: String, value: Value) -> bool {
        if self.values.get(&key) == Some(&value) {
            return false;
        }
        let persisted = self.writable.then(|| (key.clone(), value.clone()));
        self.values.insert(key, value);
        if let Some(update) = persisted {
            let initial = &self.values;
            let path = &self.path;
            let (writer, _) = self.writer.get_or_insert_with(|| shared_writer(path.clone(), initial.clone()));
            if let Err(error) = writer.send(update) {
                tracing::warn!("shared writer stopped: {error}");
            }
        }
        true
    }

    fn finish(&mut self) {
        if let Some((sender, worker)) = self.writer.take() {
            drop(sender);
            if worker.join().is_err() {
                tracing::warn!("shared writer stopped before saving finished");
            }
        }
    }
}

fn shared_writer(path: PathBuf, mut values: serde_json::Map<String, Value>) -> (std::sync::mpsc::Sender<(String, Value)>, std::thread::JoinHandle<()>) {
    let (tx, rx) = std::sync::mpsc::channel::<(String, Value)>();
    let worker = std::thread::spawn(move || {
        while let Ok((k, v)) = rx.recv() {
            values.insert(k, v);
            // A burst needs only its newest snapshot. Never let an older write land last.
            for (k, v) in rx.try_iter() {
                values.insert(k, v);
            }
            let text = serde_json::to_string(&values).expect("shared values encode as JSON");
            if let Err(error) = crate::persist::write_atomic(&path, text) {
                tracing::warn!("cannot write {}: {error}", path.display());
            }
        }
    });
    (tx, worker)
}

pub fn request_sender() -> Option<async_channel::Sender<Request>> {
    REQUESTS.get().cloned()
}

pub fn request(r: Request) {
    if let Some(tx) = REQUESTS.get() {
        let _ = tx.try_send(r);
    }
}

thread_local! {
    /// Snapshots the window publishes; mods read them synchronously and
    /// re-render when they change.
    static SNAPSHOT: RefCell<Snapshot> = RefCell::new(Snapshot::default());
    static AGENT_ORDER: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static SHARED: RefCell<Option<SharedStore>> = const { RefCell::new(None) };
    /// Where key commands for each loaded copy go: (copy, mod, sender).
    static COMMANDS: RefCell<Vec<(u64, String, async_channel::Sender<String>)>> = const { RefCell::new(Vec::new()) };
    /// The copies on screen: only they get commands (a hidden copy kept alive must
    /// not act on the person's keys).
    static SHOWN_COPIES: RefCell<std::collections::HashSet<u64>> = RefCell::new(std::collections::HashSet::new());
    static COPY_SEQ: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static OVERLAY_SEQ: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

struct Cached {
    raw: Value,
    host: HostValue,
}

impl Cached {
    fn new(raw: Value) -> Self {
        let host = to_host(&raw);
        Self { raw, host }
    }

    fn set(&mut self, v: Value) -> bool {
        if self.raw == v {
            return false;
        }
        self.host = to_host(&v);
        self.raw = v;
        true
    }
}

pub struct Snapshot {
    layout: Cached,
    spaces: Cached,
    machines: Cached,
    agents: Cached,
    /// Every pane: { pane, terminal, tab, title, cwd, branch, status, app, focused, zoomed }.
    panes: Cached,
    terminals: Cached,
    focused: Cached,
    /// Floating blocks by id: { edge, align, vertical }.
    floats: Cached,
    /// { platform, titlebar, buttons, maximized, fullscreen, active }.
    window: Cached,
}

impl Default for Snapshot {
    /// Lists start empty, never null, so mods can map over them right away.
    fn default() -> Self {
        Snapshot {
            layout: Cached::new(Value::Null),
            spaces: Cached::new(json!([])),
            machines: Cached::new(json!([])),
            agents: Cached::new(json!([])),
            panes: Cached::new(json!([])),
            terminals: Cached::new(json!([])),
            focused: Cached::new(Value::Null),
            floats: Cached::new(json!({})),
            window: Cached::new(Value::Null),
        }
    }
}

/// Replaces one part of the snapshot only if it changed, without cloning.
fn publish_field(select: impl FnOnce(&mut Snapshot) -> &mut Cached, v: Value) -> bool {
    SNAPSHOT.with(|s| select(&mut s.borrow_mut()).set(v))
}

/// Reports which layout parts differ between two layout trees so sidebar mods
/// stay clean on docked-panel changes (`panel.hidden`, `panel-body.active`,
/// `panel.size`) and panel mods only refresh on `panel.size` (expand/shrink
/// button state), not on clean show/hide/tab-switch.
fn diff_layout_parts(a: &Value, b: &Value) -> u16 {
    if a == b {
        return 0;
    }
    match (a, b) {
        (Value::Object(ma), Value::Object(mb)) => {
            let id = ma.get("id").and_then(Value::as_str);
            if id != mb.get("id").and_then(Value::as_str) {
                return part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE;
            }
            let mut bits = 0u16;
            let classify = |k: &str| match (id, k) {
                (Some("panel"), "hidden") | (Some("panel-body"), "active") => Some(part::LAYOUT_PANEL),
                (Some("panel"), "size") => Some(part::LAYOUT_PANEL_SIZE),
                _ => None,
            };
            for (k, va) in ma {
                match mb.get(k) {
                    Some(vb) if va == vb => {}
                    Some(vb) => {
                        if let Some(bit) = classify(k) {
                            bits |= bit;
                        } else {
                            bits |= diff_layout_parts(va, vb);
                        }
                    }
                    None => {
                        bits |= classify(k).unwrap_or(part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE);
                    }
                }
                if bits == (part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE) {
                    return bits;
                }
            }
            for k in mb.keys() {
                if !ma.contains_key(k) {
                    bits |= classify(k).unwrap_or(part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE);
                }
            }
            bits
        }
        (Value::Array(la), Value::Array(lb)) if la.len() == lb.len() => {
            let mut bits = 0u16;
            for (x, y) in la.iter().zip(lb) {
                bits |= diff_layout_parts(x, y);
                if bits == (part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE) {
                    return bits;
                }
            }
            bits
        }
        _ => part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE,
    }
}

pub fn publish_layout(layout: &Node) -> u16 {
    let v = serde_json::to_value(layout).unwrap_or(Value::Null);
    SNAPSHOT.with(|s| {
        let mut s = s.borrow_mut();
        let bits = diff_layout_parts(&s.layout.raw, &v);
        if bits == 0 {
            return 0;
        }
        s.layout.host = to_host(&v);
        s.layout.raw = v;
        bits
    })
}
pub fn publish_machines(v: Value) -> bool {
    publish_field(|s| &mut s.machines, v)
}
pub fn publish_spaces(v: Value) -> bool {
    publish_field(|s| &mut s.spaces, v)
}
pub fn publish_agents(v: Value) -> bool {
    publish_field(|s| &mut s.agents, v)
}
pub fn publish_panes(v: Value) -> bool {
    publish_field(|s| &mut s.panes, v)
}
pub fn publish_terminals(v: Value) -> bool {
    publish_field(|s| &mut s.terminals, v)
}
pub fn terminal_address(word: &str, source: &str) -> Option<String> {
    SNAPSHOT.with(|s| {
        let s = s.borrow();
        let live = s.terminals.raw.as_array()?;
        crate::links::terminal_address(word, source, live.iter().filter_map(|t| t["address"].as_str()))
    })
}

pub fn publish_floats(v: Value) -> bool {
    publish_field(|s| &mut s.floats, v)
}
pub fn publish_window(v: Value) -> bool {
    publish_field(|s| &mut s.window, v)
}
pub fn publish_focused(v: Value) -> bool {
    publish_field(|s| &mut s.focused, v)
}

/// Parts of the snapshot, as bits: what changed in a publish, and what a copy
/// has read. A copy is refreshed for a change to a part it has read.
pub mod part {
    pub const LAYOUT: u16 = 1;
    pub const MACHINES: u16 = 1 << 1;
    pub const SPACES: u16 = 1 << 2;
    pub const AGENTS: u16 = 1 << 3;
    pub const PANES: u16 = 1 << 4;
    pub const TERMINALS: u16 = 1 << 5;
    pub const FOCUSED: u16 = 1 << 6;
    pub const FLOATS: u16 = 1 << 7;
    pub const WINDOW: u16 = 1 << 8;
    pub const LAYOUT_PANEL: u16 = 1 << 9;
    pub const LAYOUT_PANEL_SIZE: u16 = 1 << 10;
}

thread_local! {
    /// The parts each copy has ever read, by copy number (`prepare_load`).
    /// Kept once read: a copy that read agents in a timer still sees each change.
    static READS: RefCell<std::collections::HashMap<u64, u16>> = RefCell::new(std::collections::HashMap::new());
    /// The `shared(key)` keys each copy has ever read, so `setShared(k, v)`
    /// refreshes only the mods that depend on `k`.
    static SHARED_READS: RefCell<std::collections::HashMap<u64, std::collections::HashSet<String>>> = RefCell::new(std::collections::HashMap::new());
    /// Revision-cached HostValue conversions for `theme()` and `settings()`.
    static SETTINGS_HOST_CACHE: RefCell<(u64, HostValue, HostValue)> = RefCell::new((0, HostValue::Null, HostValue::Null));
}

fn read(copy: u64, part: u16, f: impl FnOnce(&Snapshot) -> &Cached) -> HostValue {
    READS.with(|r| *r.borrow_mut().entry(copy).or_default() |= part);
    SNAPSHOT.with(|s| f(&s.borrow()).host.clone())
}

/// Whether copy `copy` has read any of `parts`.
pub fn reads(copy: u64, parts: u16) -> bool {
    READS.with(|r| r.borrow().get(&copy).is_some_and(|read| read & parts != 0))
}

/// Whether copy `copy` has read shared key `key`.
pub fn reads_shared(copy: u64, key: &str) -> bool {
    SHARED_READS.with(|r| r.borrow().get(&copy).is_some_and(|keys| keys.contains(key)))
}

/// A copy that closed reads nothing more.
pub fn forget_reads(copy: u64) {
    READS.with(|r| r.borrow_mut().remove(&copy));
    SHARED_READS.with(|r| r.borrow_mut().remove(&copy));
}

/// Delivers `command` to every shown copy of `mod`. Returns whether any listens.
pub fn send_command(name: &str, command: &str) -> bool {
    let shown = SHOWN_COPIES.with(|s| s.borrow().clone());
    COMMANDS.with(|c| {
        let mut c = c.borrow_mut();
        c.retain(|(_, _, tx)| !tx.is_closed());
        let mut any = false;
        for (copy, p, tx) in c.iter() {
            if p == name && shown.contains(copy) {
                any |= tx.try_send(command.to_owned()).is_ok();
            }
        }
        any
    })
}

/// The copies on screen now (`prepare_load` numbers them).
pub fn set_shown_copies(copies: std::collections::HashSet<u64>) {
    SHOWN_COPIES.with(|s| *s.borrow_mut() = copies);
}

/// A retained host element can first mount after the layout published visibility.
pub fn copy_is_shown(copy: u64) -> bool {
    SHOWN_COPIES.with(|shown| shown.borrow().contains(&copy))
}

pub fn new_overlay_id() -> String {
    OVERLAY_SEQ.with(|s| {
        s.set(s.get() + 1);
        format!("o{}", s.get())
    })
}

/// One loaded copy of a mod: which folder, with which props.
#[derive(Clone, Debug, PartialEq)]
pub struct Instance {
    pub name: String,
    pub props: Value,
}

impl Instance {
    pub fn key(&self) -> String {
        if self.props.is_null() { self.name.clone() } else { format!("{}{}", self.name, self.props) }
    }
}

pub fn to_host(v: &Value) -> HostValue {
    match v {
        Value::Null => HostValue::Null,
        Value::Bool(b) => HostValue::Bool(*b),
        Value::Number(n) => HostValue::Number(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => HostValue::Str(s.clone()),
        Value::Array(a) => HostValue::Array(a.iter().map(to_host).collect()),
        Value::Object(o) => HostValue::Object(o.iter().map(|(k, v)| (k.clone(), to_host(v))).collect()),
    }
}

pub fn from_host(v: &HostValue) -> Value {
    match v {
        HostValue::Null => Value::Null,
        HostValue::Bool(b) => Value::Bool(*b),
        HostValue::Number(n) if n.fract() == 0.0 && n.abs() < 9e15 => Value::from(*n as i64),
        HostValue::Number(n) => serde_json::Number::from_f64(*n).map_or(Value::Null, Value::Number),
        HostValue::Str(s) => Value::String(s.clone()),
        HostValue::Array(a) => Value::Array(a.iter().map(from_host).collect()),
        HostValue::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), from_host(v))).collect()),
    }
}

pub const DECLARATIONS: &str = include_str!("../defaults/herdr.d.ts");

fn strings(v: Option<&HostValue>) -> Vec<String> {
    v.and_then(HostValue::as_array).map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

fn opt_str(v: Option<&HostValue>, key: &str) -> Option<String> {
    v.and_then(|o| o.get(key)).and_then(HostValue::as_str).map(str::to_owned)
}

const EXEC_LIMIT: Duration = Duration::from_secs(30);
const EXEC_OUTPUT: u64 = 8 << 20;

fn run_blocking(command: &str, args: &[String], cwd: Option<String>) -> Result<(i32, String, String), String> {
    use std::io::Read;
    let _span = crate::bench::events_on().then(|| crate::bench::named_span("exec", &format!("{command} {}", args.first().map(String::as_str).unwrap_or(""))));
    let mut child = crate::spawn::command(command)
        .args(args)
        .current_dir(cwd.map(PathBuf::from).unwrap_or_else(home))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run {command}: {e}"))?;
    // Bounded: a chatty command can't fill memory; the rest is drained and dropped.
    let (eof_tx, eof_rx) = std::sync::mpsc::channel::<()>();
    let drain = |r: Box<dyn Read + Send>, notify: Option<std::sync::mpsc::Sender<()>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut r = r;
            let _ = (&mut r).take(EXEC_OUTPUT).read_to_end(&mut buf);
            let _ = std::io::copy(&mut r, &mut std::io::sink());
            if let Some(tx) = notify {
                let _ = tx.send(());
            }
            String::from_utf8_lossy(&buf).into_owned()
        })
    };
    let out = drain(Box::new(child.stdout.take().unwrap()), Some(eof_tx));
    let err = drain(Box::new(child.stderr.take().unwrap()), None);
    let start = std::time::Instant::now();
    let mut poll_ms = 1u64;
    let mut eof_seen = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() > EXEC_LIMIT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{command} took longer than 30 s and was stopped"));
            }
            Ok(None) => {
                let wait = Duration::from_millis(poll_ms);
                if !eof_seen && eof_rx.recv_timeout(wait).is_ok() {
                    eof_seen = true;
                    poll_ms = 1;
                } else {
                    if eof_seen {
                        std::thread::sleep(wait);
                    }
                    poll_ms = (poll_ms * 2).min(10);
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    Ok((status.code().unwrap_or(-1), out.join().unwrap_or_default(), err.join().unwrap_or_default()))
}

/// Runs a program on another machine through the core's exec: its exact output.
pub fn run_remote(machine: &str, command: &str, args: &[String], cwd: Option<String>) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    use base64::Engine;
    let mut hc_args: Vec<String> = vec!["exec".into(), "--json".into(), "--on".into(), machine.into(), "--timeout".into(), EXEC_LIMIT.as_secs().to_string()];
    if let Some(c) = cwd {
        hc_args.extend(["--cwd".into(), c]);
    }
    hc_args.push("--".into());
    hc_args.push(command.into());
    hc_args.extend(args.iter().cloned());
    let (_, out, err) = run_blocking("hc", &hc_args, None)?;
    let v: Value = serde_json::from_str(out.trim()).or_else(|_| serde_json::from_str(err.trim())).map_err(|_| format!("hc exec: {}", err.trim()))?;
    if let Some(e) = v.get("error") {
        return Err(e.get("message").and_then(Value::as_str).unwrap_or("hc exec failed").to_owned());
    }
    if v.get("timed_out").and_then(Value::as_bool) == Some(true) {
        return Err(format!("{command} took longer than {} s on {machine} and was stopped", EXEC_LIMIT.as_secs()));
    }
    let bytes = |k: &str| base64::engine::general_purpose::STANDARD.decode(v.get(k).and_then(Value::as_str).unwrap_or_default()).map_err(|e| e.to_string());
    let code = v.get("code").and_then(Value::as_i64).map_or(-1, |c| c as i32);
    Ok((code, bytes("stdout")?, bytes("stderr")?))
}

/// A program's output here, if it ran (for the app's own checks).
pub fn run_here(command: &str, args: &[String]) -> Option<String> {
    run_blocking(command, args, None).ok().map(|(_, out, _)| out)
}

/// A program's output on another machine, if it ran.
pub fn run_on(machine: &str, command: &str, args: &[String]) -> Option<String> {
    run_remote(machine, command, args, None).ok().map(|(_, out, _)| String::from_utf8_lossy(&out).into_owned())
}

/// The agents a machine can start (`knownAgents()`), asked at most once a minute.
fn known_agents(on: Option<String>, list: Vec<Value>) -> Value {
    type InstalledCache = std::collections::HashMap<Option<String>, (std::time::Instant, Vec<String>, Vec<String>)>;
    static SEEN: std::sync::Mutex<Option<InstalledCache>> = std::sync::Mutex::new(None);
    let commands: Vec<String> = list.iter().filter_map(|a| a["run"][0].as_str().map(str::to_owned)).collect();
    let cached = SEEN.lock().ok().and_then(|s| s.as_ref()?.get(&on).filter(|(at, checked, _)| at.elapsed().as_secs() < 60 && checked == &commands).map(|(_, _, v)| v.clone()));
    let have = cached.unwrap_or_else(|| {
        let found = crate::programs::installed(&commands, on.as_deref());
        if let Ok(mut s) = SEEN.lock() {
            s.get_or_insert_with(std::collections::HashMap::new).insert(on.clone(), (std::time::Instant::now(), commands, found.clone()));
        }
        found
    });
    Value::Array(
        list.into_iter()
            .map(|mut a| {
                let run = a["run"][0].as_str().unwrap_or_default().to_owned();
                a["installed"] = json!(have.contains(&run));
                a
            })
            .collect(),
    )
}

/// A text file on another machine: `cat`, or `type` where there is none (Windows).
fn read_remote(machine: &str, path: &str) -> Result<Option<String>, String> {
    let (code, out, _) = match run_remote(machine, "cat", &["--".into(), path.into()], None) {
        Err(e) if e.contains("cannot start") => run_remote(machine, "cmd", &["/d".into(), "/c".into(), "type".into(), path.replace('/', "\\")], None)?,
        r => r?,
    };
    if code != 0 {
        return Ok(None);
    }
    if out.len() as u64 > crate::mod_files::LIMIT {
        return Err("Text file exceeds 1 MiB".into());
    }
    Ok(Some(String::from_utf8_lossy(&out).into_owned()))
}

fn exec_future(command: String, args: Vec<String>, cwd: Option<String>, on: Option<String>) -> impl std::future::Future<Output = Result<HostValue, HostError>> + Send {
    let (tx, rx) = async_channel::bounded(1);
    std::thread::spawn(move || {
        let r = match on {
            Some(m) => run_remote(&m, &command, &args, cwd).map(|(c, o, e)| (c, String::from_utf8_lossy(&o).into_owned(), String::from_utf8_lossy(&e).into_owned())),
            None => run_blocking(&command, &args, cwd),
        };
        let _ = tx.send_blocking(r);
    });
    async move {
        let (code, stdout, stderr) = rx.recv().await.map_err(|_| HostError::new("the command was lost"))?.map_err(HostError::new)?;
        Ok(HostObject::new().field("code", code as f64).field("stdout", stdout).field("stderr", stderr).into())
    }
}

fn system_snapshot_future() -> impl std::future::Future<Output = Result<HostValue, HostError>> + Send {
    let (tx, rx) = async_channel::bounded(1);
    std::thread::spawn(move || {
        let _span = crate::bench::events_on().then(|| crate::bench::span("system:snapshot"));
        let _ = tx.send_blocking(crate::system_snapshot::snapshot());
    });
    async move {
        match rx.recv().await.map_err(|_| HostError::new("the snapshot was lost"))?.map_err(HostError::new)? {
            Some(v) => Ok(to_host(&v)),
            None => Ok(HostValue::Null),
        }
    }
}

fn module(inst: Instance, copy: u64) -> HostModule {
    let props = inst.props.clone();
    let props_host = to_host(&props);
    let feedback_frame = inst.name == "frame-feedback";
    let notes_picker = inst.name == "agents" && inst.props["notes"] == "browse";
    let feedback_from = inst.props.get("from").and_then(Value::as_str).unwrap_or("person").to_owned();
    let feedback_layout = inst.props.get("layout").and_then(Value::as_str).unwrap_or("other").to_owned();
    let (cmd_tx, commands) = async_channel::unbounded::<String>();
    COMMANDS.with(|c| c.borrow_mut().push((copy, inst.name.clone(), cmd_tx)));
    let browser = inst.name == "browser" || inst.name.starts_with("browser-");
    let layout_part = match inst.name.as_str() {
        "agents" | "spaces" | "workspace-chrome" => part::LAYOUT,
        "files" | "changes" => part::LAYOUT | part::LAYOUT_PANEL_SIZE,
        _ => part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE,
    };
    let module = HostModule::new("herdr")
        .declarations(DECLARATIONS)
        .async_function("exec", |a| {
            let command = a.string(0)?.to_owned();
            Ok(exec_future(command, strings(a.get(1)), opt_str(a.get(2), "cwd"), opt_str(a.get(2), "on")))
        })
        .async_function("readTextFile", |a| {
            let path = a.string(0)?.to_owned();
            let on = opt_str(a.get(1), "on");
            Ok(crate::mod_files::read_with(move || match on {
                Some(m) => read_remote(&m, &path),
                None => crate::mod_files::read(Path::new(&path)),
            }))
        })
        .async_function("writeTextFile", |a| {
            let expected = a.get(2).and_then(|v| match v { HostValue::Str(s) => Some(s.clone()), _ => None });
            Ok(crate::mod_files::write_text(a.string(0)?.to_owned(), a.string(1)?.to_owned(), expected))
        })
        .async_function("revealTerminalNote", move |a| {
            if !notes_picker {
                return Err(HostError::new("Only the session notes picker can reveal a terminal note."));
            }
            let terminal = a.string(0)?.to_owned();
            let anchor = a.get(1).and_then(|v| match v { HostValue::Str(s) => Some(s.clone()), _ => None });
            let text = a.string(2)?.to_owned();
            let (reply, result) = async_channel::bounded(1);
            request(Request::RevealTerminalNote { terminal, anchor, text, reply });
            Ok(async move { Ok(HostValue::Bool(result.recv().await.unwrap_or(false))) })
        })
        .async_function("hc", |a| Ok(exec_future("hc".into(), strings(a.get(0)), None, None)))
        .async_function("systemSnapshot", |_| Ok(system_snapshot_future()))
        .function("home", |_| Ok(home().to_string_lossy().into_owned().into()))
        .function("appHome", |_| Ok(app_dir().to_string_lossy().into_owned().into()))
        .function("fonts", |_| {
            Ok(FONTS_HOST
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| HostValue::Array(FONTS.lock().unwrap().iter().map(|s| HostValue::Str(s.clone())).collect())))
        })
        .function("updates", |_| Ok(to_host(&crate::update::status())))
        .function("presentUpdateNotes", |a| {
            crate::update_notes::presented(&strings(a.get(0)));
            Ok(HostValue::Null)
        })
        .function("telemetry", |_| Ok(to_host(&crate::telemetry::status())))
        .function("feedbackPreview", move |a| {
            let images = a.get(2).and_then(|v| match v { HostValue::Number(n) => Some(*n as usize), _ => None }).unwrap_or(0);
            let body = crate::feedback::draft(a.string(0)?, a.string(1)?, images, &feedback_from, &feedback_layout);
            Ok(to_host(&json!({ "body": body, "available": crate::feedback::available() })))
        })
        .function("feedbackPasteImage", move |_| {
            if !feedback_frame { return Err(HostError::new("feedback screenshots are frame-only")); }
            let bytes = gpui_shell::with_current_app(|cx| {
                cx.read_from_clipboard()?.entries().iter().find_map(|e| match e {
                    gpui::ClipboardEntry::Image(i) => Some(i.bytes.clone()),
                    _ => None,
                })
            }).flatten();
            Ok(match bytes {
                None => HostValue::Null,
                Some(b) => to_host(&match crate::feedback::attach(&b) { Ok(path) => json!({ "path": path }), Err(e) => json!({ "error": e }) }),
            })
        })
        .function("feedbackAttachImages", move |a| {
            if !feedback_frame { return Err(HostError::new("feedback screenshots are frame-only")); }
            let paths = strings(a.get(0)).into_iter().map(std::path::PathBuf::from).collect::<Vec<_>>();
            Ok(to_host(&json!(crate::feedback::attach_files(&paths))))
        })
        .async_function("feedbackPickImages", move |_| {
            if !feedback_frame { return Err(HostError::new("feedback screenshots are frame-only")); }
            let picked = gpui_shell::with_current_app(|cx| cx.prompt_for_paths(gpui::PathPromptOptions {
                files: true, directories: false, multiple: true, prompt: Some("Add".into()),
            })).ok_or_else(|| HostError::new("no window to pick from"))?;
            Ok(async move {
                let paths = picked.await.ok().and_then(Result::ok).flatten().unwrap_or_default();
                let out = crate::feedback::attach_files(&paths);
                Ok(to_host(&Value::Array(out)))
            })
        })
        .async_function("knownAgents", |a| {
            let on = opt_str(a.get(0), "on");
            // The table is loaded on the window thread; workers have only defaults.
            let list = crate::programs::startable();
            let (tx, rx) = async_channel::bounded(1);
            std::thread::spawn(move || {
                let _ = tx.send_blocking(known_agents(on, list));
            });
            Ok(async move { Ok(to_host(&rx.recv().await.unwrap_or(Value::Array(Vec::new())))) })
        })
        .async_function("pickFolder", |a| {
            let prompt = a.get(0).map(from_host).and_then(|v| v.get("prompt").and_then(Value::as_str).map(str::to_owned)).unwrap_or_else(|| "Open".into());
            let picked = gpui_shell::with_current_app(|cx| cx.prompt_for_paths(gpui::PathPromptOptions {
                files: false, directories: true, multiple: false, prompt: Some(prompt.into()),
            })).ok_or_else(|| HostError::new("no window to pick from"))?;
            Ok(async move {
                let path = picked.await.ok().and_then(Result::ok).flatten().and_then(|p| p.into_iter().next());
                Ok(path.map(|p| HostValue::Str(p.to_string_lossy().into_owned())).unwrap_or(HostValue::Null))
            })
        })
        .function("feedbackClearImages", move |_| {
            if feedback_frame { crate::feedback::clear_shots(); }
            Ok(HostValue::Null)
        })
        .async_function("sendFeedback", move |a| {
            if !feedback_frame { return Err(HostError::new("sending feedback is frame-only")); }
            let body = from_host(a.value(0)?);
            let shots: Vec<String> = from_host(a.value(1).unwrap_or(&HostValue::Null)).as_array()
                .map(|l| l.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()).unwrap_or_default();
            Ok(async move {
                Ok(match crate::feedback::send(body, shots).await {
                    Ok(()) => HostValue::Null,
                    Err(why) => HostValue::Str(why),
                })
            })
        })
        .function("playSound", |a| {
            crate::sound::play(a.string(0)?);
            Ok(HostValue::Null)
        })
        .function("run", |a| {
            let name = a.string(0)?.to_owned();
            let args = a.get(1).map(from_host).unwrap_or(Value::Null);
            if let Some(command) = crate::commands::find(&name) {
                crate::commands::validate_args(command, &args).map_err(HostError::new)?;
            }
            let final_kill = (name == "terminal.kill").then(|| FINAL_KILLS.with_borrow(Clone::clone)).flatten();
            if let Some((core, deadline)) = final_kill {
                if let Err(error) = core.call_timeout(&name, args, deadline.saturating_duration_since(std::time::Instant::now())) {
                    tracing::warn!("final terminal.kill: {error:#}");
                }
            } else {
                request(Request::Run { name, args });
            }
            Ok(HostValue::Null)
        })
        .function("spaces", move |_| Ok(read(copy, part::SPACES, |s| &s.spaces)))
        .function("machines", move |_| Ok(read(copy, part::MACHINES, |s| &s.machines)))
        .function("agents", move |_| Ok(read(copy, part::AGENTS, |s| &s.agents)))
        .function("panes", move |_| Ok(read(copy, part::PANES, |s| &s.panes)))
        .function("setAgentOrder", |a| {
            AGENT_ORDER.with(|s| *s.borrow_mut() = strings(a.get(0)));
            Ok(HostValue::Null)
        })
        .function("terminals", move |_| Ok(read(copy, part::TERMINALS, |s| &s.terminals)))
        .function("focused", move |_| Ok(read(copy, part::FOCUSED, |s| &s.focused)))
        .function("layout", move |_| Ok(read(copy, layout_part, |s| &s.layout)))
        .function("layouts", |_| Ok(to_host(&json!(crate::window::layout_names()))))
        .function("commands", |_| {
            static COMMANDS_HOST: OnceLock<HostValue> = OnceLock::new();
            let v = COMMANDS_HOST.get_or_init(|| {
                let list: Vec<Value> = crate::commands::COMMANDS
                    .iter()
                    .map(|c| {
                        let args: Vec<Value> = c.args.iter().map(|a| json!({ "name": a.name, "required": a.required })).collect();
                        json!({ "name": c.name, "args": args, "about": c.about })
                    })
                    .collect();
                to_host(&Value::Array(list))
            });
            Ok(v.clone())
        })
        .function("window", move |_| Ok(read(copy, part::WINDOW, |s| &s.window)))
        .function("theme", |_| {
            let rev = crate::settings::revision();
            Ok(SETTINGS_HOST_CACHE.with(|cache| {
                let mut cache = cache.borrow_mut();
                if cache.0 != rev {
                    cache.0 = rev;
                    cache.1 = to_host(&serde_json::to_value(&*crate::settings::theme()).unwrap_or(Value::Null));
                    cache.2 = to_host(&serde_json::to_value(&*crate::settings::get()).unwrap_or(Value::Null));
                }
                cache.1.clone()
            }))
        })
        .function("settings", |_| {
            let rev = crate::settings::revision();
            Ok(SETTINGS_HOST_CACHE.with(|cache| {
                let mut cache = cache.borrow_mut();
                if cache.0 != rev {
                    cache.0 = rev;
                    cache.1 = to_host(&serde_json::to_value(&*crate::settings::theme()).unwrap_or(Value::Null));
                    cache.2 = to_host(&serde_json::to_value(&*crate::settings::get()).unwrap_or(Value::Null));
                }
                cache.2.clone()
            }))
        })
        .function("keys", |_| {
            let list: Vec<Value> = crate::keys::listing().into_iter().map(|(s, k, a)| json!({ "section": s, "keys": k, "action": a })).collect();
            Ok(to_host(&Value::Array(list)))
        })
        .function("openOverlay", |a| {
            let mut spec = from_host(a.value(0)?);
            if spec.get("mod").is_none()
                && let Some(old) = spec.get("piece").cloned()
            {
                spec["mod"] = old;
            }
            if spec.get("mod").and_then(Value::as_str).is_none() && !spec.get("layout").is_some_and(Value::is_object) {
                return Err(HostError::new("openOverlay needs { mod: \"<folder>\" } or { layout: {...} }"));
            }
            let id = new_overlay_id();
            request(Request::OpenOverlay { id: id.clone(), spec });
            Ok(id.into())
        })
        .function("closeOverlay", |a| {
            request(Request::CloseOverlay { id: a.string(0)?.to_owned() });
            Ok(HostValue::Null)
        })
        .function("notify", |a| {
            let id = new_overlay_id();
            let n = from_host(a.value(0)?);
            request(Request::OpenOverlay { id: id.clone(), spec: json!({ "kind": "toast", "notification": n }) });
            Ok(id.into())
        })
        .function("placement", {
            let float = props.get("float").and_then(Value::as_str).map(str::to_owned);
            move |_| {
                Ok(float.as_ref().map_or(HostValue::Null, |id| {
                    READS.with(|r| *r.borrow_mut().entry(copy).or_default() |= part::FLOATS);
                    SNAPSHOT.with(|s| s.borrow().floats.raw.get(id).map(to_host).unwrap_or(HostValue::Null))
                }))
            }
        })
        .function("props", move |_| Ok(props_host.clone()))
        .function("shared", move |a| {
            let k = a.string(0)?;
            if k == "browser.open" {
                return Ok(crate::browser::opening(copy).as_ref().map(to_host).unwrap_or(HostValue::Null));
            }
            SHARED_READS.with(|r| {
                let mut map = r.borrow_mut();
                let entry = map.entry(copy).or_default();
                if !entry.contains(k) {
                    entry.insert(k.to_owned());
                }
            });
            Ok(with_shared(|s| s.values.get(k).map(to_host).unwrap_or(HostValue::Null)))
        })
        .function("setShared", |a| {
            set_shared(a.string(0)?.to_owned(), from_host(a.value(1)?));
            Ok(HostValue::Null)
        })
        .async_function("watchFolder", |a| {
            let path = a.string(0)?.to_owned();
            Ok(async move { crate::files::next_change(path).await.map(|v| to_host(&json!(v))).map_err(HostError::new) })
        })
        .async_function("nextCommand", move |_| {
            let rx = commands.clone();
            Ok(async move { rx.recv().await.map(HostValue::Str).map_err(|_| HostError::new("kavex is shutting down")) })
        });
    crate::browser::attach(module, copy, browser)
}

/// The runtime's base layer, themed from settings.json.
pub fn init(cx: &mut App) {
    gpui_shell::init(cx);
    apply_theme(cx);
}

/// How opaque a text field's selection is over the accent.
const SELECTION_ALPHA: f32 = 0.3;

/// Maps the theme onto the tokens mods read through `cx.theme().colors`.
pub fn apply_theme(cx: &mut App) {
    let t = crate::settings::theme();
    let g = |k: &str| t.get(k).cloned().unwrap_or_default();
    let palette = json!({
        "background": g("background"), "foreground": g("foreground"),
        "surface": g("surface"), "surface_foreground": g("foreground"),
        "primary": g("accent"), "primary_foreground": g("accent_foreground"),
        "secondary": g("raised"), "secondary_foreground": g("foreground"),
        "muted": g("raised"), "muted_foreground": g("muted"),
        "accent": g("hover"), "accent_foreground": g("foreground"),
        "destructive": g("blocked"), "destructive_foreground": g("background"),
        "border": g("border"), "input": g("input"), "ring": g("ring"),
    });
    match serde_json::from_value::<gpui_base::ColorTokens>(palette) {
        Ok(mut colors) => {
            // Selected text in a field shows in the accent (Settings can change it), translucent
            // so the text still reads. Terminals keep the theme's own `selection`.
            colors.selection = colors.primary.alpha(SELECTION_ALPHA);
            let theme = gpui_base::Theme::global_mut(cx);
            theme.appearance = if crate::settings::get().dark { gpui_base::ThemeAppearance::Dark } else { gpui_base::ThemeAppearance::Light };
            theme.scrollbar = scrollbar_theme(&colors, theme.scrollbar.mode());
            theme.tokens.colors = colors;
        }
        Err(e) => tracing::error!("theme did not map onto mod tokens: {e}"),
    }
}

/// Every mod scrollbar: a slim pill that sits clear of the edge, faint at rest, widening
/// under the pointer and taking the accent while dragged. gpui-base's own default is a
/// square-cornered grey block, and since Kavex draws it itself it looks the same on every OS.
fn scrollbar_theme(colors: &gpui_base::ColorTokens, mode: gpui_base::ScrollbarMode) -> gpui_base::ScrollbarTheme {
    use std::time::Duration;
    // Wider than any thumb: the pill's radius is clamped to half its width, so it stays round.
    const PILL: f32 = 99.;
    let ink = colors.foreground;
    let styles = gpui_base::ScrollbarStyles::default()
        .thumb(|s| s.width(4.).inset(4.).radius(PILL).min_length(32.).bg(ink.alpha(0.16)))
        .thumb_hover(|s| s.width(7.).inset(4.).radius(PILL).min_length(32.).bg(ink.alpha(0.34)))
        .thumb_active(|s| s.width(7.).inset(4.).radius(PILL).min_length(32.).bg(colors.primary.alpha(0.9)));
    let motion = gpui_base::ScrollbarMotion::default()
        .with_enter(Duration::from_millis(120))
        .with_exit(Duration::from_millis(240))
        .with_expand(Duration::from_millis(140));
    gpui_base::ScrollbarTheme::new().with_mode(mode).with_styles(styles).with_motion(motion)
}

fn capabilities() -> Capabilities {
    Capabilities::new()
        .read_roots([home()])
        .write_roots([app_dir()])
        .execute(ExecuteGrant::Unrestricted)
        .network(NetworkGrant::Unrestricted)
        .storage(true)
        .clipboard_read(true)
        .clipboard_write(true)
}

/// What mods may touch, and the `herdr` module they import. Also used by `kavex check`.
pub fn install_policy() -> async_channel::Receiver<Request> {
    gpui_shell::policy::update_default(|p| {
        p.with_capabilities(capabilities())
            .with_host_module(module(Instance { name: String::new(), props: Value::Null }, 0))
            .expect("herdr module is valid")
    });
    let (tx, rx) = async_channel::unbounded();
    let _ = REQUESTS.set(tx);
    rx
}

/// Gives the next mod copy to load a policy of its own: its `herdr` module
/// (its props, its identity) and its localStorage file. The shell hands every
/// view a copy of the default that *shares* modules and storage, so each copy
/// needs a fresh default rather than an edit of the old one.
/// Readies the next load of `inst`; returns the copy's number (for commands).
pub fn prepare_load(inst: &Instance) -> u64 {
    let copy = COPY_SEQ.with(|s| {
        s.set(s.get() + 1);
        s.get()
    });
    let dir = app_dir().join("data").join(&inst.name);
    let file = if inst.props.is_null() {
        "store.json".to_owned()
    } else {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        inst.props.to_string().hash(&mut h);
        format!("store-{:016x}.json", h.finish())
    };
    let policy = gpui_shell::policy::Policy::new()
        .with_application(inst.key())
        .with_capabilities(capabilities())
        .with_storage_path(dir.join(file))
        .with_host_module(module(inst.clone(), copy))
        .expect("herdr module is valid");
    gpui_shell::policy::set_default(policy);
    copy
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_host_exports_match_the_installed_type_declarations() {
        let browser = Instance { name: "browser".into(), props: Value::Null };
        module(browser, 0).validate().expect("browser imports must be registered and declared");
    }

    #[test]
    fn panel_only_layout_changes_report_only_layout_panel_part() {
        let base: Node = serde_json::from_str(include_str!("../defaults/layouts/main.json")).unwrap();
        let _ = publish_layout(&base);
        assert_eq!(publish_layout(&base), 0);

        let mut shown = base.clone();
        shown.find_mut("panel").unwrap().hidden = false;
        assert_eq!(publish_layout(&shown), part::LAYOUT_PANEL);

        let mut switched = shown.clone();
        if let crate::layout::Kind::Stack { active, .. } = &mut switched.find_mut("panel-body").unwrap().kind {
            *active = Some("changes".into());
        }
        assert_eq!(publish_layout(&switched), part::LAYOUT_PANEL);

        let mut resized_panel = switched.clone();
        resized_panel.find_mut("panel").unwrap().size = Some(crate::layout::Size::Px { px: 1200.0 });
        assert_eq!(publish_layout(&resized_panel), part::LAYOUT_PANEL_SIZE);

        let mut resized_sidebar = resized_panel.clone();
        resized_sidebar.find_mut("sidebar").unwrap().size = Some(crate::layout::Size::Px { px: 120.0 });
        assert_eq!(publish_layout(&resized_sidebar), part::LAYOUT | part::LAYOUT_PANEL | part::LAYOUT_PANEL_SIZE);
    }

    #[cfg(unix)]
    #[test]
    fn known_agents_uses_snapshot_and_refreshes_changed_commands() {
        let snapshot = vec![json!({"key": "claude", "run": ["herdr_issue57_not_installed"]})];
        let first = std::thread::spawn(move || known_agents(None, snapshot)).join().unwrap();
        assert_eq!(first[0]["run"], json!(["herdr_issue57_not_installed"]));
        assert_eq!(first[0]["installed"], false);
        let snapshot = vec![json!({"key": "claude", "run": ["printf"]}), json!({"key": "claude-alt", "run": ["printf"]})];
        let next = std::thread::spawn(move || known_agents(None, snapshot)).join().unwrap();
        assert_eq!(next.as_array().unwrap().len(), 2);
        assert_eq!(next[0]["installed"], true);
        assert_eq!(next[1]["key"], "claude-alt");
        assert_eq!(next[1]["installed"], true);
    }

    #[test]
    fn shared_bursts_persist_only_complete_snapshots_and_finish_at_final_state() {
        let root = if cfg!(target_os = "linux") { PathBuf::from("/var/tmp") } else { std::env::temp_dir() };
        let dir = root.join(format!("herdr-shared-stress-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shared.json");
        let reading = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let reader = {
            let path = path.clone();
            let reading = reading.clone();
            std::thread::spawn(move || {
                while reading.load(std::sync::atomic::Ordering::Relaxed) {
                    match std::fs::read(&path) {
                        Ok(bytes) => { serde_json::from_slice::<Value>(&bytes).unwrap(); }
                        // Windows can deny opening the old file while replacement leaves it pending deletion.
                        Err(e) => assert!(e.kind() == std::io::ErrorKind::NotFound
                            || (cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied), "{e}"),
                    }
                    std::thread::yield_now();
                }
            })
        };
        let expected = std::thread::spawn(move || {
            SHARED.with_borrow_mut(|s| *s = Some(SharedStore::load(path)));
            for i in 0..2000 {
                set_shared("changing".into(), json!("x".repeat(if i % 2 == 0 { 16000 } else { 3 })));
                set_shared("revision".into(), json!(i));
            }
            set_shared("final".into(), json!(true));
            finish_shared();
            with_shared(|s| s.values.clone())
        }).join().unwrap();
        reading.store(false, std::sync::atomic::Ordering::Relaxed);
        reader.join().unwrap();
        let actual: serde_json::Map<String, Value> = serde_json::from_slice(&std::fs::read(dir.join("shared.json")).unwrap()).unwrap();
        assert_eq!(actual, expected);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn corrupt_shared_file_is_kept_before_starting_empty() {
        let root = if cfg!(target_os = "linux") { PathBuf::from("/var/tmp") } else { std::env::temp_dir() };
        let dir = root.join(format!("herdr-shared-corrupt-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shared.json");
        let corrupt = b"{\"kept\":true} old snapshot tail";
        std::fs::write(&path, corrupt).unwrap();
        let store = SharedStore::load(path.clone());
        assert!(store.values.is_empty());
        assert!(store.writable);
        assert!(!path.exists());
        let backup = std::fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
        assert!(backup.file_name().unwrap().to_string_lossy().starts_with("shared.json.corrupt-"));
        assert_eq!(std::fs::read(&backup).unwrap(), corrupt);
        crate::persist::write_atomic(&path, "{}").unwrap();
        assert_eq!(std::fs::read(backup).unwrap(), corrupt);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn navigation_follows_mod_order() {
        let available = || vec!["t1".into(), "t2".into(), "t3".into()];
        AGENT_ORDER.with(|s| s.borrow_mut().clear());
        assert_eq!(agent_order(available()), available());
        AGENT_ORDER.with(|s| *s.borrow_mut() = vec!["t3".into(), "gone".into(), "t1".into(), "t3".into()]);
        assert_eq!(agent_order(available()), vec!["t3", "t1", "t2"]);
        assert!(agent_order(Vec::new()).is_empty());
        AGENT_ORDER.with(|s| *s.borrow_mut() = vec!["t2".into(), "t1".into(), "t3".into()]);
        assert_eq!(agent_order(available()), vec!["t2", "t1", "t3"]);
        AGENT_ORDER.with(|s| s.borrow_mut().clear());
    }

    #[test]
    fn an_added_file_makes_a_shipped_mod_edited() {
        let dir = std::env::temp_dir().join(format!("kavex-shipped-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("icons")).unwrap();
        std::fs::write(dir.join("main.js"), "a").unwrap();
        std::fs::write(dir.join("icons/x.svg"), "b").unwrap();
        let files: Files = [("main.js".to_owned(), fingerprint(b"a")), ("icons/x.svg".to_owned(), fingerprint(b"b"))].into();
        assert!(as_shipped(&dir, &files));
        std::fs::write(dir.join("gpui-kit.d.ts"), "generated").unwrap();
        std::fs::write(dir.join("jsconfig.json"), "generated").unwrap();
        assert!(as_shipped(&dir, &files));
        std::fs::write(dir.join(".DS_Store"), "finder").unwrap();
        std::fs::create_dir(dir.join(".vscode")).unwrap();
        std::fs::write(dir.join(".vscode/settings.json"), "{}").unwrap();
        assert!(as_shipped(&dir, &files));
        std::fs::write(dir.join("mine.js"), "c").unwrap();
        assert!(!as_shipped(&dir, &files));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn cloned_mods_rewrite_assets_and_self_overlays_and_reject_nonobject_metadata() {
        let root = std::env::temp_dir().join(format!("herdr-mod-clone-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("original")).unwrap();
        std::fs::write(root.join("original/mod.json"), "{}").unwrap();
        std::fs::write(root.join("original/main.js"), r#"const ASSETS = "mods/original"; const icon = 'mods/original/icon.svg'; openOverlay({ mod: "original" });"#).unwrap();
        std::fs::write(root.join("original/icon.svg"), "<svg/>").unwrap();
        clone_mod_at(&root, "original", "copy").unwrap();
        let text = std::fs::read_to_string(root.join("copy/main.js")).unwrap();
        assert!(text.contains("\"mods/copy\"") && text.contains("'mods/copy/icon.svg'") && text.contains("mod: \"copy\""));
        assert_eq!(std::fs::read_to_string(root.join("copy/icon.svg")).unwrap(), "<svg/>");
        assert!(clone_mod_at(&root, "original", "copy").is_err());
        for invalid in ["[]", "42", "true", "null", "\"text\""] {
            std::fs::write(root.join("original/mod.json"), invalid).unwrap();
            assert!(clone_mod_at(&root, "original", "bad").is_err());
            assert!(!root.join("bad").exists());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Sync notes are one list for the whole process: the tests that make
    /// them, or check there are none, take turns.
    fn notes_turn() -> std::sync::MutexGuard<'static, ()> {
        static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());
        TURN.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn layout_formatting_is_not_an_edit_and_rescued_clicks_still_apply() {
        let _turn = notes_turn();
        use crate::layout::{Node, Size};
        use crate::layout_sync::State;
        let root = std::env::temp_dir().join(format!("herdr-layout-click-rescue-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("layouts");
        std::fs::create_dir_all(dir.join(".state")).unwrap();
        std::fs::create_dir_all(dir.join(".base")).unwrap();
        let shipped = r#"{"id":"root","type":"block","content":{"mod":"files"},"size":{"px":360}}"#;
        // No record: formatting, BOM and whole-number floats are not edits.
        std::fs::write(dir.join("main.json"), "\u{feff}{\r\n \"type\":\"block\", \"id\":\"root\", \"size\":{\"px\":360.0}, \"content\":{\"mod\":\"files\"}}").unwrap();
        sync_layouts(&root, &[("main", shipped)]).unwrap();
        assert!(!dir.join("main-edited.json").exists());
        assert!(!dir.join(".base").exists());
        let mut file: Node = serde_json::from_str(shipped).unwrap();
        file.size = Some(Size::Px { px: 400.0 });
        std::fs::write(dir.join("main.json"), crate::layout_sync::text_of(&file)).unwrap();
        let mut shown = file.clone();
        shown.size = Some(Size::Px { px: 500.0 });
        let mut state = State::between(&file, &shown);
        state.file = serde_json::to_value(&file).ok();
        std::fs::write(dir.join(".state/main.json"), serde_json::to_string(&state).unwrap()).unwrap();
        sync_layouts(&root, &[("main", shipped)]).unwrap();
        let mut rescued: Node = serde_json::from_str(&std::fs::read_to_string(dir.join("main-edited.json")).unwrap()).unwrap();
        let mut clicks: State = serde_json::from_str(&std::fs::read_to_string(dir.join(".state/main-edited.json")).unwrap()).unwrap();
        clicks.forget_since_saved(&rescued);
        clicks.apply(&mut rescued);
        assert_eq!(rescued.size, Some(Size::Px { px: 500.0 }));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_0_1_x_layout_is_kept_aside_quietly_not_rescued() {
        let _turn = notes_turn();
        let root = std::env::temp_dir().join(format!("herdr-layout-0-1-x-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("layouts");
        std::fs::create_dir_all(&dir).unwrap();
        // 0.1.x wrote no record of what it installed.
        std::fs::write(dir.join("main.json"), r#"{"id":"root","type":"block","content":{"mod":"old"}}"#).unwrap();
        take_sync_notes();
        sync_layouts(&root, &[("main", r#"{"id":"root","type":"block","content":{"mod":"new"}}"#)]).unwrap();
        assert!(std::fs::read_to_string(dir.join("main.json")).unwrap().contains("new"));
        let aside = dir.join(format!("main.json.before-{}", env!("CARGO_PKG_VERSION")));
        assert!(std::fs::read_to_string(aside).unwrap().contains("old"));
        assert!(!dir.join("main-edited.json").exists());
        assert!(take_sync_notes().is_empty(), "no toast for a file nobody can say was edited");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn layouts_restore_preserve_edits_clicks_and_drop_only_untouched() {
        let _turn = notes_turn();
        let root = std::env::temp_dir().join(format!("herdr-layout-sync-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("layouts");
        sync_layouts(&root, &[("a", "a1"), ("b", "b1"), ("c", "c1")]).unwrap();
        std::fs::create_dir_all(dir.join(".state")).unwrap();
        std::fs::write(dir.join(".state/a.json"), "clicks").unwrap();
        std::fs::write(dir.join("a.json"), "mine").unwrap();
        std::fs::write(dir.join("b.json"), "kept").unwrap();
        sync_layouts(&root, &[("a", "a2")]).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a.json")).unwrap(), "a2");
        assert_eq!(std::fs::read_to_string(dir.join("a-edited.json")).unwrap(), "mine");
        assert_eq!(std::fs::read_to_string(dir.join("b.json")).unwrap(), "kept");
        assert!(!dir.join("c.json").exists());
        assert_eq!(std::fs::read_to_string(dir.join(".state/a.json")).unwrap(), "clicks");
        std::fs::write(dir.join("a.json"), "again").unwrap();
        sync_layouts(&root, &[("a", "a2")]).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a-edited-2.json")).unwrap(), "again");
        assert_eq!(std::fs::read_to_string(dir.join("a-edited.json")).unwrap(), "mine");
        std::fs::remove_file(dir.join("a.json")).unwrap();
        sync_layouts(&root, &[("a", "a3")]).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a.json")).unwrap(), "a3");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn default_mods_restore_shipped_and_move_edits_to_clones() {
        let _turn = notes_turn();
        let root = std::env::temp_dir().join(format!("kavex-sync-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mods, record) = (root.join("mods"), root.join("installed.json"));
        let read = |p: &str| std::fs::read_to_string(mods.join(p)).unwrap_or_default();

        let v1: &[(&str, &[u8])] = &[("a/main.js", b"a1"), ("a/old.js", b"x"), ("b/main.js", b"b1"), ("c/main.js", b"c1")];
        sync_defaults(&mods, &record, v1, &mut Stamps::new()).unwrap();
        assert_eq!(read("a/main.js"), "a1");
        let before = std::fs::metadata(mods.join("a/main.js")).unwrap().modified().unwrap();
        sync_defaults(&mods, &record, v1, &mut Stamps::new()).unwrap();
        assert_eq!(std::fs::metadata(mods.join("a/main.js")).unwrap().modified().unwrap(), before, "untouched mods are not rewritten");

        std::fs::write(mods.join("b/main.js"), "mine").unwrap();
        std::fs::remove_dir_all(mods.join("c")).unwrap();
        let v2: &[(&str, &[u8])] = &[("a/main.js", b"a2"), ("b/main.js", b"b2"), ("c/main.js", b"c2")];
        sync_defaults(&mods, &record, v2, &mut Stamps::new()).unwrap();
        assert_eq!(read("a/main.js"), "a2", "untouched mods update");
        assert!(!mods.join("a/old.js").exists(), "files the update dropped go");
        assert_eq!(read("b/main.js"), "b2", "edited mods are restored");
        assert_eq!(read("b-edited/main.js"), "mine", "edits become a clone");
        assert_eq!(read("c/main.js"), "c2", "deleted mods are restored");
        std::fs::write(mods.join("b/main.js"), "changed again").unwrap();

        // No longer shipped: untouched ones go, edited ones stay, and so do
        // ones someone added a file to.
        let v3: &[(&str, &[u8])] = &[("c/main.js", b"c2"), ("d/main.js", b"d1")];
        sync_defaults(&mods, &record, v3, &mut Stamps::new()).unwrap();
        std::fs::write(mods.join("d/notes.md"), "my notes").unwrap();
        let v4: &[(&str, &[u8])] = &[("c/main.js", b"c2")];
        sync_defaults(&mods, &record, v4, &mut Stamps::new()).unwrap();
        assert!(!mods.join("a").exists(), "untouched dropped defaults go");
        assert_eq!(read("b/main.js"), "changed again", "edited dropped defaults stay");
        assert_eq!(read("b-edited/main.js"), "mine", "clones stay untouched");
        assert_eq!(read("d/notes.md"), "my notes", "a dropped default with an added file stays");

        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Every file under `dir` modified `ago`, as if an earlier start wrote it.
    fn age(dir: &Path, ago: Duration) {
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() {
                age(&e.path(), ago);
            } else {
                std::fs::File::options().write(true).open(e.path()).unwrap().set_modified(SystemTime::now() - ago).unwrap();
            }
        }
    }

    fn modified(path: &Path) -> SystemTime {
        std::fs::metadata(path).unwrap().modified().unwrap()
    }

    #[test]
    fn stamped_defaults_still_notice_edits_made_while_the_app_was_closed() {
        let _turn = notes_turn();
        let root = std::env::temp_dir().join(format!("kavex-stamps-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mods, record) = (root.join("mods"), root.join("installed.json"));
        let read = |p: &str| std::fs::read_to_string(mods.join(p)).unwrap_or_default();
        let mut stamps = Stamps::new();
        let v1: &[(&str, &[u8])] = &[("a/main.js", b"a1"), ("b/main.js", b"b1"), ("b/lib/x.js", b"x1"), ("c/main.js", b"c1"), ("d/main.js", b"d1")];
        sync_defaults(&mods, &record, v1, &mut stamps).unwrap();
        assert!(stamps.is_empty(), "files written just now are not stamped");
        sync_defaults(&mods, &record, v1, &mut stamps).unwrap();
        assert!(stamps.is_empty(), "nor files read just after they were written");

        age(&mods, Duration::from_secs(3600));
        sync_defaults(&mods, &record, v1, &mut stamps).unwrap();
        assert_eq!(stamps.keys().map(String::as_str).collect::<Vec<_>>(), ["mods/a", "mods/b", "mods/c", "mods/d"]);
        // gpui-shell's editor helpers are not edits.
        std::fs::write(mods.join("a/jsconfig.json"), "{}").unwrap();
        let held = stamps.clone();
        let written = modified(&mods.join("a/main.js"));
        sync_defaults(&mods, &record, v1, &mut stamps).unwrap();
        assert_eq!(stamps, held, "nothing changed: the stamps hold");
        assert_eq!(modified(&mods.join("a/main.js")), written, "and nothing is rewritten");

        // While the app was closed: an edit of the same size, even one given an
        // old modified time, a file added, a file deleted.
        std::fs::write(mods.join("b/lib/x.js"), "x9").unwrap();
        std::fs::File::options().write(true).open(mods.join("b/lib/x.js")).unwrap().set_modified(SystemTime::now() - Duration::from_secs(3 * 3600)).unwrap();
        std::fs::write(mods.join("c/notes.js"), "mine").unwrap();
        std::fs::remove_file(mods.join("d/main.js")).unwrap();
        sync_defaults(&mods, &record, v1, &mut stamps).unwrap();
        assert_eq!(read("b/lib/x.js"), "x1", "the edited mod is restored");
        assert_eq!(read("b-edited/lib/x.js"), "x9", "and the edit moved to a clone");
        assert_eq!(read("c-edited/notes.js"), "mine");
        assert!(!mods.join("c/notes.js").exists());
        assert_eq!(read("d/main.js"), "d1", "a deleted file comes back");
        assert_eq!(read("a/main.js"), "a1");
        assert_eq!(stamps.keys().map(String::as_str).collect::<Vec<_>>(), ["mods/a"], "only the untouched mod keeps its stamp");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_release_with_new_defaults_replaces_stamped_mods_and_keeps_edits() {
        let _turn = notes_turn();
        let root = std::env::temp_dir().join(format!("kavex-stamps-release-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mods, record) = (root.join("mods"), root.join("installed.json"));
        let read = |p: &str| std::fs::read_to_string(mods.join(p)).unwrap_or_default();
        let mut stamps = Stamps::new();
        let v1: &[(&str, &[u8])] = &[("a/main.js", b"a1"), ("a/old.js", b"o"), ("b/main.js", b"b1"), ("c/main.js", b"c1")];
        sync_defaults(&mods, &record, v1, &mut stamps).unwrap();
        age(&mods, Duration::from_secs(3600));
        sync_defaults(&mods, &record, v1, &mut stamps).unwrap();
        assert_eq!(stamps.len(), 3);
        std::fs::write(mods.join("c/main.js"), "cX").unwrap();
        age(&mods.join("c"), Duration::from_secs(1800));
        let b_stamp = stamps["mods/b"].clone();
        let b_written = modified(&mods.join("b/main.js"));

        let v2: &[(&str, &[u8])] = &[("a/main.js", b"a2"), ("b/main.js", b"b1"), ("c/main.js", b"c2"), ("e/main.js", b"e1")];
        sync_defaults(&mods, &record, v2, &mut stamps).unwrap();
        assert_eq!(read("a/main.js"), "a2", "an untouched mod updates");
        assert!(!mods.join("a/old.js").exists(), "files the release dropped go");
        assert_eq!(read("c/main.js"), "c2", "an edited mod updates");
        assert_eq!(read("c-edited/main.js"), "cX", "and its edit moved to a clone");
        assert_eq!(read("e/main.js"), "e1", "a new default is installed");
        assert_eq!(read("b/main.js"), "b1");
        assert_eq!(modified(&mods.join("b/main.js")), b_written, "a mod the release didn't change is left alone");
        assert_eq!(stamps.get("mods/b"), Some(&b_stamp), "on its stamp");
        assert!(stamps.keys().all(|k| k != "mods/a" && k != "mods/c" && k != "mods/e"), "mods written now are checked by reading next time");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_failed_write_leaves_the_other_mods_as_they_were() {
        let _turn = notes_turn();
        let root = std::env::temp_dir().join(format!("kavex-sync-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mods, record) = (root.join("mods"), root.join("installed.json"));
        let read = |p: &str| std::fs::read_to_string(mods.join(p)).unwrap_or_default();
        let v1: &[(&str, &[u8])] = &[("a/main.js", b"a1"), ("b/main.js", b"b1"), ("c/main.js", b"c1")];
        sync_defaults(&mods, &record, v1, &mut Stamps::new()).unwrap();
        let recorded = std::fs::read_to_string(&record).unwrap();

        // A release whose b can't be written: no system takes a NUL in a file name.
        let v2: &[(&str, &[u8])] = &[("a/main.js", b"a2"), ("b/main.js", b"b2"), ("b/z\0.js", b"z"), ("c/main.js", b"c2")];
        assert!(sync_defaults(&mods, &record, v2, &mut Stamps::new()).is_err());
        assert_eq!(read("a/main.js"), "a2", "a mod before it is updated");
        assert_eq!(read("c/main.js"), "c1", "a mod after it is left as it was");
        assert!(!mods.join("a-edited").exists() && !mods.join("c-edited").exists());
        assert_eq!(std::fs::read_to_string(&record).unwrap(), recorded, "nothing is recorded");

        // The next start that can write recovers as it always did: what the
        // failed start wrote isn't on record, so it is kept as a clone.
        let v2: &[(&str, &[u8])] = &[("a/main.js", b"a2"), ("b/main.js", b"b2"), ("c/main.js", b"c2")];
        sync_defaults(&mods, &record, v2, &mut Stamps::new()).unwrap();
        assert_eq!([read("a/main.js"), read("b/main.js"), read("c/main.js")], ["a2", "b2", "c2"]);
        assert_eq!(read("a-edited/main.js"), "a2");
        assert_eq!(read("b-edited/main.js"), "b2");
        assert!(!mods.join("c-edited").exists());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn many_files_are_written_at_once_and_a_failure_is_reported() {
        let root = std::env::temp_dir().join(format!("kavex-write-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let names: Vec<String> = (0..40).map(|i| format!("m/d{}/f{i}.js", i % 3)).collect();
        let files: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), n.as_bytes())).collect();
        write_files(&root, &files).unwrap();
        assert!(names.iter().all(|n| std::fs::read_to_string(root.join(n)).unwrap() == *n));
        let mut bad = files.clone();
        bad.insert(25, ("m/z\0.js", b"z"));
        assert!(write_files(&root, &bad).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_frame_is_left_alone_only_while_it_is_as_shipped() {
        let root = std::env::temp_dir().join(format!("kavex-stamps-frame-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let frame = root.join("frame");
        let read = |p: &str| std::fs::read_to_string(frame.join(p)).ok();
        let mut stamps = Stamps::new();
        let v1: &[(&str, &[u8])] = &[("welcome/main.js", b"w1"), ("welcome/lib/a.js", b"a1")];
        sync_frame(&frame, v1, &mut stamps).unwrap();
        assert_eq!(read("welcome/main.js").as_deref(), Some("w1"));
        assert!(stamps.is_empty());
        age(&frame, Duration::from_secs(3600));
        let written = modified(&frame.join("welcome/main.js"));
        sync_frame(&frame, v1, &mut stamps).unwrap();
        assert!(stamps.contains_key("frame"));
        std::fs::write(frame.join("welcome/jsconfig.json"), "{}").unwrap();
        sync_frame(&frame, v1, &mut stamps).unwrap();
        assert_eq!(modified(&frame.join("welcome/main.js")), written, "as shipped: not rewritten");

        std::fs::write(frame.join("welcome/main.js"), "wX").unwrap();
        std::fs::File::options().write(true).open(frame.join("welcome/main.js")).unwrap().set_modified(SystemTime::now() - Duration::from_secs(3 * 3600)).unwrap();
        sync_frame(&frame, v1, &mut stamps).unwrap();
        assert_eq!(read("welcome/main.js").as_deref(), Some("w1"), "an edit doesn't stick");

        age(&frame, Duration::from_secs(3600));
        sync_frame(&frame, v1, &mut stamps).unwrap();
        std::fs::write(frame.join("welcome/extra.js"), "x").unwrap();
        sync_frame(&frame, v1, &mut stamps).unwrap();
        assert_eq!(read("welcome/extra.js"), None, "nor an added file");

        age(&frame, Duration::from_secs(3600));
        sync_frame(&frame, v1, &mut stamps).unwrap();
        let v2: &[(&str, &[u8])] = &[("welcome/main.js", b"w2")];
        sync_frame(&frame, v2, &mut stamps).unwrap();
        assert_eq!(read("welcome/main.js").as_deref(), Some("w2"), "a release's frame replaces the old one");
        assert_eq!(read("welcome/lib/a.js"), None);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
