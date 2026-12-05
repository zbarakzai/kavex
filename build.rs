//! Embeds the default mods (defaults/mods/**), the program icons
//! (defaults/icons/*) and the frame's mods (defaults/frame/**) so Kavex can
//! install them.
//!
//! Worktrees may share one target dir, and with it this script and its output.
//! So nothing here names this checkout: paths are relative to the package and
//! the generated code includes files through the compiling crate's
//! `CARGO_MANIFEST_DIR`.

use std::path::Path;

/// FNV-1a 64-bit: matches `mods::fingerprint` so shipped file hashes are
/// precomputed at compile time instead of hashing 900+ files at every launch.
fn fnv1a_hex(bytes: &[u8]) -> String {
    let h = bytes.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100000001b3));
    format!("{h:016x}")
}

fn walk(dir: &Path, base: &Path, root: &Path, out: &mut Vec<String>, hashed: &mut Vec<String>, combined: &mut Vec<u8>) {
    let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        if p.is_dir() {
            walk(&p, base, root, out, hashed, combined);
        } else {
            let path = p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
            println!("cargo:rerun-if-changed={path}");
            let rel = p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            let bytes = std::fs::read(&p).unwrap();
            let hash = fnv1a_hex(&bytes);
            combined.extend_from_slice(rel.as_bytes());
            combined.push(0);
            combined.extend_from_slice(hash.as_bytes());
            combined.push(b'\n');
            out.push(format!("    ({rel:?}, include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{path}\"))),"));
            hashed.push(format!("    ({rel:?}, {hash:?}, include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{path}\"))),"));
        }
    }
}

fn embed(base: &Path, folder: &str, name: &str, file: &str) {
    println!("cargo:rerun-if-changed={folder}");
    let mut lines = Vec::new();
    let mut hashed = Vec::new();
    let mut combined = Vec::new();
    let root = base.join(folder);
    walk(&root, base, &root, &mut lines, &mut hashed, &mut combined);
    let tree_hash = fnv1a_hex(&combined);
    let code = format!(
        "#[allow(dead_code)]\npub const {name}: &[(&str, &[u8])] = &[\n{}\n];\n\
         #[allow(dead_code)]\npub const {name}_HASHED: &[(&str, &str, &[u8])] = &[\n{}\n];\n\
         #[allow(dead_code)]\npub const {name}_HASH: &str = {tree_hash:?};\n",
        lines.join("\n"),
        hashed.join("\n"),
    );
    std::fs::write(Path::new(&std::env::var("OUT_DIR").unwrap()).join(file), code).unwrap();
}

fn main() {
    let base = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    embed(&base, "defaults/mods", "DEFAULT_MODS", "default_mods.rs");
    embed(&base, "defaults/icons", "DEFAULT_ICONS", "default_icons.rs");
    embed(&base, "defaults/frame", "FRAME_MODS", "frame_mods.rs");

    // Windows takes the window, taskbar and Start menu icon from the program file.
    #[cfg(windows)]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=assets/icons/kavex.ico");
        winresource::WindowsResource::new().set_icon("assets/icons/kavex.ico").compile().expect("cannot embed the icon");
    }
}
