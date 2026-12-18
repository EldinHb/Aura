//! Daemon RPC: JSON-RPC 2.0 over a loopback WebSocket, plus binary frames for
//! PTY bytes. Serves the desktop shell, the CLI and tests alike.
//!
//! Text frames carry JSON-RPC requests/responses/notifications. Binary frames
//! carry PTY data: `[kind:1][session_id:36 ascii][payload...]` where kind is
//! [`FRAME_PTY_OUTPUT`] (server->client) or [`FRAME_PTY_INPUT`] (client->server).

pub mod client;
pub mod fs;
pub mod remote;
pub mod server;
pub mod update_lock;
mod worktrees;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const FRAME_PTY_OUTPUT: u8 = 1;
pub const FRAME_PTY_INPUT: u8 = 2;
pub const SESSION_ID_LEN: usize = 36;

/// Written to `<data_dir>/daemon.json` so clients can find the daemon.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DaemonInfo {
    pub port: u16,
    pub token: String,
    pub pid: u32,
    pub version: String,
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub data_dir: String,
    /// The daemon process's birth ([`aura_core::process::process_birth`]),
    /// which tells it apart from a later process with its pid whatever the
    /// clock did since. None from daemons before 0.2.24.
    #[serde(default)]
    pub birth: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Request {
    #[serde(default)]
    pub id: Option<serde_json::Value>,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Response {
    pub id: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Notification {
    pub method: String,
    pub params: serde_json::Value,
}

pub const ERR_PARSE: i64 = -32700;
pub const ERR_METHOD: i64 = -32601;
pub const ERR_PARAMS: i64 = -32602;
pub const ERR_INTERNAL: i64 = -32000;
/// The caller may not use this method: a session's tools asked for something
/// that is the user's, or for another session.
pub const ERR_FORBIDDEN: i64 = -32003;
/// Remote listener: pair or authenticate first (`remote.pair` / `remote.auth`).
/// The connection is closed after this answer.
pub const ERR_NOT_AUTHENTICATED: i64 = -32010;
/// Remote listener: unknown or revoked device, or a wrong token. Closes.
pub const ERR_AUTH_FAILED: i64 = -32011;
/// Remote listener: the pair code is invalid, expired or used. Closes.
pub const ERR_PAIR_CODE: i64 = -32012;
/// Remote listener: too many failed pair/auth attempts from this address. Closes.
pub const ERR_RATE_LIMITED: i64 = -32013;

pub fn encode_pty_frame(kind: u8, session_id: &str, data: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(1 + SESSION_ID_LEN + data.len());
    v.push(kind);
    let mut id = [b' '; SESSION_ID_LEN];
    let b = session_id.as_bytes();
    let n = b.len().min(SESSION_ID_LEN);
    id[..n].copy_from_slice(&b[..n]);
    v.extend_from_slice(&id);
    v.extend_from_slice(data);
    v
}

pub fn decode_pty_frame(frame: &[u8]) -> Option<(u8, String, &[u8])> {
    if frame.len() < 1 + SESSION_ID_LEN {
        return None;
    }
    let kind = frame[0];
    let id = std::str::from_utf8(&frame[1..1 + SESSION_ID_LEN])
        .ok()?
        .trim_end()
        .to_string();
    Some((kind, id, &frame[1 + SESSION_ID_LEN..]))
}

/// Log targets that write whole WebSocket frames in plain text at trace
/// level: JSON-RPC payloads, device tokens and pair codes among them.
const WIRE_LOG_TARGETS: &[&str] = &["tungstenite", "tokio_tungstenite"];

/// Whether `target` is one of [`WIRE_LOG_TARGETS`] or a module of one.
pub fn is_wire_log_target(target: &str) -> bool {
    WIRE_LOG_TARGETS.iter().any(|t| {
        target == *t
            || target
                .strip_prefix(t)
                .is_some_and(|rest| rest.starts_with("::"))
    })
}

/// A global filter layer that drops the WebSocket libraries' logs whatever
/// `RUST_LOG` says (an `EnvFilter` directive would lose to a more specific
/// one such as `tungstenite::protocol=trace`). The daemon and the desktop
/// app add it to every subscriber that writes logs.
pub fn quiet_wire_logs(
) -> tracing_subscriber::filter::FilterFn<impl Fn(&tracing::Metadata<'_>) -> bool> {
    tracing_subscriber::filter::filter_fn(|m| !is_wire_log_target(m.target()))
}

/// Default data directory: `~/.aura` (override with `AURA_DATA_DIR`).
pub fn default_data_dir() -> std::path::PathBuf {
    if let Ok(p) = std::env::var("AURA_DATA_DIR") {
        return std::path::PathBuf::from(p);
    }
    dirs::home_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join(".aura")
}

/// Take the single-instance lock on a data directory. `Ok(None)` means another
/// process already holds it.
///
/// `daemon.json` cannot enforce this on its own: if that file goes missing — a
/// crash, a manual delete, or an older build removing a newer daemon's copy on
/// its way out — the "already running" check passes and a second daemon opens
/// the same SQLite database. The lock lives on the file descriptor, so the OS
/// drops it when the process exits, however it exits.
pub fn lock_data_dir(data_dir: &std::path::Path) -> anyhow::Result<Option<std::fs::File>> {
    let path = data_dir.join("daemon.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&path)
        .map_err(|e| anyhow::Error::from(e).context(format!("open {}", path.display())))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => {
            Err(anyhow::Error::from(e).context(format!("lock {}", path.display())))
        }
    }
}

/// Whether no daemon holds the data directory's lock. The lock taken to
/// find out is released at once, explicitly: dropping it would leave it held
/// for as long as a process another thread forks meanwhile keeps a copy of
/// the descriptor, and a daemon started right after would find it taken.
pub fn data_dir_free(data_dir: &std::path::Path) -> bool {
    match lock_data_dir(data_dir) {
        Ok(Some(file)) => {
            let _ = file.unlock();
            true
        }
        _ => false,
    }
}

pub fn daemon_info_path(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.join("daemon.json")
}

/// How long stopping the daemon waits for it to take the connection, and
/// then to answer the shutdown request, before it is taken for unresponsive.
pub const SHUTDOWN_ANSWER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Ask the daemon `info` describes to shut down, giving up when it does not
/// take the connection, finish the handshake, or answer within `answer` each.
pub async fn request_shutdown(
    info: &DaemonInfo,
    answer: std::time::Duration,
) -> anyhow::Result<()> {
    let c = client::RpcClient::connect_within(info.port, &info.token, answer).await?;
    c.call_with_timeout("daemon.shutdown", serde_json::json!({}), answer)
        .await?;
    Ok(())
}

/// What [`stop_daemon`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonStop {
    /// No daemon holds the data directory.
    NotRunning,
    /// The daemon took the shutdown request.
    Requested,
    /// It did not take the request in time, and was stopped by signals.
    Signalled { pid: u32 },
    /// It did not take the request, and signals did not stop it.
    Unstoppable { pid: u32 },
    /// It did not take the request, and `pid` could not be confirmed to be
    /// it (see [`is_daemon`]), so nothing was signalled; see
    /// [`unidentified_message`].
    Unidentified { pid: u32 },
}

/// Stop the daemon of `data_dir`, as `aura daemon stop` does: ask it, and
/// when it does not answer in time (see [`request_shutdown`]) or the request
/// fails, stop it with [`stop_unresponsive_daemon`].
pub async fn stop_daemon(data_dir: &std::path::Path) -> DaemonStop {
    stop_daemon_within(
        data_dir,
        SHUTDOWN_ANSWER_TIMEOUT,
        std::time::Duration::from_secs(15),
        std::time::Duration::from_secs(5),
    )
    .await
}

/// [`stop_daemon`], waiting `answer` for the daemon to answer, and `term`
/// and `kill` after each signal.
pub async fn stop_daemon_within(
    data_dir: &std::path::Path,
    answer: std::time::Duration,
    term: std::time::Duration,
    kill: std::time::Duration,
) -> DaemonStop {
    let Some(info) = read_daemon_info(data_dir) else {
        return DaemonStop::NotRunning;
    };
    let Err(e) = request_shutdown(&info, answer).await else {
        return DaemonStop::Requested;
    };
    if data_dir_free(data_dir) {
        return DaemonStop::NotRunning;
    }
    tracing::warn!(
        pid = info.pid,
        "aurad did not take the shutdown request: {e:#}"
    );
    match stop_unresponsive_daemon_within(data_dir, &info, term, kill).await {
        UnresponsiveStop::Freed => DaemonStop::Signalled { pid: info.pid },
        UnresponsiveStop::StillHeld => DaemonStop::Unstoppable { pid: info.pid },
        UnresponsiveStop::Unidentified => DaemonStop::Unidentified { pid: info.pid },
    }
}

/// What [`stop_unresponsive_daemon`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnresponsiveStop {
    /// The data directory is free: it was, or the daemon stopped.
    Freed,
    /// The daemon was signalled, and still holds the data directory.
    StillHeld,
    /// The pid of daemon.json could not be confirmed to be the daemon (see
    /// [`is_daemon`]): nothing was signalled, and it holds the directory.
    Unidentified,
}

