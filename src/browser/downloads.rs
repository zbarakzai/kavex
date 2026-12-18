//! Files that Browser pages download. Every engine saves them in the person's
//! Downloads folder under a safe name that's never taken, with `.download`
//! after it until the whole file is there, and reports them here: the list for
//! this run of Kavex that Browser options and `kavex browser downloads` show,
//! and the `download` events the Browser mod turns into its download card.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::{Owner, Session, find, local_address};

const KEEP: usize = 200;
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
const DOWNLOADING: &str = "downloading";
/// Windows treats these names as devices or reads them when showing a folder.
const RESERVED: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
    "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9", "desktop.ini", "thumbs.db",
];
/// Explorer acts on these from a folder's view, so they keep an inert extension.
const SHELL: &[&str] = &["lnk", "local", "url", "scf"];
/// Programs, scripts and installers: Open shows them in their folder instead of running them.
const RUNS: &[&str] = &[
    "app", "command", "tool", "terminal", "sh", "bash", "zsh", "csh", "ksh", "fish", "py", "pl", "rb", "php",
    "js", "jar", "pkg", "mpkg", "dmg", "desktop", "appimage", "run", "bin", "deb", "rpm", "exe", "msi", "msix",
    "appx", "bat", "cmd", "com", "ps1", "vbs", "scr", "lnk", "url", "webloc", "inetloc", "fileloc", "workflow",
    "scpt", "applescript", "mobileconfig", "shortcut",
];

static LIST: Mutex<Vec<Download>> = Mutex::new(Vec::new());
static TAKEN: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
static NEXT: AtomicU64 = AtomicU64::new(1);

struct Download {
    id: u64,
    native: String,
    session: Option<String>,
    owner: Option<Owner>,
    page: String,
    path: PathBuf,
    url: String,
    received: u64,
    total: Option<u64>,
    state: &'static str,
    error: Option<String>,
    told: Option<Instant>,
}

impl Download {
    fn json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.path.file_name().map(|name| name.to_string_lossy()).unwrap_or_default(),
            "path": self.path.to_string_lossy(),
            "size": self.received,
            "total": self.total,
            "state": self.state,
            "error": self.error,
            "url": self.url,
            "session": self.session,
        })
    }
}

/// The partial file an engine writes the download suggested as `suggested` to:
/// a new one in the Downloads folder, held for it until it finishes.
pub(super) fn target(suggested: &str, url: &str) -> Option<PathBuf> {
    let dir = folder()?;
    std::fs::create_dir_all(&dir).ok()?;
    let mut taken = TAKEN.lock().unwrap();
    let path = free_path(&dir, &file_name(suggested, url), |path| is_taken(path, &taken))?;
    let partial = partial(&path);
    taken.push(partial.clone());
    Some(partial)
}

/// Gives back a partial file `target` held, once its download has ended.
pub(super) fn release(partial: &Path) {
    TAKEN.lock().unwrap().retain(|held| held != partial);
}

fn partial(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".download");
    name.into()
}

/// Looks for the partial file first: a download that ends in between has its own name by then.
fn is_taken(path: &Path, held: &[PathBuf]) -> bool {
    let partial = partial(path);
    partial.symlink_metadata().is_ok()
        || path.symlink_metadata().is_ok()
        || held.iter().any(|held| {
            [held, &held.with_extension("")]
                .iter()
                .any(|held| same(held, path) || same(held, &partial))
        })
}

