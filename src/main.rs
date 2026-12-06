// Windows: a window app, no console of its own (see `attach_console`).
#![cfg_attr(windows, windows_subsystem = "windows")]

mod awake;
mod bench;
mod browser;
mod commands;
mod control;
mod core_bin;
mod files;
mod hc;
mod keys;
mod layout;
mod layout_sync;
mod links;
mod markdown_refs;
mod model;
mod mirror;
mod mirror_sync;
mod place;
mod persist;
#[cfg(target_os = "macos")]
mod macos;
mod mods;
mod mod_files;
mod process_cwd;
mod programs;
mod recovery;
mod settings;
mod setup;
mod sound;
mod spawn;
mod sprites;
mod system_snapshot;
mod telemetry;
mod feedback;
mod terminal;
mod update;
mod update_notes;
mod vt;
mod win32_keys;
mod window;
mod windows_paths;
mod zaki_compat;

use gpui::*;

const HELP: &str = "\
kavex: the Kavex desktop app. With no arguments it opens the window.

Usage:
  kavex                        open the window
  kavex ls                     spaces, their tabs and terminals, in the open window
  kavex do <command> [args]    run a command: --name api --argv '[\"pi\"]', or one JSON object
  kavex browser <step> [args]  drive a visible local Browser preview, with JSON results
  kavex feedback <text>        draft feedback for the person to review and send
  kavex commands               every command, its arguments, what it does
  kavex status                 what the window shows, and any errors
  kavex shot [file.png]        save the last window frame (default: kavex-shot.png)
  kavex check <mod folder>     load a mod once and report what's wrong
  kavex --skill                Agent Skill: driving the window, and where hc fits
  kavex --version

The terminals run in herdr-core (`hc`), which keeps them alive when the
window closes. `hc --help`: start, read, wait on and talk to terminals and
agents. The app shows them and arranges them in spaces and tabs.

Home: ~/.config/kavex (HERDR_APP_HOME picks another).
";

