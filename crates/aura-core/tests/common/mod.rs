//! A fake provider for the B2 tests: records what the manager asks of it
//! and lets the test push events.
#![allow(dead_code)]

use aura_core::*;
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
pub struct Seen {
    pub sink: Option<EventSink>,
    pub sent: Vec<String>,
    pub declined: Vec<(String, Option<String>)>,
    pub interrupts: u32,
}
pub type Shared = Arc<Mutex<Seen>>;

struct Driver_(Shared);

#[async_trait::async_trait]
impl Driver for Driver_ {
    async fn send(&self, input: Input) -> anyhow::Result<()> {
        self.0.lock().sent.push(input.text);
        Ok(())
    }
    async fn interrupt(&self) -> anyhow::Result<()> {
        self.0.lock().interrupts += 1;
        Ok(())
    }
    async fn respond_approval(&self, id: &str, d: ApprovalDecision) -> anyhow::Result<()> {
        assert_eq!(d.option, ApprovalOption::Decline);
        self.0.lock().declined.push((id.into(), d.message));
        Ok(())
    }
    async fn respond_input(&self, _: UserInputResponse) -> anyhow::Result<()> {
        Ok(())
    }
    async fn set(&self, _: Setting) -> anyhow::Result<()> {
        Ok(())
    }
    async fn stop(&self) -> anyhow::Result<()> {
        Ok(())
    }
}

pub struct Fake(pub Shared, pub ProviderKind);

#[async_trait::async_trait]
impl Provider for Fake {
    fn kind(&self) -> ProviderKind {
        self.1
    }
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            kind: self.1,
            display_name: "Fake Codex".into(),
            available: true,
            version: None,
            binary: None,
            capabilities: CapabilitySet {
                structured: true,
                ..Default::default()
            },
            agents: vec![],
        }
    }
    async fn list_native(&self) -> anyhow::Result<Vec<NativeSession>> {
        Ok(vec![])
    }
    async fn start(
        &self,
        _: &Session,
        _: bool,
        sink: EventSink,
    ) -> anyhow::Result<Box<dyn Driver>> {
        self.0.lock().sink = Some(sink);
        Ok(Box::new(Driver_(self.0.clone())))
    }
    fn terminal_command(&self, _: &Session) -> Vec<String> {
        vec![]
    }
}

pub async fn until<T>(mut f: impl FnMut() -> Option<T>) -> T {
    for _ in 0..200 {
        if let Some(v) = f() {
            return v;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out");
}

/// Pushes to local bare repositories, as the tests use, are allowed.
pub fn local_remotes() {
    use aura_core::airlock::git;
    git::set_tools(git::Tools {
        allow_local_remotes: true,
        ..git::tools()
    });
}

/// Held by tests that swap the trusted gh (process-wide) for a fake.
pub static FAKE_GH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
