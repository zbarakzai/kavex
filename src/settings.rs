//! Live settings and the resolved layout look, including persisted app zoom.
//!
//! Kavex has one theme in two halves, `kavex` (dark) and `kavex-light`, shown
//! by appearance: each a palette in `themes/<name>.json` plus optional color
//! overrides. Chrome colors are derived from the palette (dark or light by its
//! background), so overrides only need what they change.

use crate::vt::Rgb;
use gpui::{Hsla, Pixels, Rgba, px};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// A terminal palette, as a theme file holds it.
#[derive(Clone)]
struct Palette {
    background: u32,
    foreground: u32,
    selection: u32,
    cursor: Option<u32>,
    ansi: [u32; 16],
}

/// Kavex's theme: its dark half and its light half, shown by appearance.
pub const DARK: &str = "kavex";
pub const LIGHT: &str = "kavex-light";

/// The two halves (defaults/themes), written to `themes/` when missing; a person may edit them there.
const THEMES: &[(&str, &str)] = &[
    (DARK, include_str!("../defaults/themes/kavex.json")),
    (LIGHT, include_str!("../defaults/themes/kavex-light.json")),
];

// Fingerprints (mods::fingerprint) of the versions releases wrote: a file still
// like one of them is replaced by the current one; a person's edited copy stays.
const RELEASED_THEMES: &[(&str, &[&str])] = &[(DARK, &["0551d02233071695"])];

// Themes Kavex no longer has, by the fingerprints of their shipped versions:
// an unchanged copy is removed, an edited one stays (unused). zaki.json is the
// dark half under Zaki's name, in a home copied from Zaki.
const RETIRED_THEMES: &[(&str, &[&str])] = &[
    ("win98", &["e85289ec8aff0bde", "6f4c38ef6e9bc187"]),
    ("atom-one-dark", &["5a98b66a84727c00", "120084e2507575bc"]),
    ("zaki", &["0551d02233071695"]),
];

/// `themes/<name>.json`: a palette, plus `colors` overrides like settings.json's.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ThemeFile {
    background: String,
    foreground: String,
    selection: String,
    cursor: Option<String>,
    ansi: [String; 16],
    #[serde(default)]
    colors: BTreeMap<String, String>,
}

fn theme_path(name: &str) -> std::path::PathBuf {
    crate::mods::app_dir().join("themes").join(format!("{name}.json"))
}

/// Writes the theme's halves into the home folder `home`, and removes the
/// retired themes it still holds unchanged (it reads no environment: it runs
/// on a start thread, main.rs).
pub fn install_themes(home: &std::path::Path) {
    let folder = home.join("themes");
    let _ = std::fs::create_dir_all(&folder);
    for (name, text) in THEMES {
        let released = RELEASED_THEMES.iter().find(|(n, _)| n == name).map_or(&[][..], |(_, v)| *v);
        install_theme(&folder.join(format!("{name}.json")), text, released);
    }
    for (name, versions) in RETIRED_THEMES {
        if let Err(error) = crate::mods::retire_shipped_file(&folder.join(format!("{name}.json")), versions) {
            tracing::warn!("cannot retire theme {name}: {error}");
        }
    }
}

fn install_theme(path: &std::path::Path, text: &str, released: &[&str]) {
    let stale = std::fs::read_to_string(path).ok().is_some_and(|s| released.contains(&crate::mods::fingerprint(s.replace("\r\n", "\n").as_bytes()).as_str()));
    if !path.exists() || stale {
        let _ = crate::persist::write_atomic(path, text.as_bytes());
    }
}

/// A half of the theme: its file in themes/, else as shipped (before the file
/// is there, or after someone deletes it).
fn palette(name: &str) -> Result<(Palette, BTreeMap<String, String>), String> {
    match std::fs::read_to_string(theme_path(name)) {
        Ok(text) => parse_theme_file(name, &text),
        Err(_) => Ok(shipped_palette(name)),
    }
}

/// A half as shipped; the dark one for any other name.
fn shipped_palette(name: &str) -> (Palette, BTreeMap<String, String>) {
    let text = THEMES.iter().find(|(n, _)| *n == name).unwrap_or(&THEMES[0]).1;
    parse_theme_file(name, text).expect("the shipped themes parse (shipped_theme_files)")
}

