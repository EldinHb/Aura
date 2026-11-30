//! WebSocket JSON-RPC client used by the CLI and by integration tests.

use crate::*;
use anyhow::{anyhow, bail, Result};
use futures::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

#[derive(Clone)]
pub struct RpcClient {
    out: mpsc::Sender<Message>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Response>>>>,
    /// The daemon closed the connection: calls fail at once rather than wait
    /// out their timeout. Set under the `pending` lock.
    closed: Arc<AtomicBool>,
    next_id: Arc<AtomicU64>,
    events: broadcast::Sender<aura_core::Event>,
    pty: broadcast::Sender<(String, Vec<u8>)>,
    notifications: broadcast::Sender<Notification>,
    /// Set when the daemon runs another version than this client; see [`version_mismatch`].
    mismatch: Option<Arc<str>>,
}

/// What to tell the user when the daemon runs version `daemon` and the client
/// `client`, or None when they match. An app update leaves the previous daemon
/// running until the app replaces it, and `aura` from the new bundle may reach
/// it first, for instance as an orchestrator's MCP server.
pub fn version_mismatch(daemon: &str, client: &str) -> Option<String> {
    (daemon != client).then(|| {
        format!("aurad {daemon} is running, but this is aura {client}. Restart the daemon from the app (\"Restart daemon\" in the command palette), or run `aura daemon stop` and the next aura command starts {client}.")
    })
}

/// How long [`RpcClient::connect`] waits for the daemon to take the
/// connection and finish the WebSocket handshake.
pub const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

impl RpcClient {
    /// Connect to the daemon on `port`, giving up after [`CONNECT_TIMEOUT`]:
    /// one that takes the TCP connection but never answers (out of open
    /// files, say) would otherwise hang the caller for good.
    pub async fn connect(port: u16, token: &str) -> Result<Self> {
        Self::connect_within(port, token, CONNECT_TIMEOUT).await
    }

