//! Preserve the directory depth the browser needs to resolve ../ URLs.
//! The URL root can be above the directory we actually want to publish.

use super::{content_type, percent_decode, safe_relative_path};
use html5ever::tokenizer::{
    BufferQueue, StartTag, TagToken, Token, TokenSink, TokenSinkResult, Tokenizer, states,
};
use std::collections::BTreeSet;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Clone, Eq, Hash, PartialEq)]
pub(super) struct Site {
    pub root: PathBuf,
    folder: PathBuf,
    shared: BTreeSet<PathBuf>,
}

impl Site {
    pub fn for_page(page: &Path, folder: &Path) -> Self {
        let index = folder
            .ancestors()
            .take_while(|dir| dir.parent().is_some())
            .find(|dir| dir.join("index.html").is_file());
        let root = index.unwrap_or(folder).to_owned();
        let mut site = Self {
            folder: root.clone(),
            root,
            shared: BTreeSet::new(),
        };
        if index.is_some() {
            return site;
        }

        // File opening runs on the UI thread. Bound discovery even for large
        // generated documents, and leave the bytes served to the browser intact.
        let mut bytes = Vec::new();
        if std::fs::File::open(page)
            .and_then(|file| file.take(1024 * 1024).read_to_end(&mut bytes))
            .is_err()
        {
            return site;
        }
        let html = String::from_utf8_lossy(&bytes);
        let mut input = BufferQueue::default();
        input.push_back(html.as_ref().into());
        let mut parser = Tokenizer::new(&mut site, Default::default());
        let _ = parser.feed(&mut input);
        parser.end();
        site
    }

    fn include_asset(&mut self, url: &str) {
        let path = url.trim().split(['?', '#']).next().unwrap_or_default();
        if !path.starts_with(['.', '%']) {
            return;
        }
        let Some(decoded) = percent_decode(path) else {
            return;
        };
        let decoded = decoded.replace('\\', "/");
        let mut path = decoded.trim_start_matches("./");
        let mut base = self.folder.as_path();
        while let Some(rest) = path.strip_prefix("../") {
            if base.join(".git").exists() {
                return;
            }
            let Some(parent) = base.parent().filter(|p| p.parent().is_some()) else {
                return;
            };
            base = parent;
            path = rest.trim_start_matches("./");
        }
        if base == self.folder || path.starts_with('/') {
            return;
        }
        let Some(rel) = safe_relative_path(path) else {
            return;
        };
        let asset = base.join(&rel);
        if !asset.starts_with(base) || !is_asset(&asset) || !asset.is_file() {
            return;
        }
        // Do not grant access through symlinks, junctions or hidden directories.
        if rel.iter().any(|s| s.to_string_lossy().starts_with('.'))
            || !std::fs::canonicalize(&asset).is_ok_and(|p| p == asset)
        {
            return;
        }
        if !base.starts_with(&self.root) {
            self.root = base.to_owned();
        }
        // A sibling asset directory also holds module imports, fonts and CSS
        // images. A file directly in an ancestor grants access only to itself.
        if let Some(first) = rel.iter().next() {
            self.shared.insert(base.join(first));
        }
    }

    pub fn allows(&self, canonical: &Path) -> bool {
        if canonical.starts_with(&self.folder) {
            return true;
        }
        let Ok(relative) = canonical.strip_prefix(&self.root) else {
            return false;
        };
        is_asset(canonical)
            && !relative
                .iter()
                .any(|s| s.to_string_lossy().starts_with('.'))
            && canonical.ancestors().any(|p| self.shared.contains(p))
    }
}

fn is_asset(path: &Path) -> bool {
    let mime = content_type(path);
    matches!(
        mime,
        "text/css; charset=utf-8" | "text/javascript; charset=utf-8" | "application/wasm"
    ) || ["image/", "font/", "audio/", "video/"]
        .iter()
        .any(|prefix| mime.starts_with(prefix))
}

impl TokenSink for &mut Site {
    type Handle = ();

    fn process_token(&mut self, token: Token, _: u64) -> TokenSinkResult<()> {
        if let TagToken(tag) = token
            && tag.kind == StartTag
        {
            let name = tag.name.as_ref();
            for attr in &tag.attrs {
                match (name, attr.name.local.as_ref()) {
                    ("link", "href") | (_, "src" | "poster") => self.include_asset(&attr.value),
                    _ => {}
                }
            }
            // Markup inside inline scripts and styles isn't a resource tag.
            match name {
                "script" => return TokenSinkResult::RawData(states::ScriptData),
                "style" => return TokenSinkResult::RawData(states::Rawtext),
                "title" | "textarea" => return TokenSinkResult::RawData(states::Rcdata),
                _ => {}
            }
        }
        TokenSinkResult::Continue
    }
}