fn parse_theme_file(name: &str, text: &str) -> Result<(Palette, BTreeMap<String, String>), String> {
    let f: ThemeFile = serde_json::from_str(text).map_err(|e| format!("themes/{name}.json: {e}"))?;
    let c = |k: &str, v: &str| {
        let h = v.trim().trim_start_matches('#');
        (h.len() == 6).then(|| u32::from_str_radix(h, 16).ok()).flatten().ok_or(format!("themes/{name}.json: {k} {v:?} is not #rrggbb"))
    };
    let mut ansi = [0; 16];
    for (i, v) in f.ansi.iter().enumerate() {
        ansi[i] = c(&format!("ansi[{i}]"), v)?;
    }
    for (k, v) in &f.colors {
        if parse_hex(v).is_none() {
            return Err(format!("themes/{name}.json: colors.{k}: {v:?} is not #rrggbb or #rrggbbaa"));
        }
    }
    let cursor = f.cursor.as_deref().map(|v| c("cursor", v)).transpose()?;
    let p = Palette {
        background: c("background", &f.background)?,
        foreground: c("foreground", &f.foreground)?,
        selection: c("selection", &f.selection)?,
        cursor,
        ansi,
    };
    Ok((p, f.colors))
}

// Terminals draw selected text in the theme's `selection`; text fields use the accent (mods.rs).
#[test]
fn the_themes_selection_shows_on_every_surface() {
    // WCAG relative luminance, and the contrast ratio between two colors.
    fn luminance(rgb: u32) -> f64 {
        let channel = |shift: u32| {
            let c = ((rgb >> shift) & 0xff) as f64 / 255.0;
            if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
    }
    let contrast = |a: u32, b: u32| {
        let (a, b) = (luminance(a), luminance(b));
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    };
    for name in [DARK, LIGHT] {
        let (palette, colors) = shipped_palette(name);
        let color = |k: &str| u32::from_str_radix(colors[k].trim_start_matches('#'), 16).unwrap();
        for (surface, under) in [("background", palette.background), ("well", color("well")), ("card", color("card")), ("popover", color("popover"))] {
            let ratio = contrast(palette.selection, under);
            assert!(ratio >= 1.4, "{name}: a selection is {ratio:.2}:1 on {surface}, too faint to see");
        }
    }
}

#[test]
fn shipped_theme_files() {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("defaults/themes");
    let mut found = std::collections::BTreeSet::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") { continue; }
        let name = path.file_stem().unwrap().to_str().unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        parse_theme_file(name, &text).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(THEMES.iter().find(|(n, _)| *n == name).unwrap().1, text);
        found.insert(name.to_owned());
    }
    assert_eq!(found, [DARK, LIGHT].map(String::from).into());
    assert!(!is_light(shipped_palette(DARK).0.background) && is_light(shipped_palette(LIGHT).0.background));
}

#[test]
fn theme_files_upgrade_from_releases_and_keep_personal_edits() {
    let root = std::env::temp_dir().join(format!("kavex-theme-upgrades-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("kavex.json");
    let released = "{ \"released\": true }\n";
    let fingerprint = crate::mods::fingerprint(released.as_bytes());
    install_theme(&path, "current", &[&fingerprint]);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "current");
    std::fs::write(&path, released.replace('\n', "\r\n")).unwrap();
    install_theme(&path, "current", &[&fingerprint]);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "current");
    std::fs::write(&path, "edited").unwrap();
    install_theme(&path, "current", &[&fingerprint]);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "edited");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn installing_themes_keeps_edited_copies_of_retired_ones() {
    let root = std::env::temp_dir().join(format!("kavex-retired-themes-{}", std::process::id()));
    let folder = root.join("themes");
    std::fs::create_dir_all(&folder).unwrap();
    let old = folder.join("atom-one-dark.json");
    std::fs::write(&old, "personal theme").unwrap();
    install_themes(&root);
    assert_eq!(std::fs::read_to_string(&old).unwrap(), "personal theme");
    for (name, text) in THEMES {
        assert_eq!(std::fs::read_to_string(folder.join(format!("{name}.json"))).unwrap(), *text);
    }
    std::fs::remove_dir_all(root).unwrap();
}

fn is_light(c: u32) -> bool {
    let ch = |s: u32| ((c >> s) & 255) as f32 / 255.0;
    0.2126 * ch(16) + 0.7152 * ch(8) + 0.0722 * ch(0) > 0.5
}

fn hex(c: u32) -> String {
    format!("#{c:06x}")
}

fn mix(a: u32, b: u32, t: f32) -> u32 {
    [16, 8, 0].iter().fold(0, |acc, s| {
        let (x, y) = (((a >> s) & 255) as f32, ((b >> s) & 255) as f32);
        acc | (((x * (1.0 - t) + y * t).round() as u32) << s)
    })
}

/// Every color the app and mods use, resolved. Values are `#rrggbb` or `#rrggbbaa`.
pub type Theme = BTreeMap<String, String>;