fn same(a: &Path, b: &Path) -> bool {
    a == b
        || cfg!(any(windows, target_os = "macos"))
            && a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// Gives a finished download its name, or the next free one if a file took it meanwhile.
fn settle(partial: &Path, path: &Path) -> Result<PathBuf, String> {
    let (dir, name) = path.parent().zip(path.file_name()).ok_or("Download failed")?;
    let path = if path.symlink_metadata().is_err() {
        path.to_owned()
    } else {
        free_path(dir, &name.to_string_lossy(), |path| is_taken(path, &TAKEN.lock().unwrap()))
            .ok_or("No free name is left in the Downloads folder")?
    };
    std::fs::rename(partial, &path)
        .map_err(|error| format!("Couldn't rename {}: {error}", partial.display()))?;
    Ok(path)
}

/// A download an engine started saving at `partial`, from `target`. `native` is
/// the engine's own name for it, which its later reports use.
pub(super) fn begin(session: Option<&Session>, native: String, partial: PathBuf, url: &str, total: Option<u64>) {
    let download = Download {
        id: NEXT.fetch_add(1, Relaxed),
        native,
        session: session.map(|session| session.key.clone()),
        owner: session.and_then(|session| session.owner.get().cloned()),
        page: session
            .and_then(|session| session.state.lock().unwrap()["url"].as_str().map(str::to_owned))
            .unwrap_or_default(),
        path: partial.with_extension(""),
        url: source(url),
        received: 0,
        total,
        state: DOWNLOADING,
        error: None,
        told: None,
    };
    let told = (download.session.clone(), download.json());
    let mut list = LIST.lock().unwrap();
    list.push(download);
    if list.len() > KEEP
        && let Some(oldest) = list.iter().position(|d| d.state != DOWNLOADING)
    {
        list.remove(oldest);
    }
    drop(list);
    tell(told);
}

pub(super) fn progress(native: &str, received: u64, total: Option<u64>) {
    let told = {
        let mut list = LIST.lock().unwrap();
        let Some(download) = list.iter_mut().find(|d| d.native == native && d.state == DOWNLOADING) else {
            return;
        };
        download.received = received;
        if total.is_some() {
            download.total = total;
        }
        let now = Instant::now();
        if download.told.is_some_and(|at| now - at < PROGRESS_EVERY) {
            return;
        }
        download.told = Some(now);
        (download.session.clone(), download.json())
    };
    tell(told);
}

pub(super) fn finish(native: &str, result: Result<(), String>) {
    let told = {
        let mut list = LIST.lock().unwrap();
        let Some(download) = list.iter_mut().find(|d| d.native == native && d.state == DOWNLOADING) else {
            return;
        };
        let partial = partial(&download.path);
        let saved = match result {
            Ok(()) => settle(&partial, &download.path),
            Err(error) => {
                let _ = std::fs::remove_file(&partial);
                Err(error)
            }
        };
        release(&partial);
        match saved {
            Ok(path) => {
                download.path = path;
                download.state = "done";
                if let Ok(meta) = std::fs::metadata(&download.path) {
                    download.received = meta.len();
                    download.total = Some(meta.len());
                }
            }
            Err(error) => {
                download.state = "failed";
                download.error = Some(error);
            }
        }
        (download.session.clone(), download.json())
    };
    tell(told);
}

/// Downloads still running end with Kavex, so their partial files go too.
pub(super) fn abandon() {
    for download in LIST.lock().unwrap().iter().filter(|d| d.state == DOWNLOADING) {
        let _ = std::fs::remove_file(partial(&download.path));
    }
}

fn tell((session, data): (Option<String>, Value)) {
    if let Some(session) = session.as_deref().and_then(find) {
        session.event("download", data);
    }
}

/// The Browser mod's own requests: the whole list, and showing or opening a file.
pub(super) fn request(method: &str, params: &Value) -> Option<Result<Value, String>> {
    match method {
        "downloads" => Some(Ok(listed(|_| true))),
        "download" => Some(act(params["id"].as_u64(), params["action"].as_str())),
        _ => None,
    }
}

/// `kavex browser downloads`: what the caller's localhost previews downloaded,
/// or outside Kavex terminals, what the `visible` ones did.
pub(super) fn for_agent(owner: Option<&Owner>, visible: &[&str], session: Option<&str>) -> Value {
    listed(|d| {
        let from = d.session.as_deref();
        local_address(&d.page)
            && match owner {
                Some(_) => d.owner.as_ref() == owner,
                None => from.is_some_and(|from| visible.contains(&from)),
            }
            && session.is_none_or(|session| from == Some(session))
    })
}

fn listed(keep: impl Fn(&Download) -> bool) -> Value {
    Value::Array(LIST.lock().unwrap().iter().rev().filter(|d| keep(d)).map(Download::json).collect())
}

fn act(id: Option<u64>, action: Option<&str>) -> Result<Value, String> {
    let (path, done) = LIST
        .lock()
        .unwrap()
        .iter()
        .find(|d| Some(d.id) == id)
        .map(|d| (d.path.clone(), d.state == "done"))
        .ok_or("That download is no longer listed.")?;
    let open = match action {
        Some("open") if done => !runs(&path),
        Some("open") => return Err("The download hasn't finished.".into()),
        Some("reveal") => false,
        _ => return Err("unknown download action".into()),
    };
    if !path.exists() {
        let dir = path.parent().ok_or("The file is gone.")?;
        crate::links::open(&crate::links::Target::File(dir.to_owned()));
    } else if open {
        crate::links::open(&crate::links::Target::File(path));
    } else {
        crate::links::reveal(&path);
    }
    Ok(Value::Null)
}

fn runs(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| RUNS.iter().any(|run| ext.eq_ignore_ascii_case(run)))
}