/// A Windows window app has no console: answers to `kavex ls` and the
/// like go to the terminal it was started from. Output already piped (agents,
/// scripts) keeps its pipes.
#[cfg(windows)]
fn attach_console() {
    use windows_sys::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_OUTPUT_HANDLE};
    // Attaching would point the output at the console instead of the pipe or file.
    let out = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    if out.is_null() || out == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
        unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    #[cfg(target_os = "linux")]
    if let Some(code) = browser::maybe_run_cef_helper(&args) {
        std::process::exit(code);
    }
    #[cfg(windows)]
    if args.len() > 1 {
        attach_console();
    }
    // `kavex check <mod>` / `kavex types <mod>`: gpui-shell's own checker, with Kavex's module installed.
    if matches!(args.get(1).map(String::as_str), Some("check" | "types")) {
        mods::install_policy();
        gpui_shell::host::main_with_components(gpui_shell::FrozenComponentRegistry::default());
        return;
    }
    if matches!(args.get(1).map(String::as_str), Some("do" | "status" | "ls" | "commands" | "feedback" | "shot" | "browser")) {
        std::process::exit(control::client(&args[1..]));
    }
    // Anything else from a shell answers in the shell; only a bare launch opens the window.
    match args.get(1).map(String::as_str) {
        // Already open on this home: that window comes to the front.
        None if control::raise_running() => return,
        None => {}
        Some("-h" | "--help" | "help") => return print!("{HELP}"),
        Some("--skill") => return print!("{}", include_str!("SKILL.md")),
        Some("-V" | "--version" | "version") => return println!("kavex {}", env!("CARGO_PKG_VERSION")),
        Some(other) => {
            eprint!("kavex: unknown argument {other:?}\n\n{HELP}");
            std::process::exit(2);
        }
    }

    bench::init();
    #[cfg(target_os = "macos")]
    core_bin::fill_path();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("HERDR_APP_LOG")
                .unwrap_or_else(|_| "warn,kavex=info,gpui_shell=info".into()),
        )
        .init();

    zaki_compat::copy_home();
    if update::apply_on_startup() {
        return;
    }

    // The home's shipped files are written beside finding and connecting the
    // core and the platform's start, and waited for before anything reads them.
    let installs = start_installs(mods::app_dir());

    telemetry::clock();
    // A first start sizes the app to the screen and the system's text size.
    let fresh = !settings::path().exists();
    // The core people installed; without one, the setup screen installs it.
    let person = settings::load_person();
    let configured = person.as_ref().ok().and_then(|p| p.core.clone());
    let home_dir = mods::app_dir();
    // Connecting (about 80 ms, longer when the core has to start) runs beside
    // the platform's start, and is waited for just before the window needs it.
    // On Windows, `core_bin::find` runs `hc --version` (~730 ms on a fresh
    // install due to Defender) and Win32 `SetEnvironmentVariableW` is thread-safe,
    // so finding + connecting run together off the main thread while GPUI boots.
    type CoreBoot = (Option<std::path::PathBuf>, Result<window::CoreReady, setup::Need>);
    let core: Box<dyn FnOnce() -> CoreBoot> = if cfg!(windows) {
        let configured_bg = configured.clone();
        let home_bg = home_dir.clone();
        beside_fn("core-connect", move || {
            let found = {
                let _span = bench::span("start:core_find");
                let file = home_bg.join("core-checked.json");
                let mut checked = core_bin::Checked::load(&file);
                let found = core_bin::find(configured_bg.as_deref(), &mut checked);
                checked.save(&file);
                found
            };
            match found {
                None => (None, Err(setup::Need::Install)),
                Some(bin) => {
                    let ready = connect_core_with(&bin);
                    (Some(bin), ready)
                }
            }
        })
    } else {
        let found = {
            let _span = bench::span("start:core_find");
            let file = home_dir.join("core-checked.json");
            let mut checked = core_bin::Checked::load(&file);
            let found = core_bin::find(configured.as_deref(), &mut checked);
            checked.save(&file);
            found
        };
        match found {
            None => Box::new(|| (None, Err(setup::Need::Install))),
            Some(bin) => {
                // On this thread: it sets PATH, before other threads read the environment.
                core_bin::use_core(bin);
                beside("core-connect", || (None, connect_core()))
            }
        }
    };
    #[cfg(target_os = "macos")]
    core_bin::install_cli_link();
    update::start();
    telemetry::start(settings::telemetry_setting(&person));
    bench::start();

    bench::mark("start:platform");
    gpui_platform::application()
        .with_assets(gpui_shell::AppAssets::new(mods::app_dir()))
        .run(move |cx| {
            bench::mark("start:app_running");
            {
                let _span = bench::span("start:installs_wait");
                for install in installs {
                    if let Err(e) = install() {
                        eprintln!("kavex: cannot write {}: {e}", mods::app_dir().display());
                    }
                }
            }
            {
                let _span = bench::span("start:fonts");
                let fonts = settings::BUNDLED_FONTS.iter().map(|f| std::borrow::Cow::Borrowed(*f)).collect();
                if let Err(e) = cx.text_system().add_fonts(fonts) {
                    tracing::warn!("bundled fonts not loaded: {e:#}");
                }
                let all_fonts = cx.text_system().all_font_names();
                settings::note_fonts(&all_fonts);
                mods::note_fonts_from(all_fonts);
                settings::load_home_fonts(cx);
            }
            {
                let _span = bench::span("start:mods_init");
                mods::init(cx);
            }
            // Not restarted for it: the update goes in when the app quits.
            cx.on_app_quit(|cx| {
                let deadline = std::time::Instant::now() + std::time::Duration::from_millis(250);
                // Where the window was, for the next start (a quit never asks the window).
                for w in cx.windows() {
                    if let Some(w) = w.downcast::<window::AppWindow>() {
                        let _ = w.update(cx, |this, window, cx| {
                            this.drain_documents(window, cx);
                            this.close_mods_now(deadline, window, cx);
                            place::save(window, cx);
                        });
                    }
                }
                mods::finish_shared();
                telemetry::quit();
                update::apply_on_quit();
                async {}
            })
            .detach();
            #[cfg(target_os = "macos")]
            macos::init(cx);
            if fresh {
                let width = cx.primary_display().map(|d| f32::from(d.bounds().size.width));
                let zoom = settings::first_zoom(width);
                if zoom != 1.0 {
                    let _ = settings::write_person(&settings::Person { zoom, ..Default::default() });
                }
            }
            let requests = mods::install_policy();
            if let Some(tx) = mods::request_sender() {
                control::listen(tx);
            }
            let (found_bin, core) = {
                let _span = bench::span("start:core_wait");
                core()
            };
            if let Some(bin) = found_bin {
                core_bin::use_core(bin);
            }
            if core.is_ok() {
                update::after_update();
                std::thread::spawn(recovery::refresh_helpers);
            }
            match core {
                Ok(ready) => open_main_ready(ready, requests, cx),
                Err(need) => setup::open(need, requests, cx),
            }
        });
}

/// Connects to the core `use_core` chose; one that can't serve this app gets
/// the screen that fixes it.
fn connect_core() -> Result<window::CoreReady, setup::Need> {
    connect_core_with(&core_bin::path())
}