/// The panel colors around a palette. `chrome` (sidebars, bars) and
/// `canvas` (behind cards) step away from the terminal's background:
/// darker on a dark theme, toward warm grey on a light one.
fn resolve(p: &Palette, overrides: &BTreeMap<String, String>) -> Theme {
    let bg = p.background;
    let light = is_light(bg);
    let fg = if light { 0x1b1b1e } else { 0xeeeeef };
    let [working, blocked, done] = [p.ansi[3], p.ansi[1], p.ansi[4]];
    let (popover, raised, hover, selected, border, input, canvas, chrome) = if light {
        let warm = 0xe8e8e2;
        (hex(bg), hex(mix(bg, 0, 0.035)), "#0000000c".into(), "#00000012".into(), "#00000017".into(), "#00000026".into(), mix(bg, warm, 0.2), mix(bg, warm, 0.6))
    } else {
        (
            hex(mix(bg, 0xffffff, 0.06)),
            hex(mix(bg, 0xffffff, 0.09)),
            "#ffffff0e".into(),
            "#ffffff17".into(),
            "#ffffff18".into(),
            "#ffffff24".into(),
            mix(bg, 0, 0.16),
            mix(bg, 0, 0.32),
        )
    };
    let mut t: Theme = [
        ("background", hex(bg)),
        ("terminal_foreground", hex(p.foreground)),
        ("foreground", hex(fg)),
        ("surface", hex(bg)),
        ("canvas", hex(canvas)),
        ("chrome", hex(chrome)),
        ("popover", popover),
        ("raised", raised),
        ("hover", hover),
        ("selected", selected),
        ("border", border),
        ("input", input),
        ("muted", hex(mix(bg, fg, if light { 0.66 } else { 0.6 }))),
        ("dim", hex(mix(bg, fg, if light { 0.46 } else { 0.38 }))),
        ("accent", hex(p.ansi[4])),
        ("accent_foreground", hex(bg)),
        ("solid", hex(fg)),
        ("solid_foreground", hex(if light { 0xffffff } else { mix(bg, 0, 0.28) })),
        ("ring", hex(mix(bg, fg, 0.7))),
        ("selection", hex(p.selection)),
        ("cursor", hex(p.cursor.unwrap_or(p.foreground))),
        ("working", hex(working)),
        ("blocked", hex(blocked)),
        ("done", hex(done)),
        ("idle", hex(mix(bg, fg, 0.38))),
        ("unknown", hex(mix(bg, fg, 0.38))),
        // The design's names the frame itself draws with; the kavex themes set their own.
        ("card", hex(mix(bg, if light { 0 } else { 0xffffff }, if light { 0.035 } else { 0.05 }))),
        ("pill", hex(mix(bg, if light { 0 } else { 0xffffff }, if light { 0.07 } else { 0.08 }))),
        ("text_secondary", hex(mix(bg, fg, 0.78))),
        ("accent_text", hex(p.ansi[4])),
        ("failed", hex(p.ansi[1])),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    for (i, c) in p.ansi.iter().enumerate() {
        t.insert(format!("ansi{i}"), hex(*c));
    }
    for (k, v) in overrides {
        t.insert(k.clone(), v.clone());
    }
    t
}

/// settings.json: preferences used where a layout leaves its look unset.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Person {
    /// How big the whole app is drawn (1 = as designed). The zoom keys change it.
    pub zoom: f32,
    pub sounds: Sounds,
    /// The herdr-core to use, when it isn't where Kavex looks (core_bin.rs).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub core: Option<String>,
    /// Fonts for layouts that don't set their own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f32>,
    /// The panels' font (their sizes follow zoom).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui_font: Option<String>,
    /// Anonymous usage data (telemetry.rs). On unless set to false.
    #[serde(skip_serializing_if = "is_true")]
    pub telemetry: bool,
    /// Allow terminal programs (including remote ones) to copy text locally.
    #[serde(skip_serializing_if = "is_true")]
    pub clipboard_write: bool,
    /// Minimum terminal text contrast ratio; 1 leaves program colors unchanged.
    pub minimum_contrast: f32,
    /// macOS Option sends Alt shortcuts, or follows the keyboard layout.
    #[serde(skip_serializing_if = "OptionAsAlt::is_auto")]
    pub option_as_alt: OptionAsAlt,
    /// Light or dark: the system's, or one always.
    #[serde(skip_serializing_if = "Appearance::is_system")]
    pub appearance: Appearance,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub colors: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    #[default]
    System,
    Light,
    Dark,
}