/// A data: URL can be megabytes long; its type says enough.
fn source(url: &str) -> String {
    match url.split_once(',') {
        Some((head, _)) if url.starts_with("data:") => format!("{head},…"),
        _ => url.chars().take(2048).collect(),
    }
}

/// A safe name for `suggested`. A `data:` URL's type gives the extension a name lacks.
fn file_name(suggested: &str, url: &str) -> String {
    let name = safe_name(suggested);
    match data_extension(url) {
        Some(ext) if split_extension(&name).1.is_empty() => format!("{name}.{ext}"),
        _ => name,
    }
}

fn data_extension(url: &str) -> Option<&'static str> {
    let kind = url.strip_prefix("data:")?.split([';', ',']).next()?.trim().to_ascii_lowercase();
    Some(match kind.as_str() {
        "" | "text/plain" => "txt",
        "text/html" => "html",
        "text/css" => "css",
        "text/csv" => "csv",
        "text/markdown" => "md",
        "text/javascript" | "application/javascript" => "js",
        "text/xml" | "application/xml" => "xml",
        "application/json" => "json",
        "application/pdf" => "pdf",
        "application/zip" => "zip",
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "audio/mpeg" => "mp3",
        "audio/wav" => "wav",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        _ => return None,
    })
}

/// Unicode's format characters (Cf) that don't show, such as a zero-width
/// space or a right-to-left override, and its line separators.
fn invisible(c: char) -> bool {
    matches!(c, '\u{AD}' | '\u{61C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
        | '\u{2060}'..='\u{206F}' | '\u{FEFF}' | '\u{FFF9}'..='\u{FFFB}' | '\u{1BCA0}'..='\u{1BCA3}'
        | '\u{1D173}'..='\u{1D17A}' | '\u{E0000}'..='\u{E007F}')
}

/// What a page's suggested name becomes on disk: its last path part, without
/// control, invisible or Windows-forbidden characters, nothing
/// hidden, and nothing Windows treats as a device or acts on from a folder.
fn safe_name(suggested: &str) -> String {
    let last = suggested.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = last
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            c if c.is_control() || invisible(c) => '_',
            c => c,
        })
        .collect();
    let mut name = cleaned.trim().trim_start_matches(['.', ' ']).trim_end_matches(['.', ' ']).to_owned();
    if name.is_empty() {
        name = "download".into();
    }
    if name.len() > 200 {
        let (stem, ext) = split_extension(&name);
        let ext = if ext.len() <= 20 { ext } else { "" };
        let mut end = 200 - ext.len();
        while !stem.is_char_boundary(end.min(stem.len())) {
            end -= 1;
        }
        name = format!("{}{ext}", &stem[..end.min(stem.len())]);
    }
    let lower = name.to_ascii_lowercase();
    let device = lower.split('.').next().unwrap_or_default().trim_end();
    if RESERVED.iter().any(|reserved| *reserved == device || *reserved == lower) {
        name.insert(0, '_');
    }
    let ext = Path::new(&lower).extension().map(|ext| ext.to_string_lossy().into_owned()).unwrap_or_default();
    if SHELL.contains(&ext.as_str()) || ext.starts_with('{') {
        name.push_str(".download");
    }
    name
}

