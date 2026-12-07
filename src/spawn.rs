//! Starting programs. The app has no console on Windows, so each console
//! program it starts (git, hc, curl) would open a window of its own.
//!
//! On Windows, `git` on PATH is usually Git for Windows' `cmd\git.exe` wrapper,
//! which spawns a second `git.exe` process per invocation (doubling process
//! creation and antivirus scan overhead). When that layout is present, we
//! invoke `libexec\git-core\git.exe` directly and keep Git's helper dirs on
//! PATH so hooks and filters behave identically.

use std::ffi::OsStr;
use std::process::Command;

pub fn command(program: impl AsRef<OsStr>) -> Command {
    let program = program.as_ref();
    #[cfg(windows)]
    if is_bare_git(program)
        && let Some(resolved) = resolved_windows_git()
    {
        let mut cmd = Command::new(&resolved.exe);
        if let Some(path) = &resolved.path_env {
            cmd.env("PATH", path);
        }
        apply_no_window(&mut cmd);
        return cmd;
    }
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    apply_no_window(&mut cmd);
    cmd
}

#[cfg(windows)]
fn apply_no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(windows)]
fn is_bare_git(program: &OsStr) -> bool {
    program.to_str().is_some_and(|s| s.eq_ignore_ascii_case("git") || s.eq_ignore_ascii_case("git.exe"))
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct WindowsGit {
    exe: std::path::PathBuf,
    path_env: Option<std::ffi::OsString>,
}

#[cfg(windows)]
fn resolved_windows_git() -> Option<WindowsGit> {
    use std::ffi::OsString;
    use std::sync::Mutex;
    static CACHE: Mutex<Option<(Option<OsString>, Option<WindowsGit>)>> = Mutex::new(None);
    let path_env = std::env::var_os("PATH");
    if let Ok(guard) = CACHE.lock()
        && let Some((cached_path, cached)) = guard.as_ref()
        && *cached_path == path_env
    {
        return cached.clone();
    }
    let found = path_env.as_deref().and_then(resolve_git_from_path);
    if let Ok(mut guard) = CACHE.lock() {
        *guard = Some((path_env, found.clone()));
    }
    found
}

#[cfg(windows)]
fn resolve_git_from_path(path_env: &OsStr) -> Option<WindowsGit> {
    let git_on_path = std::env::split_paths(path_env)
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| dir.join("git.exe"))
        .find(|candidate| candidate.is_file())?;
    resolve_git_wrapper(&git_on_path, path_env)
}

#[cfg(windows)]
fn resolve_git_wrapper(git_exe: &std::path::Path, path_env: &OsStr) -> Option<WindowsGit> {
    let parent = git_exe.parent()?;
    if !parent.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.eq_ignore_ascii_case("cmd")) {
        return None;
    }
    let prefix = parent.parent()?;
    let arches: &[&str] = if cfg!(target_arch = "aarch64") {
        &["clangarm64", "mingw64", "mingw32"]
    } else if cfg!(target_arch = "x86") {
        &["mingw32", "mingw64"]
    } else {
        &["mingw64", "mingw32"]
    };
    let (arch, core_exe) = arches
        .iter()
        .map(|arch| (*arch, prefix.join(arch).join("libexec").join("git-core").join("git.exe")))
        .find(|(_, exe)| exe.is_file())?;
    // Match `cmd\git.exe` by exposing `<arch>\bin` and `usr\bin` to hooks and helpers.
    let mut dirs: Vec<std::path::PathBuf> = std::env::split_paths(path_env).collect();
    let mut added = false;
    for extra in [prefix.join(arch).join("bin"), prefix.join("usr").join("bin")] {
        if extra.is_dir() && !dirs.iter().any(|d| d.to_string_lossy().eq_ignore_ascii_case(&extra.to_string_lossy())) {
            dirs.push(extra);
            added = true;
        }
    }
    let merged = if added { std::env::join_paths(&dirs).ok() } else { None };
    Some(WindowsGit { exe: core_exe, path_env: merged })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn resolves_git_for_windows_cmd_wrapper_to_git_core() {
        let root = std::env::temp_dir().join(format!("kavex-spawn-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let cmd_dir = root.join("cmd");
        let core_dir = root.join("mingw64").join("libexec").join("git-core");
        let mingw_bin = root.join("mingw64").join("bin");
        let usr_bin = root.join("usr").join("bin");
        std::fs::create_dir_all(&cmd_dir).unwrap();
        std::fs::create_dir_all(&core_dir).unwrap();
        std::fs::create_dir_all(&mingw_bin).unwrap();
        std::fs::create_dir_all(&usr_bin).unwrap();
        let wrapper = cmd_dir.join("git.exe");
        let core = core_dir.join("git.exe");
        std::fs::write(&wrapper, b"").unwrap();
        std::fs::write(&core, b"").unwrap();

        let path_env = std::env::join_paths([&cmd_dir]).unwrap();
        let resolved = resolve_git_from_path(&path_env).expect("must resolve Git for Windows wrapper");
        assert_eq!(resolved.exe, core);
        let merged: Vec<_> = std::env::split_paths(resolved.path_env.as_deref().unwrap()).collect();
        assert!(merged.contains(&mingw_bin));
        assert!(merged.contains(&usr_bin));

        // A direct git.exe not under `cmd` is left untouched.
        let direct_path = std::env::join_paths([&mingw_bin]).unwrap();
        std::fs::write(mingw_bin.join("git.exe"), b"").unwrap();
        assert_eq!(resolve_git_from_path(&direct_path), None);

        let _ = std::fs::remove_dir_all(&root);
    }
}