/// What to tell the user when the aurad holding the data directory does not
/// answer and pid `pid` cannot be confirmed to be it.
pub fn unidentified_message(pid: u32) -> String {
    format!(
        "aurad does not answer, and Aura cannot confirm that process {pid} from daemon.json is that daemon, so it sent it no signal. If process {pid} is aurad, quit it by hand (kill {pid}) and start Aura again."
    )
}

/// Stop the aurad that holds `data_dir` but does not answer, such as one that
/// ran out of open files and cannot take a connection: SIGTERM, which it
/// handles by stopping its sessions' agents and exiting, then SIGKILL after
/// 15 s. Only the daemon `info` describes is signalled (see [`is_daemon`]),
/// checked again before each signal.
pub async fn stop_unresponsive_daemon(
    data_dir: &std::path::Path,
    info: &DaemonInfo,
) -> UnresponsiveStop {
    stop_unresponsive_daemon_within(
        data_dir,
        info,
        std::time::Duration::from_secs(15),
        std::time::Duration::from_secs(5),
    )
    .await
}

/// [`stop_unresponsive_daemon`], waiting `term` after SIGTERM and `kill`
/// after SIGKILL.
pub async fn stop_unresponsive_daemon_within(
    data_dir: &std::path::Path,
    info: &DaemonInfo,
    term: std::time::Duration,
    kill: std::time::Duration,
) -> UnresponsiveStop {
    let free = || data_dir_free(data_dir);
    let outcome = |free: bool| {
        if free {
            UnresponsiveStop::Freed
        } else {
            UnresponsiveStop::StillHeld
        }
    };
    if free() {
        return UnresponsiveStop::Freed;
    }
    let tick = std::time::Duration::from_millis(100);
    for (force, wait) in [(false, term), (true, kill)] {
        // Checked before each signal: the daemon may have exited meanwhile
        // and its pid gone to another process.
        if !is_daemon(data_dir, info) {
            // Before SIGKILL: SIGTERM went to the daemon, which has gone
            // since (or its pid to another process).
            if force || free() {
                return outcome(free());
            }
            tracing::warn!(
                pid = info.pid,
                "not signalled: not confirmed to be the aurad holding the data directory"
            );
            return UnresponsiveStop::Unidentified;
        }
        if force {
            tracing::warn!(pid = info.pid, "aurad did not stop in time; killing it");
        } else {
            tracing::warn!(pid = info.pid, "aurad does not answer; asking it to stop");
        }
        if !aura_core::process::terminate(info.pid, force) {
            return outcome(free());
        }
        let mut waited = std::time::Duration::ZERO;
        while waited < wait {
            tokio::time::sleep(tick).await;
            waited += tick;
            if free() {
                return UnresponsiveStop::Freed;
            }
        }
    }
    outcome(free())
}