    /// [`RpcClient::connect`], giving up after `timeout`.
    pub async fn connect_within(
        port: u16,
        token: &str,
        timeout: std::time::Duration,
    ) -> Result<Self> {
        let url = format!("ws://127.0.0.1:{port}/ws?token={token}");
        // Our own socket (see aura_core::net), then the WebSocket over it.
        let connect = async {
            let tcp = aura_core::net::connect_tcp(([127, 0, 0, 1], port).into()).await?;
            anyhow::Ok(tokio_tungstenite::client_async(&url, tcp).await?)
        };
        let (ws, _) = tokio::time::timeout(timeout, connect)
            .await
            .map_err(|_| anyhow!("aurad on port {port} did not answer within {timeout:?}"))??;
        let (mut sink, mut stream) = ws.split();
        let (out, mut out_rx) = mpsc::channel::<Message>(1024);
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Response>>>> = Default::default();
        let (events, _) = broadcast::channel(4096);
        let (pty, _) = broadcast::channel(4096);
        let (notifications, _) = broadcast::channel(1024);
        tokio::spawn(async move {
            while let Some(m) = out_rx.recv().await {
                if sink.send(m).await.is_err() {
                    break;
                }
            }
        });
        let closed = Arc::new(AtomicBool::new(false));
        let closed2 = closed.clone();
        let p2 = pending.clone();
        let ev2 = events.clone();
        let pty2 = pty.clone();
        let n2 = notifications.clone();
        tokio::spawn(async move {
            while let Some(Ok(msg)) = stream.next().await {
                match msg {
                    Message::Text(t) => {
                        let v: Value = match serde_json::from_str(&t) {
                            Ok(v) => v,
                            Err(_) => continue,
                        };
                        if v.get("method").is_some() {
                            if let Ok(n) = serde_json::from_value::<Notification>(v) {
                                if n.method == "event" {
                                    if let Ok(ev) =
                                        serde_json::from_value::<aura_core::Event>(n.params.clone())
                                    {
                                        let _ = ev2.send(ev);
                                    }
                                }
                                let _ = n2.send(n);
                            }
                        } else if let Ok(r) = serde_json::from_value::<Response>(v) {
                            if let Some(id) = r.id.as_u64() {
                                if let Some(tx) = p2.lock().remove(&id) {
                                    let _ = tx.send(r);
                                }
                            }
                        }
                    }
                    Message::Binary(b) => {
                        if let Some((FRAME_PTY_OUTPUT, sid, data)) = decode_pty_frame(&b) {
                            let _ = pty2.send((sid, data.to_vec()));
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            // Fail the calls still waiting instead of letting them run into
            // their timeout, and the calls made from now on too.
            let mut pending = p2.lock();
            closed2.store(true, Ordering::SeqCst);
            pending.clear();
        });
        Ok(Self {
            out,
            pending,
            closed,
            next_id: Arc::new(AtomicU64::new(1)),
            events,
            pty,
            notifications,
            mismatch: None,
        })
    }

    /// Connect using `<data_dir>/daemon.json`, noting whether the daemon runs this version.
    pub async fn connect_from_dir(data_dir: &std::path::Path) -> Result<Self> {
        let info = read_daemon_info(data_dir)
            .ok_or_else(|| anyhow!("daemon not running (no daemon.json)"))?;
        let mut client = Self::connect(info.port, &info.token).await?;
        client.mismatch =
            version_mismatch(&info.version, env!("CARGO_PKG_VERSION")).map(Into::into);
        Ok(client)
    }

    /// Why the daemon may not understand this client: it runs another version.
    pub fn mismatch(&self) -> Option<&str> {
        self.mismatch.as_deref()
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.call_with_timeout(method, params, std::time::Duration::from_secs(120))
            .await
    }

    /// `call` for methods that may take longer than the default two minutes.
    pub async fn call_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: std::time::Duration,
    ) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock();
            if self.closed.load(Ordering::SeqCst) {
                bail!("connection closed");
            }
            pending.insert(id, tx);
        }
        let req = Request {
            id: Some(Value::from(id)),
            method: method.into(),
            params,
        };
        self.out
            .send(Message::Text(serde_json::to_string(&req)?))
            .await
            .map_err(|_| anyhow!("connection closed"))?;
        let resp = tokio::time::timeout(timeout, rx)
            .await
            .map_err(|_| anyhow!("rpc timeout for {method}"))?
            .map_err(|_| anyhow!("connection closed"))?;
        if let Some(e) = resp.error {
            // A method or parameters only one side knows: the version difference is the cause.
            if let Some(why) = self
                .mismatch
                .as_deref()
                .filter(|_| e.code == ERR_METHOD || e.code == ERR_PARAMS)
            {
                bail!("{} ({}). {why}", e.message, e.code);
            }
            bail!("{} ({})", e.message, e.code);
        }
        Ok(resp.result.unwrap_or(Value::Null))
    }

    pub async fn call_as<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
    ) -> Result<T> {
        let value = self.call(method, params).await?;
        serde_json::from_value(value).map_err(|e| match self.mismatch.as_deref() {
            Some(why) => anyhow!("could not read the reply to {method}: {e}. {why}"),
            None => e.into(),
        })
    }

    pub async fn pty_input(&self, session_id: &str, data: &[u8]) -> Result<()> {
        let frame = encode_pty_frame(FRAME_PTY_INPUT, session_id, data);
        self.out
            .send(Message::Binary(frame))
            .await
            .map_err(|_| anyhow!("connection closed"))
    }

    pub fn events(&self) -> broadcast::Receiver<aura_core::Event> {
        self.events.subscribe()
    }

    pub fn pty_output(&self) -> broadcast::Receiver<(String, Vec<u8>)> {
        self.pty.subscribe()
    }

    pub fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.notifications.subscribe()
    }
}
