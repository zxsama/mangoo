//! One master debug switch for the whole Core.
//!
//! Diagnostic instrumentation (writer-actor tracing, per-step timing of the
//! thumbnail-cache enqueue, startup self-tests) stays permanently in the code
//! but is silent unless the operator turns it on. Flip it on with the
//! `MANGOO_DEBUG` environment variable (`MANGOO_DEBUG=1`); leave it unset in
//! production. This is deliberately a single global gate — every diagnostic in
//! Core routes through [`enabled()`] / [`debug_log!`] so there is exactly one
//! knob to reason about, rather than scattered ad-hoc `eprintln!`s that get
//! added and stripped each debugging session.

use std::sync::OnceLock;

/// Whether verbose Core debug instrumentation is enabled. Read once from the
/// `MANGOO_DEBUG` env var on first use and cached, so hot paths pay only an
/// atomic load. Any non-empty value other than `0`/`false` counts as enabled.
pub fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        std::env::var("MANGOO_DEBUG")
            .ok()
            .map(|value| {
                let value = value.trim();
                !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false")
            })
            .unwrap_or(false)
    })
}

/// Emit a debug line to stderr, but only when the master switch is on. Prefixed
/// with `[mangoo-debug]` so it is greppable and obviously not a user-facing log.
/// Arguments are only evaluated when debug is enabled.
#[macro_export]
macro_rules! debug_log {
    ($($arg:tt)*) => {
        if $crate::debug::enabled() {
            eprintln!("[mangoo-debug] {}", format!($($arg)*));
        }
    };
}

/// Time a block and, when debug is enabled, log how long it took under `label`.
/// Returns the block's value. Zero cost when debug is off apart from the
/// (already-cached) `enabled()` check.
pub fn timed<T>(label: &str, op: impl FnOnce() -> T) -> T {
    if !enabled() {
        return op();
    }
    let start = std::time::Instant::now();
    let value = op();
    eprintln!("[mangoo-debug] {label}: {}ms", start.elapsed().as_millis());
    value
}

pub fn diagnostic_address(addr: std::net::SocketAddr) -> String {
    if addr.ip().is_loopback() || addr.ip().is_unspecified() {
        addr.to_string()
    } else {
        format!("[redacted]:{}", addr.port())
    }
}

pub fn diagnostic_text(value: &str) -> &str {
    let lower = value.to_ascii_lowercase();
    let drive_path = lower
        .as_bytes()
        .windows(3)
        .any(|v| v[0].is_ascii_alphabetic() && v[1] == b':' && matches!(v[2], b'/' | b'\\'));
    if drive_path
        || [
            r"\\",
            "/home/",
            "/users/",
            "/mnt/",
            "/volumes/",
            "/tmp/",
            "/var/folders/",
            "/private/",
            "/root/",
            "%3a%5c",
            "%3a%2f",
            "%5c%5c",
            "%2fhome%2f",
            "file:",
            "://",
            "authorization",
            "bearer ",
            "basic ",
            "password",
            "secret",
            "api_key",
            "api-key",
            "apikey",
            "token",
            "cookie",
            "x-mangoo-session",
            "private key",
            "credential",
            "code=",
            "code:",
            "\"code\"",
            "path=",
            "path:",
        ]
        .iter()
        .any(|pattern| lower.contains(pattern))
        || lower
            .split(|c: char| !c.is_ascii_hexdigit() && !matches!(c, '.' | ':'))
            .any(|word| {
                word.parse::<std::net::IpAddr>().is_ok()
                    || word.parse::<std::net::SocketAddr>().is_ok()
            })
        || lower.split_whitespace().any(|word| {
            word.split_once('@')
                .is_some_and(|(left, right)| !left.is_empty() && right.contains('.'))
        })
    {
        "[redacted]"
    } else {
        value
    }
}

#[cfg(test)]
mod privacy_tests {
    use super::{diagnostic_address, diagnostic_text};

    #[test]
    fn diagnostics_do_not_echo_paths_or_credentials() {
        let root = ["X:", "Fixtures", "folder with spaces"].join("\\");
        let address = std::net::Ipv4Addr::new(192, 168, 8, 17);
        assert_eq!(
            diagnostic_address((address, 8080).into()),
            "[redacted]:8080"
        );
        let loopback = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, 8080));
        assert_eq!(diagnostic_address(loopback), loopback.to_string());
        for message in [
            format!("open failed: {root}"),
            format!("network error at {address}:8080"),
            format!("file:{}", root.replace('\\', "/")),
            String::from("authorization missing: hidden-value"),
            String::from("access_token=hidden-value"),
        ] {
            assert_eq!(diagnostic_text(&message), "[redacted]");
        }
        assert_eq!(
            diagnostic_text("thumbnail decode failed"),
            "thumbnail decode failed"
        );
    }
}
