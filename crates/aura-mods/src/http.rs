//! `aura.http.fetch`: HTTP(S) requests with an optional ETag cache. Bodies come back as text, or
//! with `responseType: "base64"` as the raw bytes in base64 (images and other binary answers,
//! which text decoding would corrupt).

use crate::runtime::ModError;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::OnceLock;
use std::time::Duration;

const CACHE_ENTRIES: usize = 512;
const MAX_BODY: usize = 64 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchArgs {
    pub url: String,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub cache: Option<String>,
    /// `"text"` (the default): the body as UTF-8 text in `text`. `"base64"`: the body's bytes,
    /// base64-encoded, in `base64` (and `text` empty); never served from the ETag cache.
    #[serde(default)]
    pub response_type: Option<String>,
}

#[derive(Clone)]
struct Cached {
    etag: String,
    status: u16,
    headers: BTreeMap<String, String>,
    text: String,
}

/// One HTTP client and ETag cache shared by every mod. Cache keys include the
/// mod id and the request's Authorization header, so nothing is shared across
/// mods or accounts.
#[derive(Default)]
pub struct Http {
    client: OnceLock<reqwest::Client>,
    cache: Mutex<(HashMap<String, Cached>, VecDeque<String>)>,
}

impl Http {
    fn client(&self) -> Result<&reqwest::Client, ModError> {
        if let Some(c) = self.client.get() {
            return Ok(c);
        }
        let c = client_builder()
            .build()
            .map_err(|e| ModError::failed(format!("start the HTTP client: {e}")))?;
        Ok(self.client.get_or_init(|| c))
    }

    fn cache_key(mod_id: &str, a: &FetchArgs) -> String {
        let auth = a
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        // Hash the credential rather than keeping it in the key.
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        auth.hash(&mut h);
        let accept = a
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("accept"))
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        format!("{mod_id}\u{0}{:x}\u{0}{accept}\u{0}{}", h.finish(), a.url)
    }

    pub async fn fetch(&self, mod_id: &str, a: FetchArgs) -> Result<Value, ModError> {
        let method = a
            .method
            .clone()
            .unwrap_or_else(|| "GET".into())
            .to_uppercase();
        let method = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|_| ModError::invalid(format!("bad HTTP method {method}")))?;
        let binary = match a.response_type.as_deref() {
            None | Some("text") => false,
            Some("base64") => true,
            Some(other) => {
                return Err(ModError::invalid(format!(
                    "responseType must be \"text\" or \"base64\", not {other:?}"
                )))
            }
        };
        let cacheable =
            !binary && a.cache.as_deref() == Some("etag") && method == reqwest::Method::GET;
        let key = cacheable.then(|| Self::cache_key(mod_id, &a));
        let cached = key
            .as_ref()
            .and_then(|k| self.cache.lock().0.get(k).cloned());

        let mut req = self
            .client()?
            .request(method, &a.url)
            .timeout(Duration::from_millis(a.timeout_ms.unwrap_or(30_000)));
        for (k, v) in &a.headers {
            req = req.header(k, v);
        }
        if let Some(c) = &cached {
            req = req.header("If-None-Match", &c.etag);
        }
        if let Some(body) = a.body {
            req = req.body(body);
        }
        let resp = req.send().await.map_err(|e| {
            if e.is_timeout() {
                ModError::new("timeout", format!("{}: timed out", a.url))
            } else {
                ModError::failed(format!("{}: {e}", a.url))
            }
        })?;
        let status = resp.status().as_u16();
        let mut headers = BTreeMap::new();
        for (k, v) in resp.headers() {
            if let Ok(v) = v.to_str() {
                headers
                    .entry(k.as_str().to_ascii_lowercase())
                    .and_modify(|e: &mut String| {
                        e.push_str(", ");
                        e.push_str(v);
                    })
                    .or_insert_with(|| v.to_string());
            }
        }
        if status == 304 {
            if let Some(c) = cached {
                // Fresh rate-limit headers of the 304 win over the stored ones.
                let mut merged = c.headers.clone();
                for (k, v) in &headers {
                    if k.starts_with("x-ratelimit") || k == "date" {
                        merged.insert(k.clone(), v.clone());
                    }
                }
                return Ok(
                    json!({"status": c.status, "ok": true, "headers": merged, "text": c.text, "cached": true}),
                );
            }
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| ModError::failed(format!("{}: reading the answer: {e}", a.url)))?;
        if bytes.len() > MAX_BODY {
            return Err(ModError::failed(format!("{}: answer too large", a.url)));
        }
        if binary {
            use base64::Engine as _;
            return Ok(json!({
                "status": status,
                "ok": (200..300).contains(&status),
                "headers": headers,
                "text": "",
                "base64": base64::engine::general_purpose::STANDARD.encode(&bytes),
                "cached": false,
            }));
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();
        if let (Some(key), 200, Some(etag)) = (key, status, headers.get("etag").cloned()) {
            let mut c = self.cache.lock();
            let (map, order) = &mut *c;
            if map
                .insert(
                    key.clone(),
                    Cached {
                        etag,
                        status,
                        headers: headers.clone(),
                        text: text.clone(),
                    },
                )
                .is_none()
            {
                order.push_back(key);
            }
            while order.len() > CACHE_ENTRIES {
                if let Some(old) = order.pop_front() {
                    map.remove(&old);
                }
            }
        }
        Ok(json!({
            "status": status,
            "ok": (200..300).contains(&status),
            "headers": headers,
            "text": text,
            "cached": false,
        }))
    }
}