/// Whether process `info.pid` is the daemon `info` describes, holding
/// `data_dir`: its executable is named exactly `aurad` (`aurad.exe` on
/// Windows), and
///
/// - its birth (see [`aura_core::process::process_birth`]) is the one
///   daemon.json recorded, which no other process with its pid, earlier or
///   later, has;
/// - or, for a daemon before 0.2.24 that recorded none, it holds the lock on
///   the data directory's `daemon.lock` itself (see
///   [`aura_core::process::holds_lock`]). The clock is no help here: a clock
///   set back makes an old `started_at` look later than a newer process.
///
/// Otherwise it is not confirmed, and is not signalled. A process only named
/// like it (`aurad-something`) fails the name.
pub fn is_daemon(data_dir: &std::path::Path, info: &DaemonInfo) -> bool {
    let named = aura_core::process::process_name(info.pid).is_some_and(|n| is_daemon_name(&n));
    if !named {
        return false;
    }
    match &info.birth {
        Some(birth) => aura_core::process::process_birth(info.pid).as_ref() == Some(birth),
        None => aura_core::process::holds_lock(info.pid, &data_dir.join("daemon.lock")),
    }
}

/// Whether `exe` (a path, or the name alone) is the daemon's executable.
pub fn is_daemon_name(exe: &str) -> bool {
    std::path::Path::new(exe)
        .file_name()
        .is_some_and(|f| f == "aurad" || f == "aurad.exe")
}