impl Appearance {
    fn is_system(&self) -> bool {
        *self == Appearance::System
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OptionAsAlt {
    #[default]
    Auto,
    Off,
    On,
}

impl OptionAsAlt {
    fn is_auto(&self) -> bool {
        *self == Self::Auto
    }
}

fn is_true(b: &bool) -> bool {
    *b
}

impl Default for Person {
    fn default() -> Self {
        Person {
            zoom: 1.0,
            sounds: Sounds::default(),
            core: None,
            font: None,
            font_size: None,
            ui_font: None,
            telemetry: true,
            clipboard_write: true,
            minimum_contrast: 1.0,
            option_as_alt: OptionAsAlt::Auto,
            appearance: Appearance::System,
            colors: BTreeMap::new(),
        }
    }
}

/// What the app runs with: the shown layout's look over the defaults, at
/// the person's zoom. Everything reads this one value.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub font_family: String,
    pub font_size: f32,
    pub ui_font_family: String,
    pub ui_font_size: f32,
    /// How big the whole app is drawn (1 = as designed). The zoom keys change it.
    pub zoom: f32,
    /// The theme's half showing: `kavex` (dark) or `kavex-light`.
    pub theme: String,
    /// Whether the window is dark now (the person's `appearance`, else the system's).
    pub dark: bool,
    /// Any theme color by name (see `theme()` in herdr.d.ts), `#rrggbb` or `#rrggbbaa`.
    pub colors: BTreeMap<String, String>,
    /// Space between a terminal's edge and its text, in px: [x, y].
    pub terminal_padding: [f32; 2],
    /// 0..1: below 1, what's behind a terminal shows through.
    pub terminal_opacity: f32,
    pub clipboard_write: bool,
    pub minimum_contrast: f32,
    pub option_as_alt: OptionAsAlt,
    pub sounds: Sounds,
}

/// Attention sounds: when an agent needs you, and when one finished while you
/// weren't looking. `done` / `blocked`: an MP3 file instead of the bundled one
/// (absolute, or relative to ~/.config/kavex).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Sounds {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked: Option<String>,
}

impl Default for Sounds {
    fn default() -> Self {
        Sounds { enabled: true, done: None, blocked: None }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            font_family: DEFAULT_FONT.into(),
            font_size: 13.0,
            ui_font_family: DEFAULT_UI_FONT.into(),
            ui_font_size: 13.0,
            zoom: 1.0,
            theme: DARK.into(),
            dark: true,
            colors: BTreeMap::new(),
            terminal_padding: [10.0, 6.0],
            terminal_opacity: 1.0,
            clipboard_write: true,
            minimum_contrast: 1.0,
            option_as_alt: OptionAsAlt::Auto,
            sounds: Sounds::default(),
        }
    }
}

impl Settings {
    pub fn compose(person: &Person, look: &crate::layout::Look, system_dark: bool) -> Settings {
        let d = Settings::default();
        let mut colors = person.colors.clone();
        colors.extend(look.colors.clone().unwrap_or_default());
        let dark = match person.appearance {
            Appearance::System => system_dark,
            Appearance::Light => false,
            Appearance::Dark => true,
        };
        Settings {
            // The layout's own, else the person's, else Kavex's.
            font_family: look.font.clone().or(person.font.clone()).unwrap_or(d.font_family),
            font_size: look.font_size.or(person.font_size).unwrap_or(d.font_size),
            ui_font_family: look.ui_font.clone().or(person.ui_font.clone()).unwrap_or(d.ui_font_family),
            ui_font_size: d.ui_font_size,
            zoom: person.zoom,
            theme: (if dark { DARK } else { LIGHT }).into(),
            dark,
            colors,
            terminal_padding: look.terminal_padding.unwrap_or(d.terminal_padding),
            terminal_opacity: look.terminal_opacity.unwrap_or(1.0).clamp(0.0, 1.0),
            sounds: person.sounds.clone(),
            clipboard_write: person.clipboard_write,
            minimum_contrast: person.minimum_contrast,
            option_as_alt: person.option_as_alt,
        }
    }

    pub(crate) fn resolved_theme(&self) -> Theme {
        // A broken theme file shows the half as shipped (problems() names it).
        let (p, mut colors) = palette(&self.theme).unwrap_or_else(|_| shipped_palette(&self.theme));
        colors.extend(self.colors.clone());
        resolve(&p, &colors)
    }
}

pub fn parse_hex(s: &str) -> Option<Hsla> {
    let h = s.trim().trim_start_matches('#');
    let v = u32::from_str_radix(h, 16).ok()?;
    let (rgb, a) = match h.len() {
        6 => (v, 255),
        8 => (v >> 8, v & 255),
        _ => return None,
    };
    Some(
        Rgba {
            r: ((rgb >> 16) & 255) as f32 / 255.0,
            g: ((rgb >> 8) & 255) as f32 / 255.0,
            b: (rgb & 255) as f32 / 255.0,
            a: a as f32 / 255.0,
        }
        .into(),
    )
}

pub fn rgb(s: &str) -> Rgb {
    let h = s.trim().trim_start_matches('#');
    let v = u32::from_str_radix(&h[..h.len().min(6)], 16).unwrap_or(0xff00ff);
    Rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}