/// `report.csv`, then `report (1).csv`, `report (2).csv`: the first that isn't taken.
fn free_path(dir: &Path, name: &str, taken: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    let (stem, ext) = split_extension(name);
    (0..10_000)
        .map(|n| dir.join(if n == 0 { name.to_owned() } else { format!("{stem} ({n}){ext}") }))
        .find(|path| !taken(path))
}

/// `report.csv` splits before `.csv`, `site.tar.gz` before `.tar.gz`.
fn split_extension(name: &str) -> (&str, &str) {
    let Some(dot) = name.rfind('.').filter(|&dot| dot > 0) else {
        return (name, "");
    };
    let dot = name[..dot].strip_suffix(".tar").filter(|stem| !stem.is_empty()).map_or(dot, str::len);
    name.split_at(dot)
}

fn folder() -> Option<PathBuf> {
    #[cfg(windows)]
    if let Some(dir) = known_downloads() {
        return Some(dir);
    }
    let home = std::env::home_dir()?;
    #[cfg(target_os = "linux")]
    if let Some(dir) = xdg_downloads(&home) {
        return Some(dir);
    }
    Some(home.join("Downloads"))
}

/// The Downloads folder as Windows knows it, which can be moved off the profile.
#[cfg(windows)]
fn known_downloads() -> Option<PathBuf> {
    use windows_sys::Win32::UI::Shell::{FOLDERID_Downloads, SHGetKnownFolderPath};
    let mut raw: *mut u16 = std::ptr::null_mut();
    let hr = unsafe { SHGetKnownFolderPath(&FOLDERID_Downloads, 0, std::ptr::null_mut(), &mut raw) };
    let path = unsafe { super::webview2_com::take_co_string(raw) };
    (hr >= 0 && !path.is_empty()).then(|| PathBuf::from(path))
}