pub fn read_daemon_info(data_dir: &std::path::Path) -> Option<DaemonInfo> {
    let s = std::fs::read_to_string(daemon_info_path(data_dir)).ok()?;
    serde_json::from_str(&s).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pty_frame_roundtrip() {
        let id = "6bd613c3-559c-4cb9-b53c-5b1196062f48";
        let f = encode_pty_frame(FRAME_PTY_OUTPUT, id, b"hello");
        let (k, sid, data) = decode_pty_frame(&f).unwrap();
        assert_eq!(k, FRAME_PTY_OUTPUT);
        assert_eq!(sid, id);
        assert_eq!(data, b"hello");
        assert!(decode_pty_frame(b"short").is_none());
    }
}

#[cfg(test)]
mod lock_tests {
    use super::*;

    #[test]
    fn second_holder_is_refused_and_lock_is_released_on_drop() {
        // In a process of its own: a test that starts a process at the
        // moment the lock is dropped leaves a copy of its descriptor, and
        // with it the lock, in the child until that execs.
        if !aura_core::test_support::in_own_process(concat!(
            module_path!(),
            "::second_holder_is_refused_and_lock_is_released_on_drop"
        )) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let first = lock_data_dir(dir.path()).unwrap();
        assert!(first.is_some(), "first caller takes the lock");

        assert!(
            lock_data_dir(dir.path()).unwrap().is_none(),
            "second caller is refused while the first holds it"
        );

        drop(first);
        assert!(
            lock_data_dir(dir.path()).unwrap().is_some(),
            "lock is available again once the holder goes away"
        );
    }

    #[test]
    fn lock_is_independent_of_daemon_json() {
        // The exact failure: daemon.json is gone, so the advisory check passes —
        // the lock is what still has to refuse the second daemon.
        let dir = tempfile::tempdir().unwrap();
        let held = lock_data_dir(dir.path()).unwrap();
        assert!(held.is_some());
        assert!(
            read_daemon_info(dir.path()).is_none(),
            "no daemon.json in play"
        );
        assert!(
            lock_data_dir(dir.path()).unwrap().is_none(),
            "still refused without daemon.json"
        );
    }
}

#[cfg(all(test, unix))]
mod daemon_stop_tests {
    use super::*;
    use std::process::{Child, Command};
    use std::time::Duration;