impl Settings {
    /// Problems an agent should hear about before the file is applied.
    pub fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        for name in [DARK, LIGHT] {
            if let Err(e) = palette(name) {
                out.push(e);
            }
        }
        out.dedup();
        for (k, v) in &self.colors {
            if parse_hex(v).is_none() {
                out.push(format!("colors.{k}: {v:?} is not #rrggbb or #rrggbbaa"));
            }
        }
        if !(1.0..=21.0).contains(&self.minimum_contrast) {
            out.push(format!("minimum_contrast {} is outside 1..21", self.minimum_contrast));
        }
        if !(6.0..=72.0).contains(&self.font_size) {
            out.push(format!("font_size {} is outside 6..72", self.font_size));
        }
        out
    }
}

pub fn path() -> std::path::PathBuf {
    crate::mods::app_dir().join("settings.json")
}

struct ResolvedState {
    settings: Rc<Settings>,
    theme: Rc<Theme>,
    hsla: HashMap<String, Hsla>,
    vt_theme: crate::vt::Theme,
}

static REVISION: AtomicU64 = AtomicU64::new(1);

impl ResolvedState {
    fn new(settings: Settings, theme: Theme) -> Self {
        let hsla: HashMap<String, Hsla> = theme
            .iter()
            .filter_map(|(k, v)| Some((k.clone(), parse_hex(v)?)))
            .collect();
        let vt_theme = build_vt_theme(&theme, settings.minimum_contrast);
        Self {
            settings: Rc::new(settings),
            theme: Rc::new(theme),
            hsla,
            vt_theme,
        }
    }
}

fn build_vt_theme(t: &Theme, minimum_contrast: f32) -> crate::vt::Theme {
    const ANSI_KEYS: [&str; 16] = [
        "ansi0", "ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6", "ansi7",
        "ansi8", "ansi9", "ansi10", "ansi11", "ansi12", "ansi13", "ansi14", "ansi15",
    ];
    let get = |k: &str| rgb(t.get(k).map(String::as_str).unwrap_or("#ff00ff"));
    let mut palette16 = [Rgb::default(); 16];
    for (i, c) in palette16.iter_mut().enumerate() {
        *c = get(ANSI_KEYS[i]);
    }
    crate::vt::Theme {
        fg: get("terminal_foreground"),
        bg: get("background"),
        cursor: get("cursor"),
        selection_bg: get("selection"),
        agent_bar: t.get("card").or_else(|| t.get("hover")).map(|c| rgb(c)),
        palette16,
        minimum_contrast,
    }
}

thread_local! {
    static CURRENT: RefCell<ResolvedState> = RefCell::new(ResolvedState::new(
        Settings::default(),
        resolve(&shipped_palette(DARK).0, &BTreeMap::new()),
    ));
}

const ZOOM_MIN: f32 = 0.5;
const ZOOM_MAX: f32 = 3.0;

pub fn revision() -> u64 {
    REVISION.load(Ordering::Relaxed)
}

pub fn get() -> Rc<Settings> {
    CURRENT.with(|c| c.borrow().settings.clone())
}

/// The resolved theme: every color by name.
pub fn theme() -> Rc<Theme> {
    CURRENT.with(|c| c.borrow().theme.clone())
}

/// Cached terminal theme (rebuilt only when settings/theme change).
pub fn vt_theme() -> crate::vt::Theme {
    CURRENT.with(|c| c.borrow().vt_theme.clone())
}

/// A theme color as GPUI paint (magenta if missing, so mistakes show).
pub fn color(name: &str) -> Hsla {
    CURRENT.with(|c| c.borrow().hsla.get(name).copied().unwrap_or(gpui::hsla(0.83, 1.0, 0.5, 1.0)))
}

/// A theme color name, or a literal `#rrggbb[aa]`.
pub fn color_or_literal(v: &str) -> Hsla {
    if v.starts_with('#') {
        parse_hex(v).unwrap_or_else(|| color(v))
    } else {
        CURRENT.with(|c| {
            c.borrow()
                .hsla
                .get(v)
                .copied()
                .unwrap_or_else(|| parse_hex(v).unwrap_or(gpui::hsla(0.83, 1.0, 0.5, 1.0)))
        })
    }
}

/// Reads settings.json (writing the defaults if it's missing), or says why it can't be used.
pub fn load_person() -> Result<Person, String> {
    let p = path();
    if !p.exists() {
        let _ = crate::persist::write_atomic(&p, serde_json::to_string_pretty(&Person::default()).unwrap() + "\n");
    }
    let text = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    let person: Person = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if !(ZOOM_MIN..=ZOOM_MAX).contains(&person.zoom) {
        return Err(format!("zoom {} is outside {ZOOM_MIN}..{ZOOM_MAX}", person.zoom));
    }
    Ok(person)
}