/// `XDG_DOWNLOAD_DIR` from `user-dirs.dirs`, as Linux desktops set it.
#[cfg(target_os = "linux")]
fn xdg_downloads(home: &Path) -> Option<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .unwrap_or_else(|| home.join(".config"));
    let text = std::fs::read_to_string(config.join("user-dirs.dirs")).ok()?;
    let value = text
        .lines()
        .find_map(|line| line.trim().strip_prefix("XDG_DOWNLOAD_DIR="))?
        .trim()
        .trim_matches('"');
    let path = match value.strip_prefix("$HOME") {
        Some(rest) => home.join(rest.trim_start_matches('/')),
        None if value.starts_with('/') => PathBuf::from(value),
        None => return None,
    };
    (path != home).then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe_and_a_taken_name_is_never_reused() {
        assert_eq!(safe_name("../../etc/report.csv"), "report.csv");
        assert_eq!(safe_name(r"C:\Users\x\.bashrc"), "bashrc");
        assert_eq!(safe_name("a<b>:c?.txt"), "a_b__c_.txt");
        assert_eq!(safe_name("invoice\u{202E}fdp.exe"), "invoice_fdp.exe");
        assert_eq!(safe_name("report\u{61C}fdp.exe"), "report_fdp.exe");
        assert_eq!(safe_name("safe\u{200B}.txt\u{FEFF}.exe"), "safe_.txt_.exe");
        assert_eq!(safe_name("CON.txt"), "_CON.txt");
        assert_eq!(safe_name("desktop.ini"), "_desktop.ini");
        assert_eq!(safe_name("evil.lnk"), "evil.lnk.download");
        assert_eq!(safe_name(" . "), "download");
        assert_eq!(safe_name(&format!("{}.csv", "é".repeat(150))).len(), 200);
        assert_eq!(file_name("Unknown", "data:text/csv;charset=utf-8,a"), "Unknown.csv");
        assert_eq!(file_name("", "data:,hi"), "download.txt");
        assert_eq!(file_name("notes.md", "data:text/plain,hi"), "notes.md");
        assert_eq!(file_name("Unknown", "data:application/x-odd,hi"), "Unknown");
        assert_eq!(file_name("README", "http://localhost/README"), "README");

        let dir = std::env::temp_dir().join(format!("kavex-downloads-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("report.csv"), "old").unwrap();
        std::fs::write(dir.join("site (1).tar.gz"), "old").unwrap();
        let exists = |path: &Path| path.exists();
        assert_eq!(free_path(&dir, "report.csv", exists), Some(dir.join("report (1).csv")));
        assert_eq!(free_path(&dir, "site.tar.gz", |path| path.ends_with("site.tar.gz") || exists(path)),
            Some(dir.join("site (2).tar.gz")));
        assert_eq!(free_path(&dir, "README", exists), Some(dir.join("README")));
        assert_eq!(std::fs::read_to_string(dir.join("report.csv")).unwrap(), "old");

        std::fs::write(dir.join("slow.bin.download"), "half").unwrap();
        assert!(is_taken(&dir.join("slow.bin"), &[]));
        let held = [partial(&dir.join("Plan.txt"))];
        assert!(is_taken(&dir.join("Plan.txt"), &held) && is_taken(&held[0], &held));
        assert_eq!(is_taken(&dir.join("plan.TXT"), &held), cfg!(any(windows, target_os = "macos")));
        assert!(!is_taken(&dir.join("plan.csv"), &held));
        let _ = std::fs::remove_dir_all(&dir);

        assert!(runs(Path::new("/x/setup.PKG")) && runs(Path::new("/x/run.command")));
        assert!(!runs(Path::new("/x/report.csv")));
        assert_eq!(source("data:text/csv;base64,QUJD"), "data:text/csv;base64,…");
    }

    #[test]
    fn agents_list_only_their_own_localhost_downloads_and_only_whole_files_get_their_name() {
        let dir = std::env::temp_dir().join(format!("kavex-partial-downloads-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let entry = |native: &str, page: &str, owner: &str| Download {
            id: NEXT.fetch_add(1, Relaxed),
            native: native.into(),
            session: Some(format!("session-{owner}")),
            owner: Some((owner.into(), None)),
            page: page.into(),
            path: dir.join(format!("{native}.csv")),
            url: page.into(),
            received: 0,
            total: None,
            state: DOWNLOADING,
            error: None,
            told: None,
        };
        LIST.lock().unwrap().extend([
            entry("test-local", "http://localhost:3000/", "a"),
            entry("test-web", "https://example.com/", "a"),
            entry("test-other", "http://127.0.0.1:5173/", "b"),
        ]);
        for name in ["test-local.csv.download", "test-other.csv.download", "test-web.csv.download"] {
            std::fs::write(dir.join(name), "data").unwrap();
        }
        std::fs::write(dir.join("test-local.csv"), "someone else's").unwrap();
        finish("test-local", Ok(()));
        finish("test-other", Err("Network error".into()));
        let mut files: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|file| file.unwrap().file_name()).collect();
        files.sort();
        assert_eq!(files, ["test-local (1).csv", "test-local.csv", "test-web.csv.download"]);
        assert_eq!(std::fs::read_to_string(dir.join("test-local.csv")).unwrap(), "someone else's");
        let names = |listed: Value| -> Vec<String> {
            listed.as_array().unwrap().iter().filter_map(|d| d["name"].as_str())
                .filter(|name| name.starts_with("test-")).map(str::to_owned).collect()
        };
        let mine = ("a".to_owned(), None);
        let both = ["session-a", "session-b"];
        assert_eq!(names(for_agent(Some(&mine), &[], None)), ["test-local (1).csv"]);
        assert_eq!(names(for_agent(Some(&mine), &both, Some("session-b"))).len(), 0);
        assert_eq!(names(for_agent(None, &both, None)), ["test-other.csv", "test-local (1).csv"]);
        assert_eq!(names(for_agent(None, &both, Some("session-b"))), ["test-other.csv"]);
        assert_eq!(names(for_agent(None, &["session-b"], None)), ["test-other.csv"]);
        assert_eq!(names(for_agent(None, &["session-b"], Some("session-a"))).len(), 0);
        assert_eq!(names(request("downloads", &Value::Null).unwrap().unwrap()).len(), 3);
        let local = &for_agent(Some(&mine), &[], None)[0];
        assert_eq!((local["state"].as_str(), local["url"].as_str()), (Some("done"), Some("http://localhost:3000/")));
        assert!(act(local["id"].as_u64(), Some("delete")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
