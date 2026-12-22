//! Embeds the built web client (`web/dist`) in the server executable.
//!
//! Writes `web_assets.rs`, a table that `src/web/client.rs` includes. Without a
//! build of the web client the table is empty and the server says so on `/`.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

fn main() {
    let dist = PathBuf::from(env("CARGO_MANIFEST_DIR")).join("../web/dist");
    let out = PathBuf::from(env("OUT_DIR"));
    println!("cargo:rerun-if-changed=build.rs");
    // Cargo watches everything below a folder, and runs this script every time
    // while the folder does not exist, so it notices the first build too.
    println!("cargo:rerun-if-changed={}", dist.display());

    // Vite empties dist before it writes, so a build next to this one can take
    // a file away. That leaves the client out; the next cargo build has it.
    let table = asset_table(&dist, &out).unwrap_or_else(|error| {
        if dist.exists() {
            println!("cargo:warning=no web client in this server: {error}");
        }
        String::new()
    });
    fs::write(
        out.join("web_assets.rs"),
        format!("static EMBEDDED: &[Asset] = &[\n{table}];\n"),
    )
    .expect("write the web client table");
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("Cargo sets {name}"))
}

fn asset_table(dist: &Path, out: &Path) -> io::Result<String> {
    // A dist without its page is not a build.
    fs::metadata(dist.join("index.html"))?;
    let mut files = Vec::new();
    collect(dist, &mut files)?;
    files.sort();

    let copies = out.join("web");
    let _ = fs::remove_dir_all(&copies);
    fs::create_dir_all(&copies)?;
    let mut table = String::new();
    for file in files.iter().filter(|file| !is_brotli(file)) {
        let path = file
            .strip_prefix(dist)
            .expect("collected below dist")
            .to_str()
            .ok_or_else(|| io::Error::other("file names must be UTF-8"))?;
        let brotli = with_brotli_suffix(file);
        let brotli = match files.binary_search(&brotli) {
            Ok(_) => format!("Some({})", body(&brotli, &copies)?),
            Err(_) => "None".to_string(),
        };
        table.push_str(&format!(
            "    Asset {{ path: {:?}, content_type: {:?}, identity: {}, brotli: {brotli} }},\n",
            format!("/{path}"),
            content_type(path),
            body(file, &copies)?,
        ));
    }
    Ok(table)
}

fn collect(folder: &Path, files: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_dir() {
            collect(&path, files)?;
        } else {
            files.push(path);
        }
    }
    Ok(())
}

/// One response body with its ETag. The compiler reads a copy, named after its
/// content, so a web build that runs meanwhile cannot change it.
fn body(file: &Path, copies: &Path) -> io::Result<String> {
    let bytes = fs::read(file)?;
    let hash: String = Sha256::digest(&bytes)[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let copy = copies.join(&hash);
    fs::write(&copy, bytes)?;
    Ok(format!(
        "Body {{ etag: {:?}, bytes: include_bytes!({copy:?}) }}",
        format!("\"{hash}\"")
    ))
}

fn is_brotli(file: &Path) -> bool {
    file.extension().is_some_and(|extension| extension == "br")
}

fn with_brotli_suffix(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(".br");
    name.into()
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit_once('.').map_or("", |(_, extension)| extension) {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}