/// The host of `url`, for the permission check. Only http(s) is allowed.
pub fn host_of(url: &str) -> Result<String, ModError> {
    let parsed =
        reqwest::Url::parse(url).map_err(|e| ModError::invalid(format!("bad URL {url}: {e}")))?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err(ModError::invalid(format!("{url}: only http(s) is allowed")));
    }
    parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .ok_or_else(|| ModError::invalid(format!("{url} has no host")))
}

/// How the HTTP client is set up.
fn client_builder() -> reqwest::ClientBuilder {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .connector_layer(NoSpawningLayer)
}

/// Wraps the HTTP client's connector (DNS, proxy, TCP and TLS, all as
/// reqwest does them) so that its polls run under
/// [`aura_core::process::no_spawning`]: the connector makes its socket inside
/// a poll, and a child process started before the socket is marked
/// close-on-exec (macOS does that in a second step) would keep the
/// connection open. See [`aura_core::net::no_spawning_while_polled`].
#[derive(Clone, Copy)]
struct NoSpawningLayer;

impl<S> tower_layer::Layer<S> for NoSpawningLayer {
    type Service = NoSpawning<S>;
    fn layer(&self, inner: S) -> NoSpawning<S> {
        NoSpawning(inner)
    }
}

#[derive(Clone)]
struct NoSpawning<S>(S);

impl<S: tower_service::Service<R>, R> tower_service::Service<R> for NoSpawning<S> {
    type Response = S::Response;
    type Error = S::Error;
    type Future = aura_core::net::NoSpawningWhilePolled<S::Future>;

    fn poll_ready(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), S::Error>> {
        self.0.poll_ready(cx)
    }

    fn call(&mut self, req: R) -> Self::Future {
        let _no_children = aura_core::process::no_spawning();
        aura_core::net::no_spawning_while_polled(self.0.call(req))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Records, when asked for a name, whether children were held back,
    /// and answers with `addr`. The resolver runs inside the connector, as
    /// the making of the socket does.
    struct Recording {
        addr: std::net::SocketAddr,
        held: Arc<Mutex<Vec<bool>>>,
    }

    impl reqwest::dns::Resolve for Recording {
        fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let (addr, held) = (self.addr, self.held.clone());
            Box::pin(async move {
                held.lock().push(aura_core::process::no_spawning_held());
                let addrs: reqwest::dns::Addrs = Box::new(std::iter::once(addr));
                Ok(addrs)
            })
        }
    }

    /// A one-request-at-a-time server answering every request with `body` (and an ETag).
    async fn serve(body: &'static [u8]) -> String {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = server.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = server.accept().await {
                let mut buf = [0u8; 4096];
                let mut req = vec![];
                while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => req.extend_from_slice(&buf[..n]),
                    }
                }
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(head.as_bytes()).await;
                let _ = s.write_all(body).await;
            }
        });
        format!("http://{addr}/img")
    }

    fn args(url: &str, response_type: Option<&str>) -> FetchArgs {
        FetchArgs {
            url: url.into(),
            method: None,
            headers: BTreeMap::new(),
            body: None,
            timeout_ms: Some(5_000),
            cache: Some("etag".into()),
            response_type: response_type.map(String::from),
        }
    }

    /// Bytes that are not UTF-8 (a PNG header) come back intact as base64, never from the cache.
    #[tokio::test]
    async fn base64_answers_carry_the_raw_bytes() {
        const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\xff\xfe\x80";
        let url = serve(PNG).await;
        let http = Http::default();
        for _ in 0..2 {
            let r = http.fetch("m", args(&url, Some("base64"))).await.unwrap();
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(r["base64"].as_str().unwrap())
                .unwrap();
            assert_eq!(bytes, PNG);
            assert_eq!(r["text"], "");
            assert_eq!(r["cached"], false);
            assert_eq!(r["headers"]["content-type"], "image/png");
        }
        // As text the same bytes are not intact (what base64 is for).
        let r = http.fetch("m", args(&url, None)).await.unwrap();
        assert!(r.get("base64").is_none());
        assert_ne!(r["text"].as_str().unwrap().as_bytes(), PNG);
    }

    #[tokio::test]
    async fn an_unknown_response_type_is_refused() {
        let err = Http::default()
            .fetch("m", args("http://127.0.0.1:9/", Some("blob")))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("responseType"), "{err}");
    }

    /// The client connects (resolving, making its socket) while children
    /// are held back; requests still work through it.
    #[tokio::test]
    async fn the_client_connects_while_no_child_can_start() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = server.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = server.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let mut req = vec![];
                    while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => req.extend_from_slice(&buf[..n]),
                        }
                    }
                    let _ = s
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                        .await;
                });
            }
        });
        let held = Arc::new(Mutex::new(vec![]));
        let client = client_builder()
            .dns_resolver(Arc::new(Recording {
                addr,
                held: held.clone(),
            }))
            .build()
            .unwrap();
        let url = format!("http://aura-test.invalid:{}/", addr.port());
        let body = client.get(&url).send().await.unwrap().text().await.unwrap();
        assert_eq!(body, "ok");
        assert_eq!(*held.lock(), vec![true]);
    }
}