    /// A long sleep run as an executable named `name` (a link to sleep, so
    /// `ps` shows that name). With `ignore_term` it ignores SIGTERM, as a
    /// daemon too stuck to act on it.
    fn named(dir: &std::path::Path, name: &str, ignore_term: bool) -> Child {
        let exe = dir.join(name);
        std::os::unix::fs::symlink("/bin/sleep", &exe).unwrap();
        let mut c = if ignore_term {
            let mut c = Command::new("/bin/sh");
            // An ignored signal stays ignored across exec.
            c.arg("-c")
                .arg(format!("trap '' TERM; exec '{}' 30", exe.display()));
            c
        } else {
            let mut c = Command::new(&exe);
            c.arg("30");
            c
        };
        let child = c.spawn().unwrap();
        // Until `ps` shows it under its name (the shell execs first).
        for _ in 0..50 {
            if aura_core::process::process_name(child.id()).is_some_and(|n| n.ends_with(name)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        child
    }

    fn info(
        dir: &std::path::Path,
        pid: u32,
        started_at: chrono::DateTime<chrono::Utc>,
    ) -> DaemonInfo {
        DaemonInfo {
            port: 1,
            token: "t".into(),
            pid,
            version: "0".into(),
            started_at,
            data_dir: dir.to_string_lossy().into_owned(),
            // As a daemon before 0.2.24 wrote it.
            birth: None,
        }
    }

    async fn stop(dir: &std::path::Path, info: &DaemonInfo) -> UnresponsiveStop {
        stop_unresponsive_daemon_within(
            dir,
            info,
            Duration::from_millis(300),
            Duration::from_millis(300),
        )
        .await
    }

    fn alive(c: &mut Child) -> bool {
        c.try_wait().unwrap().is_none()
    }

    /// Not a test: what `legacy_daemon` runs, standing in for an aurad of
    /// 0.2.23 that holds its data directory's lock and answers nothing.
    #[test]
    #[ignore]
    fn legacy_daemon_stand_in() {
        let Some(dir) = std::env::var_os("AURA_STAND_IN_DIR") else {
            return;
        };
        let _lock = lock_data_dir(std::path::Path::new(&dir))
            .unwrap()
            .expect("the data directory's lock");
        std::thread::sleep(Duration::from_secs(30));
    }

    /// A process named `aurad` (this test binary, through a link of that
    /// name) that holds `dir`'s lock itself, as an aurad does.
    fn legacy_daemon(dir: &std::path::Path) -> Child {
        let exe = dir.join("aurad");
        std::os::unix::fs::symlink(std::env::current_exe().unwrap(), &exe).unwrap();
        let child = Command::new(&exe)
            .args([
                "daemon_stop_tests::legacy_daemon_stand_in",
                "--exact",
                "--ignored",
                "--test-threads=1",
            ])
            .env("AURA_STAND_IN_DIR", dir)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let lock = dir.join("daemon.lock");
        for _ in 0..250 {
            if aura_core::process::holds_lock(child.id(), &lock) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        child
    }

    /// A port that takes TCP connections and never says a word, as an aurad
    /// out of open files whose listener still accepts.
    async fn silent_port() -> u16 {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = vec![];
            while let Ok((c, _)) = l.accept().await {
                held.push(c);
            }
        });
        port
    }

    #[tokio::test]
    async fn a_shutdown_request_to_a_silent_daemon_gives_up() {
        let dir = tempfile::tempdir().unwrap();
        let port = silent_port().await;
        let info = DaemonInfo {
            port,
            ..info(dir.path(), 1, chrono::Utc::now())
        };
        let asked = tokio::time::timeout(
            Duration::from_secs(5),
            request_shutdown(&info, Duration::from_millis(300)),
        )
        .await
        .expect("it gives up instead of hanging");
        let e = asked.unwrap_err().to_string();
        assert!(e.contains("did not answer"), "{e}");
    }

    #[tokio::test]
    async fn stopping_a_silent_daemon_falls_back_to_its_signals() {
        let dir = tempfile::tempdir().unwrap();
        // Held by the test, as the stuck daemon would hold it.
        let _held = lock_data_dir(dir.path()).unwrap().unwrap();
        let mut daemon = named(dir.path(), "aurad", false);
        let info = DaemonInfo {
            port: silent_port().await,
            birth: aura_core::process::process_birth(daemon.id()),
            ..info(
                dir.path(),
                daemon.id(),
                chrono::Utc::now() + chrono::Duration::minutes(1),
            )
        };
        std::fs::write(
            daemon_info_path(dir.path()),
            serde_json::to_string(&info).unwrap(),
        )
        .unwrap();
        let stopped = tokio::time::timeout(
            Duration::from_secs(10),
            stop_daemon_within(
                dir.path(),
                Duration::from_millis(300),
                Duration::from_millis(300),
                Duration::from_millis(300),
            ),
        )
        .await
        .expect("it gives up on the request instead of hanging");
        // The test keeps the lock, so the directory never comes free.
        assert_eq!(stopped, DaemonStop::Unstoppable { pid: daemon.id() });
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(
            daemon.wait().unwrap().signal(),
            Some(15),
            "it was sent SIGTERM"
        );
    }

    #[tokio::test]
    async fn stopping_without_a_daemon_says_so() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(stop_daemon(dir.path()).await, DaemonStop::NotRunning);
        // A daemon.json left behind, with nothing holding the directory.
        let info = info(dir.path(), 1, chrono::Utc::now());
        std::fs::write(
            daemon_info_path(dir.path()),
            serde_json::to_string(&DaemonInfo {
                port: silent_port().await,
                ..info
            })
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            stop_daemon_within(
                dir.path(),
                Duration::from_millis(200),
                Duration::from_millis(200),
                Duration::from_millis(200)
            )
            .await,
            DaemonStop::NotRunning
        );
    }