/// The value of settings.json's own `telemetry`, read even when the file has
/// another problem: an explicit `false` always counts.
pub fn telemetry_setting(person: &Result<Person, String>) -> bool {
    match person {
        Ok(p) => p.telemetry,
        Err(_) => {
            let raw = std::fs::read_to_string(path()).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
            raw.and_then(|v| v.get("telemetry").and_then(serde_json::Value::as_bool)).unwrap_or(true)
        }
    }
}

pub fn write_person(person: &Person) -> std::io::Result<()> {
    crate::persist::write_atomic(&path(), serde_json::to_string_pretty(person).unwrap_or_default() + "\n")
}

/// Installs new settings; returns whether anything changed.
pub fn set(s: Settings) -> bool {
    #[cfg(target_os = "macos")]
    gpui_macos::set_option_as_alt(match s.option_as_alt {
        OptionAsAlt::Auto => None,
        OptionAsAlt::Off => Some(false),
        OptionAsAlt::On => Some(true),
    });
    CURRENT.with(|c| {
        if *c.borrow().settings == s {
            return false;
        }
        let theme = s.resolved_theme();
        gpui_shell::set_pixel_scale(s.zoom);
        REVISION.fetch_add(1, Ordering::Relaxed);
        *c.borrow_mut() = ResolvedState::new(s, theme);
        true
    })
}

/// The zoom a first start picks: the system's text size (GNOME's large text,
/// Windows' "make text bigger"), a little more on a big screen at 100%
/// (logical px: a scaled screen already draws bigger), in tenths.
pub fn first_zoom(display_width: Option<f32>) -> f32 {
    let text = system_text_scale().clamp(1.0, 2.0);
    let screen = if display_width.is_some_and(|w| w >= 2400.0) { 1.15 } else { 1.0 };
    ((text * screen * 10.0).round() / 10.0).clamp(ZOOM_MIN, ZOOM_MAX)
}

fn system_text_scale() -> f32 {
    let run = |cmd: &str, args: &[&str]| -> Option<String> {
        let out = crate::spawn::command(cmd).args(args).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    };
    if cfg!(windows) {
        // Percent, 100..225, as REG_DWORD hex.
        return run("reg", &["query", r"HKCU\Software\Microsoft\Accessibility", "/v", "TextScaleFactor"])
            .and_then(|o| o.split_whitespace().last().and_then(|h| u32::from_str_radix(h.trim_start_matches("0x"), 16).ok()))
            .map_or(1.0, |p| p as f32 / 100.0);
    }
    if cfg!(target_os = "linux") {
        return run("gsettings", &["get", "org.gnome.desktop.interface", "text-scaling-factor"]).and_then(|o| o.trim().parse().ok()).unwrap_or(1.0);
    }
    1.0
}

/// The next zoom level in `steps` tenths (0 resets).
pub fn next_zoom(steps: i32) -> f32 {
    if steps == 0 {
        return 1.0;
    }
    ((zoom() * 10.0).round() + steps as f32).clamp(ZOOM_MIN * 10.0, ZOOM_MAX * 10.0) / 10.0
}

pub fn zoom() -> f32 {
    get().zoom
}

/// A designed size in px, at the current zoom.
pub fn z(v: f32) -> Pixels {
    px(v * zoom())
}

pub fn font_size() -> f32 {
    get().font_size * zoom()
}

pub fn ui_font_size() -> f32 {
    get().ui_font_size * zoom()
}

/// Font families on this machine (the bundled ones and the home's included).
static FONTS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

pub fn note_fonts(names: &[String]) {
    *FONTS.lock().unwrap() = Some(names.iter().map(|n| n.to_lowercase()).collect());
    REVISION.fetch_add(1, Ordering::Relaxed);
}

static HOME_FONTS_DIRTY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

pub fn mark_home_fonts_dirty() {
    HOME_FONTS_DIRTY.store(true, Ordering::Relaxed);
}

