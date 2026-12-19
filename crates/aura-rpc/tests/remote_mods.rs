//! Remote mods over the wire (docs/design/remote-mods.md §4): a paired
//! device calls the mods the gate lets through, gets only the notifications
//! it lets through, and never an answer that finished after it changed its
//! mind. The gate and the mods are fakes here; the mod host's own rules are
//! tested in aura-mods.

use anyhow::Result;
use aura_core::*;
use aura_rpc::client::RpcClient;
use aura_rpc::remote::RemoteModGate;
use aura_rpc::server::{ExtCall, ExtHandler, RpcServer};
use futures::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Notify};
use tokio_tungstenite::tungstenite::Message;

// ---------------------------------------------------------------------------
// The client side (as in tests/remote.rs).

/// Accepts exactly the certificate whose SHA-256 is `fp`, whatever its name.
#[derive(Debug)]
struct Pinned {
    fp: String,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        use sha2::Digest;
        let got: String = sha2::Sha256::digest(end_entity.as_ref())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if got == self.fp {
            Ok(rustls::client::danger::ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(format!(
                "fingerprint {got} is not the pinned one"
            )))
        }
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_rustls::client::TlsStream<tokio::net::TcpStream>>;

struct Remote {
    ws: Ws,
    next: u64,
}

async fn try_connect(port: u16, fp: &str) -> Result<Remote> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pinned {
            fp: fp.to_string(),
            provider,
        }))
        .with_no_client_auth();
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    let tls = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(rustls::pki_types::ServerName::try_from("aura.local")?, tcp)
        .await?;
    let (ws, _) = tokio_tungstenite::client_async(format!("wss://127.0.0.1:{port}/"), tls).await?;
    Ok(Remote { ws, next: 1 })
}

async fn connect(port: u16, fp: &str) -> Remote {
    try_connect(port, fp).await.expect("remote connection")
}

impl Remote {
    /// The full response to a call; notifications on the way are skipped.
    async fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next;
        self.next += 1;
        self.ws
            .send(Message::Text(
                json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string(),
            ))
            .await
            .unwrap();
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(10), self.ws.next())
                .await
                .expect("an answer in time")
                .expect("the connection to stay open")
                .unwrap();
            if let Message::Text(t) = msg {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v.get("id") == Some(&json!(id)) {
                    return v;
                }
            }
        }
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        let v = self.call(method, params).await;
        assert!(v.get("error").is_none(), "{method}: {v}");
        v["result"].clone()
    }

    async fn err(&mut self, method: &str, params: Value) -> i64 {
        let v = self.call(method, params).await;
        v["error"]["code"]
            .as_i64()
            .unwrap_or_else(|| panic!("{method} should fail: {v}"))
    }

    /// The server closes the connection soon.
    async fn closed(&mut self) {
        let end = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match self.ws.next().await {
                    None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
                    Some(Ok(_)) => continue,
                }
            }
        })
        .await;
        assert!(end.is_ok(), "the server should close the connection");
    }
}

impl Remote {
    /// The next notification (a message without an id).
    async fn note(&mut self) -> Value {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(10), self.ws.next())
                .await
                .expect("a notification in time")
                .expect("the connection to stay open")
                .unwrap();
            if let Message::Text(t) = msg {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v.get("id").is_none() && v["method"] != "event" {
                    return v;
                }
            }
        }
    }

    /// Send a request without waiting for its answer.
    async fn send(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next;
        self.next += 1;
        self.ws
            .send(Message::Text(
                json!({"id": id, "method": method, "params": params}).to_string(),
            ))
            .await
            .unwrap();
        id
    }

    /// The answer to request `id`.
    async fn answer(&mut self, id: u64) -> Value {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(10), self.ws.next())
                .await
                .expect("an answer in time")
                .expect("the connection to stay open")
                .unwrap();
            if let Message::Text(t) = msg {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v.get("id") == Some(&json!(id)) {
                    return v;
                }
            }
        }
    }
}

fn code(v: &Value) -> (i64, String) {
    (
        v["error"]["code"].as_i64().unwrap_or(0),
        v["error"]["data"]["code"]
            .as_str()
            .unwrap_or("")
            .to_string(),
    )
}

// ---------------------------------------------------------------------------
// A fake mod host.

/// What a mod offers: (rpc names, event names).
type Offer = (Vec<String>, Vec<String>);

/// Mod id → what it offers; a generation per change, as the host's.
#[derive(Default)]
struct Gate {
    offered: Mutex<HashMap<String, Offer>>,
    generation: std::sync::atomic::AtomicU64,
}