    #[test]
    fn only_the_daemon_binary_name_counts() {
        assert!(is_daemon_name("aurad"));
        assert!(is_daemon_name(
            "/Applications/Aura.app/Contents/MacOS/aurad"
        ));
        assert!(is_daemon_name("aurad.exe"));
        assert!(!is_daemon_name("aurad-unrelated"));
        assert!(!is_daemon_name("/usr/local/bin/aurad-aarch64-apple-darwin"));
        assert!(!is_daemon_name("aurad2"));
        assert!(!is_daemon_name("xaurad"));
    }

    #[tokio::test]
    async fn the_daemon_is_known_by_its_birth_whatever_the_clock_did() {
        let dir = tempfile::tempdir().unwrap();
        let _held = lock_data_dir(dir.path()).unwrap().unwrap();
        let mut daemon = named(dir.path(), "aurad", false);
        let birth = aura_core::process::process_birth(daemon.id()).unwrap();
        // The clock was set forward since: daemon.json's started_at lies
        // before the daemon's start as now computed. Its birth still matches.
        let forward = DaemonInfo {
            birth: Some(birth.clone()),
            ..info(
                dir.path(),
                daemon.id(),
                chrono::Utc::now() - chrono::Duration::hours(1),
            )
        };
        assert!(is_daemon(dir.path(), &forward));
        // The clock was set back since: an old daemon.json's started_at lies
        // in the future, and its pid went to another aurad. The birth differs.
        let reused = DaemonInfo {
            birth: Some(aura_core::process::process_birth(std::process::id()).unwrap()),
            ..info(
                dir.path(),
                daemon.id(),
                chrono::Utc::now() + chrono::Duration::hours(1),
            )
        };
        assert!(!is_daemon(dir.path(), &reused));
        assert_eq!(
            stop(dir.path(), &reused).await,
            UnresponsiveStop::Unidentified
        );
        assert!(alive(&mut daemon), "it got no signal");
        // The real one is stopped (the test still holds the lock).
        assert_eq!(
            stop(dir.path(), &forward).await,
            UnresponsiveStop::StillHeld
        );
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(daemon.wait().unwrap().signal(), Some(15));
    }

    #[tokio::test]
    async fn the_daemon_records_its_birth_in_daemon_json() {
        let dir = tempfile::tempdir().unwrap();
        let m = aura_core::Manager::new(
            std::sync::Arc::new(aura_core::MemoryStore::default()),
            vec![],
            None,
        );
        let server = server::RpcServer::start(m, dir.path(), None).await.unwrap();
        let written = read_daemon_info(dir.path()).unwrap();
        assert_eq!(
            written.birth,
            aura_core::process::process_birth(std::process::id())
        );
        assert!(written.birth.is_some());
        assert_eq!(server.info.birth, written.birth);
    }