fn connect_core_with(bin: &std::path::Path) -> Result<window::CoreReady, setup::Need> {
    let _span = bench::span("start:core_connect");
    match hc::Core::connect_with(bin) {
        Ok(core) => match hc::check(&core.hello) {
            Ok(()) => Ok(window::prefetch_core(core)),
            Err(mismatch) => Err(setup::Need::Fix(mismatch)),
        },
        Err(e) => {
            eprintln!("kavex: {e:#}");
            Err(setup::Need::Install)
        }
    }
}

/// Runs `work` on its own thread now; the returned call waits for its answer
/// (a panic carries on in the caller, as if it ran there), or runs it in place
/// if no thread could start.
fn beside<T: Send + 'static>(name: &str, work: fn() -> T) -> Box<dyn FnOnce() -> T> {
    beside_fn(name, work)
}

fn beside_fn<T: Send + 'static, F: FnOnce() -> T + Send + 'static>(name: &str, work: F) -> Box<dyn FnOnce() -> T> {
    let mut work = Some(work);
    let thread = std::thread::Builder::new().name(name.into()).spawn(move || (work.take().unwrap())());
    // Wait: if spawn fails, `work` was moved into the closure — on Windows/Unix
    // spawning a named startup thread succeeds; keep `beside` fallback for tests.
    match thread {
        Ok(thread) => Box::new(move || thread.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))),
        Err(e) => panic!("cannot spawn {name} thread: {e}"),
    }
}

/// Starts writing what ships into the home `home`, each part on its own
/// thread (on Windows creating a file is slow, and these are hundreds). Each
/// returned call waits for its part, or does it now if its thread didn't start.
fn start_installs(home: std::path::PathBuf) -> Vec<Box<dyn FnOnce() -> std::io::Result<()>>> {
    type Part = fn(&std::path::Path) -> std::io::Result<()>;
    let parts: [(&str, &'static str, Part); 2] = [
        ("workspace", "start:write_workspace", |home| {
            let result = mods::write_workspace(home);
            window::install_layouts_at(home);
            result
        }),
        ("themes-icons", "start:install_themes_icons", |home| {
            settings::install_themes(home);
            programs::install_icons(home);
            Ok(())
        }),
    ];
    parts.into_iter().map(|(name, span, part)| {
        let at = home.clone();
        let thread = std::thread::Builder::new().name(name.into()).spawn(move || {
            let _span = bench::span(span);
            part(&at)
        });
        let home = home.clone();
        Box::new(move || match thread {
            Ok(thread) => thread.join().unwrap_or_else(|_| Err(std::io::Error::other(format!("{name} stopped")))),
            Err(_) => part(&home),
        }) as Box<dyn FnOnce() -> std::io::Result<()>>
    }).collect()
}

/// The main window, on a connected core.
pub fn open_main(core: std::sync::Arc<hc::Core>, requests: async_channel::Receiver<mods::Request>, cx: &mut App) {
    open_main_ready(window::CoreReady::bare(core), requests, cx);
}

fn open_main_ready(ready: window::CoreReady, requests: async_channel::Receiver<mods::Request>, cx: &mut App) {
            let (window_bounds, display_id) = place::initial(cx);
            let options = WindowOptions {
                window_bounds: Some(window_bounds),
                display_id,
                // macOS: always see-through, so a layout can draw its own title bar
                // live; the app drags the window (window/titlebar.rs).
                titlebar: Some(TitlebarOptions {
                    title: Some("Kavex".into()),
                    // Windows: hidden for good (it can't change live); the app draws it.
                    appears_transparent: cfg!(any(target_os = "macos", windows)),
                    traffic_light_position: cfg!(target_os = "macos").then(|| point(px(12.0), px(7.0))),
                }),
                app_owns_titlebar_drag: cfg!(target_os = "macos"),
                // Kavex Dev and other side-by-side builds get their own dock icon.
                app_id: Some(std::env::var("HERDR_APP_ID").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "kavex".into())),
                ..Default::default()
            };
            let _span = bench::span("start:open_window");
            cx.open_window(options, |window, cx| cx.new(|cx| window::AppWindow::new(ready, requests, window, cx)))
                .expect("cannot open the Kavex window");
            cx.activate(true);
}

#[cfg(test)]
mod tests {
    use super::beside;

    #[test]
    fn beside_answers_from_its_own_thread() {
        let answer = beside("beside-test", || std::thread::current().name().map(str::to_owned));
        assert_eq!(answer(), Some("beside-test".to_owned()));
    }

    #[test]
    fn beside_carries_a_panic_to_the_caller() {
        let answer = beside("beside-panics", || -> u8 { panic!("stopped") });
        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(answer)).unwrap_err();
        assert_eq!(caught.downcast_ref::<&str>(), Some(&"stopped"));
    }
}