/// Font files the home brings: `fonts/` and each mod's `fonts/` (a layout's
/// look travels with its mod). Loads the ones not loaded
/// yet; true when any was.
pub fn load_home_fonts(cx: &mut gpui::App) -> bool {
    if !HOME_FONTS_DIRTY.swap(false, Ordering::Relaxed) {
        return false;
    }
    static LOADED: std::sync::LazyLock<Mutex<std::collections::HashSet<PathBuf>>> =
        std::sync::LazyLock::new(|| Mutex::new(std::collections::HashSet::new()));
    let home = crate::mods::app_dir();
    let mut dirs = vec![home.join("fonts")];
    dirs.extend(std::fs::read_dir(home.join("mods")).into_iter().flatten().flatten().map(|e| e.path().join("fonts")));
    let mut new = Vec::new();
    let mut loaded = LOADED.lock().unwrap();
    for dir in dirs {
        for path in std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()) {
            let font = path.extension().and_then(|e| e.to_str()).is_some_and(|e| matches!(e.to_lowercase().as_str(), "ttf" | "otf" | "ttc"));
            if font && !loaded.contains(&path) && let Ok(bytes) = std::fs::read(&path) {
                new.push(std::borrow::Cow::Owned(bytes));
                loaded.insert(path);
            }
        }
    }
    if new.is_empty() {
        return false;
    }
    if let Err(e) = cx.text_system().add_fonts(new) {
        tracing::warn!("fonts in {} not loaded: {e:#}", home.display());
    }
    FONTS_ADDED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let all = cx.text_system().all_font_names();
    note_fonts(&all);
    crate::mods::note_fonts_from(all);
    true
}

static FONTS_ADDED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// How many times fonts were added while running: text shaped before may now
/// fall back to other glyphs.
pub fn fonts_added() -> u64 {
    FONTS_ADDED.load(std::sync::atomic::Ordering::Relaxed)
}

/// The terminal font, or the bundled default when this machine lacks it:
/// the platform's own fallback is proportional and breaks the grid.
pub fn terminal_font() -> String {
    let family = get().font_family.clone();
    match FONTS.lock().unwrap().as_ref() {
        Some(have) if !have.contains(&family.to_lowercase()) => DEFAULT_FONT.into(),
        _ => family,
    }
}

/// Fonts Kavex ships, so the defaults look the same everywhere.
pub const BUNDLED_FONTS: &[&[u8]] = &[
    include_bytes!("../assets/fonts/GeistMono-Variable.ttf"),
    include_bytes!("../assets/fonts/GeistMono-Italic-Variable.ttf"),
    include_bytes!("../assets/fonts/Geist.ttf"),
    include_bytes!("../assets/fonts/Figtree-Variable.ttf"),
    include_bytes!("../assets/fonts/JetBrainsMono-Variable.ttf"),
    include_bytes!("../assets/fonts/JetBrainsMono-Italic-Variable.ttf"),
    SYMBOLS_FONT_FILE,
];

/// The symbols font itself: terminals read icons' glyphs from it directly.
pub const SYMBOLS_FONT_FILE: &[u8] = include_bytes!("../assets/fonts/SymbolsNerdFont-Regular.ttf");

/// Nerd Font icons for terminals, under any font (MIT, nerd-fonts).
pub const SYMBOLS_FONT: &str = "Symbols Nerd Font";

/// Terminals' font unless a layout or settings.json picks another.
pub const DEFAULT_FONT: &str = "JetBrains Mono";