impl Gate {
    fn offer(&self, id: &str, rpc: &[&str], events: &[&str]) {
        self.offered.lock().insert(
            id.into(),
            (
                rpc.iter().map(|s| s.to_string()).collect(),
                events.iter().map(|s| s.to_string()).collect(),
            ),
        );
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn withdraw(&self, id: &str) {
        self.offered.lock().remove(id);
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

impl RemoteModGate for Gate {
    fn admit(&self, mod_id: &str, name: &str) -> std::result::Result<u64, &'static str> {
        match self.offered.lock().get(mod_id) {
            None => Err("not_offered"),
            Some((rpc, _)) if !rpc.iter().any(|n| n == name) => Err("not_allowed"),
            Some(_) => Ok(self.generation.load(std::sync::atomic::Ordering::SeqCst)),
        }
    }
    fn still_admits(&self, mod_id: &str, name: &str, generation: u64) -> bool {
        self.admit(mod_id, name) == Ok(generation)
    }
    fn forwards(&self, note: &Value) -> bool {
        let method = note["method"].as_str().unwrap_or("");
        if method == "mods.remote_changed" {
            return true;
        }
        match method.strip_prefix("mod.").and_then(|r| r.split_once('.')) {
            Some((id, ev)) => self
                .offered
                .lock()
                .get(id)
                .is_some_and(|(_, events)| events.iter().any(|e| e == ev)),
            None => false,
        }
    }
}

struct Host {
    calls: Mutex<Vec<ExtCall>>,
    release: Notify,
}

fn ext(host: Arc<Host>) -> ExtHandler {
    Arc::new(move |call: ExtCall| {
        let host = host.clone();
        Box::pin(async move {
            host.calls.lock().push(call.clone());
            let device = call
                .remote
                .as_ref()
                .map(|d| json!({"deviceId": d.device_id, "deviceName": d.device_name}));
            Ok(match call.method.as_str() {
                "mods.remote_list" => Some(json!([])),
                "mod.chat.status" => Some(json!({"device": device})),
                "mod.chat.slow" => {
                    host.release.notified().await;
                    Some(json!("late"))
                }
                "mod.chat.big" => Some(json!("x".repeat(9 * 1024 * 1024))),
                "mod.chat.fails" => anyhow::bail!("it failed"),
                _ => None,
            })
        })
    })
}

struct Daemon {
    local: RpcClient,
    notes: broadcast::Sender<Value>,
    gate: Arc<Gate>,
    host: Arc<Host>,
    _server: RpcServer,
}

async fn daemon(dir: &std::path::Path) -> Daemon {
    let manager = Manager::new(Arc::new(MemoryStore::default()), vec![], None);
    let (notes, _) = broadcast::channel(256);
    let gate = Arc::new(Gate::default());
    let host = Arc::new(Host {
        calls: Default::default(),
        release: Notify::new(),
    });
    let server = RpcServer::start_full(
        manager,
        dir,
        Some(ext(host.clone())),
        Some(notes.clone()),
        Some("test-window".into()),
        Some(gate.clone()),
    )
    .await
    .unwrap();
    let local = RpcClient::connect(server.info.port, &server.info.token)
        .await
        .unwrap();
    // The app's window, which may turn remote access on and pair devices.
    local
        .call("daemon.window_hello", json!({"secret": "test-window"}))
        .await
        .unwrap();
    Daemon {
        local,
        notes,
        gate,
        host,
        _server: server,
    }
}

/// Remote access on loopback, retrying another port if one was taken meanwhile.
async fn enable(d: &Daemon) -> (u16, String) {
    for _ in 0..5 {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let status = d
            .local
            .call(
                "remote.configure",
                json!({"enabled": true, "bindAddress": "127.0.0.1", "port": port}),
            )
            .await
            .unwrap();
        if status["listening"] == json!(true) {
            return (port, status["fingerprint"].as_str().unwrap().to_string());
        }
    }
    panic!("remote access did not start listening");
}

async fn paired(d: &Daemon) -> (Remote, String) {
    let (port, fp) = enable(d).await;
    let pairing = d
        .local
        .call("remote.startPairing", json!({}))
        .await
        .unwrap();
    let code = pairing["code"].as_str().unwrap().to_string();
    let mut r = connect(port, &fp).await;
    let p = r
        .ok(
            "remote.pair",
            json!({"code": code, "deviceName": "Windows PC"}),
        )
        .await;
    (r, p["deviceId"].as_str().unwrap().to_string())
}

// ---------------------------------------------------------------------------

#[tokio::test]
async fn only_offered_methods_reach_the_mods_and_they_learn_the_device() {
    let dir = tempfile::tempdir().unwrap();
    let d = daemon(dir.path()).await;
    let (mut r, device) = paired(&d).await;

    // Nothing offered: refused before any mod code runs.
    assert_eq!(
        code(&r.call("mod.chat.status", json!({})).await),
        (-32003, "not_offered".into())
    );
    d.gate
        .offer("chat", &["status", "slow", "big", "fails"], &["chats"]);
    assert_eq!(
        code(&r.call("mod.chat.signIn", json!({})).await),
        (-32003, "not_allowed".into())
    );
    assert_eq!(
        code(&r.call("mod.other.status", json!({})).await),
        (-32003, "not_offered".into())
    );
    assert!(
        d.host.calls.lock().is_empty(),
        "refused calls never reach the mods"
    );
    // Other mods.* stay refused.
    for m in [
        "mods.list",
        "mods.remote_set",
        "mods.settings.set",
        "mods.ui_source",
    ] {
        assert_eq!(r.err(m, json!({"id": "chat"})).await, -32003, "{m}");
    }
    assert_eq!(r.err("mod.chat", json!({})).await, -32602);

    let ok = r.ok("mod.chat.status", json!({})).await;
    assert_eq!(
        ok["device"],
        json!({"deviceId": device, "deviceName": "Windows PC"})
    );
    assert_eq!(r.ok("mods.remote_list", json!({})).await, json!([]));
    let call = d.host.calls.lock()[0].clone();
    assert_eq!(call.method, "mod.chat.status");
    assert!(!call.window && call.session.is_none());
    // A mod's error comes back as one.
    assert_eq!(r.err("mod.chat.fails", json!({})).await, -32000);
    // The user's own connection is not a remote one.
    let local = d.local.call("mod.chat.status", json!({})).await.unwrap();
    assert!(local["device"].is_null());
}

#[tokio::test]
async fn only_offered_notifications_reach_a_paired_device() {
    let dir = tempfile::tempdir().unwrap();
    let d = daemon(dir.path()).await;
    let (mut r, _) = paired(&d).await;
    d.gate.offer("chat", &["status"], &["chats"]);
    for (method, params) in [
        ("mod.chat.secret", json!({})),
        ("mod.other.chats", json!({})),
        ("mods.changed", json!({})),
        ("approval.request", json!({"kind": "mod", "id": "x"})),
        (
            "mods.settings.changed",
            json!({"modId": "chat", "key": "k", "value": 1}),
        ),
        ("mod.chat.chats", json!({"n": 1})),
    ] {
        d.notes
            .send(json!({"method": method, "params": params}))
            .unwrap();
    }
    let n = r.note().await;
    assert_eq!(n, json!({"method": "mod.chat.chats", "params": {"n": 1}}));
    // Switched off: its events stop at once.
    d.gate.withdraw("chat");
    d.notes
        .send(json!({"method": "mod.chat.chats", "params": {"n": 2}}))
        .unwrap();
    d.notes
        .send(json!({"method": "mods.remote_changed", "params": {}}))
        .unwrap();
    assert_eq!(r.note().await["method"], "mods.remote_changed");
}

#[tokio::test]
async fn an_answer_that_finishes_after_the_switch_changed_is_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let d = daemon(dir.path()).await;
    let (mut r, _) = paired(&d).await;
    d.gate.offer("chat", &["slow"], &[]);
    let id = r.send("mod.chat.slow", json!({})).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    // Off and on again while it runs: still not delivered.
    d.gate.withdraw("chat");
    d.gate.offer("chat", &["slow"], &[]);
    d.host.release.notify_one();
    let v = r.answer(id).await;
    assert_eq!(code(&v), (-32003, "revoked".into()));
    assert!(v.get("result").is_none() || v["result"].is_null());
    // Unchanged: delivered.
    let id = r.send("mod.chat.slow", json!({})).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    d.host.release.notify_one();
    assert_eq!(r.answer(id).await["result"], json!("late"));
}

#[tokio::test]
async fn revoking_the_device_ends_its_calls() {
    let dir = tempfile::tempdir().unwrap();
    let d = daemon(dir.path()).await;
    let (mut r, device) = paired(&d).await;
    d.gate.offer("chat", &["slow"], &[]);
    r.send("mod.chat.slow", json!({})).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    d.local
        .call("remote.revokeDevice", json!({"deviceId": device}))
        .await
        .unwrap();
    r.closed().await;
    d.host.release.notify_one();
}

#[tokio::test]
async fn limits_on_running_calls_and_sizes() {
    let dir = tempfile::tempdir().unwrap();
    let d = daemon(dir.path()).await;
    let (mut r, _) = paired(&d).await;
    d.gate.offer("chat", &["slow", "status", "big"], &[]);
    let mut running = vec![];
    for _ in 0..aura_rpc::remote::REMOTE_MOD_CALLS_PER_CONNECTION {
        running.push(r.send("mod.chat.slow", json!({})).await);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let v = r.call("mod.chat.status", json!({})).await;
    assert_eq!(code(&v), (-32000, "busy".into()));
    assert_eq!(v["error"]["data"]["retryAfterSecs"], json!(1));
    for _ in &running {
        d.host.release.notify_one();
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    for id in running {
        assert_eq!(r.answer(id).await["result"], json!("late"));
    }
    assert!(r
        .call("mod.chat.status", json!({}))
        .await
        .get("error")
        .is_none());
    // Too large either way.
    let big = "y".repeat(aura_rpc::remote::MAX_REMOTE_MOD_PARAMS + 1);
    assert_eq!(
        code(&r.call("mod.chat.status", json!({"text": big})).await),
        (-32602, "too_large".into())
    );
    assert_eq!(
        code(&r.call("mod.chat.big", json!({})).await),
        (-32000, "too_large".into())
    );
}
