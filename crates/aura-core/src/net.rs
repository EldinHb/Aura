//! Sockets no child process inherits: each is created while no child can
//! start (see [`crate::process::no_spawning`]). macOS makes a socket, then
//! marks it close-on-exec, in two steps; a child started in between would
//! keep it for as long as it runs (a listener's port stays taken, a closed
//! connection stays open).
use crate::process::no_spawning;
use std::io;
use std::net::SocketAddr;

/// A TCP listener whose socket, and every connection it accepts, is made
/// under [`no_spawning`].
pub struct Listener {
    #[cfg(unix)]
    inner: tokio::io::unix::AsyncFd<std::net::TcpListener>,
    #[cfg(not(unix))]
    inner: tokio::net::TcpListener,
}

impl Listener {
    /// Bind and listen on `addr`. Needs a tokio runtime.
    pub fn bind(addr: SocketAddr) -> io::Result<Self> {
        let l = {
            let _no_children = no_spawning();
            std::net::TcpListener::bind(addr)?
        };
        l.set_nonblocking(true)?;
        #[cfg(unix)]
        let inner = tokio::io::unix::AsyncFd::new(l)?;
        #[cfg(not(unix))]
        let inner = tokio::net::TcpListener::from_std(l)?;
        Ok(Self { inner })
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        #[cfg(unix)]
        return self.inner.get_ref().local_addr();
        #[cfg(not(unix))]
        return self.inner.local_addr();
    }

    pub async fn accept(&self) -> io::Result<(tokio::net::TcpStream, SocketAddr)> {
        #[cfg(unix)]
        loop {
            let mut ready = self.inner.readable().await?;
            let accepted = {
                let _no_children = no_spawning();
                ready.get_inner().accept()
            };
            match accepted {
                Ok((tcp, peer)) => {
                    tcp.set_nonblocking(true)?;
                    return Ok((tokio::net::TcpStream::from_std(tcp)?, peer));
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => ready.clear_ready(),
                Err(e) => return Err(e),
            }
        }
        #[cfg(not(unix))]
        self.inner.accept().await
    }
}

/// `inner`, each of its polls run under [`no_spawning`]: for a library
/// future that makes its sockets inside a poll, with no hook to make them
/// ourselves (the HTTP client's connector). The lock is never held across
/// an await, only while a poll runs, so children wait one poll at most.
/// `inner` must not start a child process itself.
pub fn no_spawning_while_polled<F: std::future::Future>(inner: F) -> NoSpawningWhilePolled<F> {
    NoSpawningWhilePolled {
        inner: Box::pin(inner),
    }
}

/// See [`no_spawning_while_polled`].
pub struct NoSpawningWhilePolled<F> {
    inner: std::pin::Pin<Box<F>>,
}

impl<F: std::future::Future> std::future::Future for NoSpawningWhilePolled<F> {
    type Output = F::Output;
    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<F::Output> {
        let _no_children = no_spawning();
        self.inner.as_mut().poll(cx)
    }
}

/// Connect to `addr` over TCP, the socket made under [`no_spawning`].
pub async fn connect_tcp(addr: SocketAddr) -> io::Result<tokio::net::TcpStream> {
    let socket = {
        let _no_children = no_spawning();
        if addr.is_ipv4() {
            tokio::net::TcpSocket::new_v4()?
        } else {
            tokio::net::TcpSocket::new_v6()?
        }
    };
    socket.connect(addr).await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;

    /// Run `make_and_close` `times` times while children keep starting; it
    /// returns whether its socket outlived it.
    async fn with_children_starting(
        times: usize,
        mut make_and_close: impl AsyncFnMut() -> bool,
    ) -> bool {
        let _children = crate::test_support::children_starting();
        for _ in 0..times {
            if make_and_close().await {
                return true;
            }
        }
        false
    }

    /// Closed means its port is free again within a moment: no child kept
    /// the listener (a child that did would hold it as long as it runs, 5 s
    /// here). Not at once: a child that any thread starts as the listener
    /// closes (other tests start some outside the lock) holds a copy of
    /// every descriptor, close-on-exec or not, for some microseconds until
    /// it starts its program; on Linux too. Listening again waits that out
    /// in the product as well (aura-rpc's bind grace).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_child_process_keeps_a_listener() {
        let any: SocketAddr = "127.0.0.1:0".parse().unwrap();
        let kept = with_children_starting(20_000, async || {
            let l = Listener::bind(any).unwrap();
            let addr = l.local_addr().unwrap();
            drop(l);
            let give_up = std::time::Instant::now() + Duration::from_secs(1);
            while std::net::TcpListener::bind(addr).is_err() {
                if std::time::Instant::now() > give_up {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            false
        })
        .await;
        assert!(!kept, "a child process kept the listening socket");
    }

    /// Closed means the peer sees it at once: no child kept the accepted or
    /// the connecting socket open. Ours close with a reset (linger 0), so the
    /// many connections leave no TIME_WAIT behind to run out of ports.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_child_process_keeps_a_connection() {
        let any: SocketAddr = "127.0.0.1:0".parse().unwrap();
        let l = Listener::bind(any).unwrap();
        let addr = l.local_addr().unwrap();
        // Plain sockets for the other ends, so only ours are on trial.
        let plain = std::net::TcpListener::bind(any).unwrap();
        let plain_addr = plain.local_addr().unwrap();
        let kept = with_children_starting(300, async || {
            let mut ends = vec![];
            for _ in 0..20 {
                let peer = std::net::TcpStream::connect(addr).unwrap();
                let (accepted, _) = l.accept().await.unwrap();
                let ours = connect_tcp(plain_addr).await.unwrap();
                let (other, _) = plain.accept().unwrap();
                for s in [accepted, ours] {
                    s.set_zero_linger().unwrap();
                }
                ends.push(peer);
                ends.push(other);
            }
            !ends.into_iter().all(|s| {
                // macOS refuses options on a socket already reset: ended.
                if s.set_read_timeout(Some(Duration::from_millis(500)))
                    .is_err()
                {
                    return true;
                }
                match std::io::Read::read(&mut &s, &mut [0u8; 1]) {
                    Ok(n) => n == 0,
                    // Still open when the wait ran out.
                    Err(e) => !matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ),
                }
            })
        })
        .await;
        assert!(!kept, "a child process kept a connection open");
    }
}