/// The panels' font unless a layout or settings.json picks another.
pub const DEFAULT_UI_FONT: &str = "Figtree";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_look_wins_and_settings_fill_what_it_leaves_unset() {
        let person = Person {
            font: Some("person".into()), font_size: Some(19.0), ui_font: Some("person-ui".into()),
            colors: [("accent".into(), "#123456".into())].into(),
            ..Person::default()
        };
        let look = crate::layout::Look {
            font: Some("layout".into()), font_size: Some(14.0), ui_font: Some("layout-ui".into()),
            colors: Some([("accent".into(), "#abcdef".into()), ("text".into(), "#ffffff".into())].into()),
            ..Default::default()
        };
        let inherited = Settings::compose(&person, &crate::layout::Look::default(), true);
        assert_eq!((inherited.font_family.as_str(), inherited.font_size, inherited.ui_font_family.as_str(), inherited.ui_font_family.as_str()), ("person", 19.0, "person-ui", "person-ui"));
        assert_eq!(inherited.colors["accent"], "#123456");
        let own = Settings::compose(&person, &look, true);
        assert_eq!((own.font_family.as_str(), own.font_size, own.ui_font_family.as_str(), own.ui_font_family.as_str()), ("layout", 14.0, "layout-ui", "layout-ui"));
        assert_eq!(own.colors["accent"], "#abcdef");
        assert_eq!(own.colors["text"], "#ffffff");
    }

    #[test]
    fn option_as_alt_defaults_to_auto_and_round_trips() {
        let default: Person = serde_json::from_str("{}").unwrap();
        assert_eq!(default.option_as_alt, OptionAsAlt::Auto);
        for (value, expected) in [("auto", OptionAsAlt::Auto), ("off", OptionAsAlt::Off), ("on", OptionAsAlt::On)] {
            let person: Person = serde_json::from_value(serde_json::json!({"option_as_alt": value})).unwrap();
            let settings = Settings::compose(&person, &crate::layout::Look::default(), true);
            assert_eq!(settings.option_as_alt, expected);
            assert_eq!(serde_json::to_value(settings).unwrap()["option_as_alt"], value);
        }
        assert!(serde_json::from_value::<Person>(serde_json::json!({"option_as_alt": "left"})).is_err());
    }

    #[test]
    fn minimum_contrast_defaults_off_and_validates_the_ratio() {
        let default: Person = serde_json::from_str("{}").unwrap();
        assert_eq!(default.minimum_contrast, 1.0);
        assert_eq!(Settings::default().minimum_contrast, 1.0);
        for ratio in [1.0, 1.6, 21.0, 0.0, 21.1] {
            let person: Person = serde_json::from_value(serde_json::json!({"minimum_contrast": ratio})).unwrap();
            let settings = Settings::compose(&person, &crate::layout::Look::default(), true);
            assert_eq!(settings.minimum_contrast, ratio);
            assert_eq!(serde_json::to_value(person).unwrap()["minimum_contrast"], serde_json::json!(ratio));
            assert_eq!(settings.problems().is_empty(), (1.0..=21.0).contains(&ratio));
        }
    }

    #[test]
    fn program_clipboard_writes_default_on_and_can_be_disabled() {
        let default: Person = serde_json::from_str("{}").unwrap();
        assert!(default.clipboard_write);
        let off: Person = serde_json::from_str(r#"{"clipboard_write":false}"#).unwrap();
        assert!(!Settings::compose(&off, &crate::layout::Look::default(), true).clipboard_write);
        assert_eq!(serde_json::to_value(off).unwrap()["clipboard_write"], false);
    }

    #[test]
    fn shipped_looks_leave_the_person_their_fonts() {
        use crate::layout::Node;
        let person = Person { font_size: Some(19.0), ..Person::default() };
        let main: Node = serde_json::from_str(include_str!("../defaults/layouts/main.json")).unwrap();
        assert!(main.look.colors.is_none() && main.look.font.is_none() && main.look.font_size.is_none() && main.look.ui_font.is_none());
        assert_eq!(Settings::compose(&Person::default(), &main.look, true).font_size, 13.0);
        assert_eq!((main.look.terminal_padding, main.look.terminal_opacity), (Some([18.0, 12.0]), Some(0.0)));
        let terminals: Node = serde_json::from_str(include_str!("../defaults/layouts/terminals.json")).unwrap();
        assert_eq!(Settings::compose(&person, &terminals.look, true).font_size, 15.0);
        assert_eq!(terminals.look.terminal_opacity, Some(0.0));
        assert_eq!(Settings::compose(&person, &main.look, true).font_size, 19.0);
    }

    /// Kavex has one theme: its dark half or its light half, by appearance. A
    /// `theme` that settings.json or a layout still names is read and ignored.
    #[test]
    fn the_theme_follows_the_appearance_and_old_theme_picks_are_ignored() {
        use crate::layout::Node;
        let person: Person = serde_json::from_str(r#"{"theme": {"light": "paper", "dark": "graphite"}}"#).unwrap();
        let layout: Node = serde_json::from_str(r#"{"id": "root", "type": "row", "theme": "atom-one-dark", "children": []}"#).unwrap();
        for (appearance, system_dark, theme) in [
            (Appearance::System, true, DARK),
            (Appearance::System, false, LIGHT),
            (Appearance::Dark, false, DARK),
            (Appearance::Light, true, LIGHT),
        ] {
            let person = Person { appearance, ..person.clone() };
            let settings = Settings::compose(&person, &layout.look, system_dark);
            assert_eq!((settings.theme.as_str(), settings.dark), (theme, theme == DARK));
        }
        assert!(serde_json::to_value(&person).unwrap().get("theme").is_none(), "rewriting settings.json drops it");
    }

    /// The guide agents read (written to the home folder) explains every
    /// settings.json key.
    #[test]
    fn the_guide_explains_every_setting() {
        let all = Person { core: Some(String::new()), font: Some(String::new()), font_size: Some(1.0), ui_font: Some(String::new()), telemetry: false, clipboard_write: false, appearance: Appearance::Light, colors: [("text".into(), String::new())].into(), ..Person::default() };
        let keys: Vec<String> = serde_json::to_value(&all).unwrap().as_object().unwrap().keys().cloned().collect();
        let guide = include_str!("../defaults/AGENTS.md");
        let section = guide.split("## The person").nth(1).and_then(|s| s.split("\n## ").next()).unwrap_or_default();
        let missing: Vec<&String> = keys.iter().filter(|k| !section.contains(&format!("`{k}`"))).collect();
        assert!(missing.is_empty(), "defaults/AGENTS.md (## The person) doesn't explain: {missing:?}");
    }
}
