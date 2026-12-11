//! Minimal loopback HTTP static server for opening local `.html` files in
//! Kavex's embedded Browser with full support for relative CSS/JS/images,
//! ES modules, `fetch()`, reload-from-disk, and Design Mode.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

static SERVERS: LazyLock<Mutex<HashMap<PathBuf, u16>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn is_html_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("html") || e.eq_ignore_ascii_case("htm") || e.eq_ignore_ascii_case("xhtml"))
}

/// Start (or reuse) a loopback-only HTTP server for the nearest static site
/// (`index.html`), or just the selected file's directory for standalone pages.
pub(crate) fn serve_html_file(path: &Path) -> Result<String, String> {
    if !is_html_file(path) {
        return Err("Only local .html or .htm files can be opened in Browser.".into());
    }
    let canonical = std::fs::canonicalize(path)
        .map_err(|e| format!("Could not open {}: {e}", path.display()))?;
    if !canonical.is_file() {
        return Err(format!("{} is not a file.", path.display()));
    }
    let folder = canonical
        .parent()
        .ok_or_else(|| format!("{} has no parent directory.", canonical.display()))?;
    let root = folder
        .ancestors()
        // Don't widen the preview to an entire volume because of an index.html.
        .take_while(|dir| dir.parent().is_some())
        .find(|dir| dir.join("index.html").is_file())
        .unwrap_or(folder);
    let route = canonical
        .strip_prefix(root)
        .expect("the site root is an ancestor of the page")
        .iter()
        .map(|segment| segment.to_str().map(percent_encode))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "The file path is not valid UTF-8.".to_owned())?
        .join("/");

    let port = ensure_server(root)?;
    Ok(format!("http://127.0.0.1:{port}/{route}"))
}

fn ensure_server(root: &Path) -> Result<u16, String> {
    let mut map = SERVERS.lock().unwrap();
    if let Some(&port) = map.get(root) {
        return Ok(port);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Could not start local HTML preview server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read preview server port: {e}"))?
        .port();
    let served_root = root.to_path_buf();
    std::thread::Builder::new()
        .name(format!("kavex-html-{port}"))
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                let dir = served_root.clone();
                std::thread::spawn(move || {
                    handle_connection(stream, &dir);
                });
            }
        })
        .map_err(|e| format!("Could not spawn preview server thread: {e}"))?;
    map.insert(root.to_path_buf(), port);
    Ok(port)
}

fn handle_connection(mut stream: TcpStream, root: &Path) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let mut total = request_line.len();
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).unwrap_or(0);
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        total += n;
        if total > MAX_HEADER_BYTES {
            write_status(&mut stream, 431, "Request Header Fields Too Large");
            return;
        }
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");
    if !matches!(method, "GET" | "HEAD") {
        write_status(&mut stream, 405, "Method Not Allowed");
        return;
    }

    let path_only = raw_target.split(['?', '#']).next().unwrap_or("/");
    let Some(decoded) = percent_decode(path_only) else {
        write_status(&mut stream, 400, "Bad Request");
        return;
    };
    let Some(rel) = safe_relative_path(&decoded) else {
        write_status(&mut stream, 403, "Forbidden");
        return;
    };

    let mut candidate = root.join(rel);
    if candidate.is_dir() {
        candidate = candidate.join("index.html");
    }
    let Ok(canonical) = std::fs::canonicalize(&candidate) else {
        write_status(&mut stream, 404, "Not Found");
        return;
    };
    if !canonical.starts_with(root) || !canonical.is_file() {
        write_status(&mut stream, 403, "Forbidden");
        return;
    }
    let Ok(meta) = std::fs::metadata(&canonical) else {
        write_status(&mut stream, 404, "Not Found");
        return;
    };
    if meta.len() > MAX_FILE_BYTES {
        write_status(&mut stream, 413, "Payload Too Large");
        return;
    }
    let Ok(bytes) = std::fs::read(&canonical) else {
        write_status(&mut stream, 500, "Internal Server Error");
        return;
    };

    let mime = content_type(&canonical);
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    if method == "GET" {
        let _ = stream.write_all(&bytes);
    }
    let _ = stream.flush();
}