    #[tokio::test]
    async fn a_process_only_named_like_the_daemon_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let _held = lock_data_dir(dir.path()).unwrap().unwrap();
        let mut other = named(dir.path(), "aurad-unrelated", false);
        let info = DaemonInfo {
            birth: aura_core::process::process_birth(other.id()),
            ..info(
                dir.path(),
                other.id(),
                chrono::Utc::now() + chrono::Duration::minutes(1),
            )
        };
        assert!(!is_daemon(dir.path(), &info));
        assert_eq!(
            stop(dir.path(), &info).await,
            UnresponsiveStop::Unidentified
        );
        assert!(alive(&mut other), "it got no signal");
        other.kill().unwrap();
        other.wait().unwrap();
    }

    #[tokio::test]
    async fn legacy_metadata_and_a_newer_aurad_at_its_pid_that_does_not_hold_the_lock_get_no_signal(
    ) {
        let dir = tempfile::tempdir().unwrap();
        // The lock is held (by the test), but not by the process at the pid.
        let _held = lock_data_dir(dir.path()).unwrap().unwrap();
        let mut later = named(dir.path(), "aurad", false);
        // daemon.json as 0.2.23 wrote it, no birth; the clock was set back
        // since, so its started_at lies after this newer process's start.
        let info = info(
            dir.path(),
            later.id(),
            chrono::Utc::now() + chrono::Duration::hours(1),
        );
        assert!(!is_daemon(dir.path(), &info));
        assert_eq!(
            stop(dir.path(), &info).await,
            UnresponsiveStop::Unidentified
        );
        assert!(alive(&mut later), "it got no signal");
        let said = unidentified_message(later.id());
        assert!(said.contains(&format!("kill {}", later.id())), "{said}");
        later.kill().unwrap();
        later.wait().unwrap();
    }

    #[tokio::test]
    async fn a_stuck_legacy_daemon_that_holds_the_lock_is_stopped_on_upgrade() {
        let dir = tempfile::tempdir().unwrap();
        let mut daemon = legacy_daemon(dir.path());
        // daemon.json as 0.2.23 wrote it, no birth, with the clock set
        // forward since; the daemon takes connections and never answers.
        let info = DaemonInfo {
            port: silent_port().await,
            ..info(
                dir.path(),
                daemon.id(),
                chrono::Utc::now() - chrono::Duration::hours(1),
            )
        };
        std::fs::write(
            daemon_info_path(dir.path()),
            serde_json::to_string(&info).unwrap(),
        )
        .unwrap();
        assert!(is_daemon(dir.path(), &info), "it holds the lock itself");
        let stopped = stop_daemon_within(
            dir.path(),
            Duration::from_millis(300),
            Duration::from_secs(5),
            Duration::from_secs(5),
        )
        .await;
        assert_eq!(stopped, DaemonStop::Signalled { pid: daemon.id() });
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(daemon.wait().unwrap().signal(), Some(15));
        assert!(
            lock_data_dir(dir.path()).unwrap().is_some(),
            "the directory is free"
        );
    }

    #[tokio::test]
    async fn the_daemon_is_killed_when_it_ignores_the_request_to_stop() {
        let dir = tempfile::tempdir().unwrap();
        // Held by the test: the fake daemon never frees the directory.
        let _held = lock_data_dir(dir.path()).unwrap().unwrap();
        let mut daemon = named(dir.path(), "aurad", true);
        let info = DaemonInfo {
            birth: aura_core::process::process_birth(daemon.id()),
            ..info(
                dir.path(),
                daemon.id(),
                chrono::Utc::now() + chrono::Duration::minutes(1),
            )
        };
        assert!(is_daemon(dir.path(), &info));
        assert_eq!(
            stop(dir.path(), &info).await,
            UnresponsiveStop::StillHeld,
            "the test still holds the lock"
        );
        let status = daemon.wait().unwrap();
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(
            status.signal(),
            Some(9),
            "SIGTERM was ignored, SIGKILL was not"
        );
    }
}