fn write_status(stream: &mut TcpStream, code: u16, reason: &str) {
    let body = format!("{code} {reason}\n");
    let resp = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn safe_relative_path(decoded: &str) -> Option<PathBuf> {
    if decoded.contains('\0') {
        return None;
    }
    let trimmed = decoded.trim_start_matches('/');
    let mut rel = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => rel.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(rel)
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn content_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("xhtml") => "application/xhtml+xml; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("xml") => "application/xml; charset=utf-8",
        Some("txt" | "md") => "text/plain; charset=utf-8",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn http_get(addr: &str, path: &str) -> String {
        let mut s = TcpStream::connect(addr).expect("connect");
        write!(s, "GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").unwrap();
        let mut buf = String::new();
        s.read_to_string(&mut buf).unwrap();
        buf
    }

    #[test]
    fn nested_page_can_load_assets_from_its_site_root() {
        let dir = std::env::temp_dir().join(format!("kavex-html-site-test-{}", std::process::id()));
        let site = dir.join("course");
        let lessons = site.join("course lessons");
        std::fs::create_dir_all(&lessons).unwrap();
        std::fs::create_dir_all(site.join("assets")).unwrap();
        std::fs::write(dir.join("outside.txt"), "outside the site").unwrap();
        std::fs::write(site.join("index.html"), "<title>Course</title>").unwrap();
        let lesson = lessons.join("lesson one.html");
        let html = r#"<link rel="stylesheet" href="../assets/course.css">
<script type="module" src="../assets/quiz.js"></script>"#;
        std::fs::write(&lesson, html).unwrap();
        std::fs::write(site.join("assets/course.css"), "body { color: red; }").unwrap();
        std::fs::write(site.join("assets/quiz.js"), "export const score = 1;").unwrap();

        let url = serve_html_file(&lesson).expect("serve lesson");
        let (addr, path) = url.strip_prefix("http://").unwrap().split_once('/').unwrap();
        assert_eq!(path, "course%20lessons/lesson%20one.html");
        assert!(http_get(addr, &format!("/{path}")).ends_with(html));
        let css = http_get(addr, "/assets/course.css");
        assert!(css.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(css.contains("Content-Type: text/css; charset=utf-8"));
        let js = http_get(addr, "/assets/quiz.js");
        assert!(js.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(js.contains("Content-Type: text/javascript; charset=utf-8"));
        assert!(http_get(addr, "/outside.txt").starts_with("HTTP/1.1 404 "));
        assert!(http_get(addr, "/%2e%2e%2foutside.txt").starts_with("HTTP/1.1 403 "));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn serves_local_html_and_sibling_assets_and_blocks_traversal() {
        let dir = std::env::temp_dir().join(format!("kavex-html-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let html_path = dir.join("my demo.html");
        let css_path = dir.join("style.css");
        let txt_path = dir.join("notes.txt");
        std::fs::write(&html_path, "<h1>Hello Kavex</h1>").unwrap();
        std::fs::write(&css_path, "body { color: red; }").unwrap();
        std::fs::write(&txt_path, "plain").unwrap();

        assert!(serve_html_file(&txt_path).is_err());

        let url = serve_html_file(&html_path).expect("serve html");
        assert!(url.starts_with("http://127.0.0.1:"));
        assert!(url.ends_with("/my%20demo.html"));

        let rest = url.strip_prefix("http://").unwrap();
        let (addr, path) = rest.split_once('/').unwrap();

        let resp = http_get(addr, &format!("/{path}"));
        assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(resp.contains("Content-Type: text/html; charset=utf-8"));
        assert!(resp.contains("<h1>Hello Kavex</h1>"));

        let css_resp = http_get(addr, "/style.css");
        assert!(css_resp.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(css_resp.contains("Content-Type: text/css; charset=utf-8"));
        assert!(css_resp.contains("color: red"));

        let traversal = http_get(addr, "/../etc/passwd");
        assert!(traversal.starts_with("HTTP/1.1 403 Forbidden\r\n"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
