//! Remote mods (docs/design/remote-mods.md): what paired computers may use
//! of a mod. A mod is offered only when its manifest has a `remote` section
//! AND the user turned on "Allow paired computers to use this mod" here; what
//! is offered is the manifest's section intersected with what the user saw
//! when allowing it. Everything is decided per call and per notification.

use super::{Inner, ModHost, SavedState, Status};
use crate::manifest::RemoteSpec;
use crate::runtime::{ModError, OpResult};
use anyhow::{Context, Result};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};

/// The paired computer behind a call, directly or through other mods.
/// `device_id` identifies it; `device_name` is its own claim, for people.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteOrigin {
    pub device_id: String,
    pub device_name: String,
}

/// The user's "Allow paired computers to use this mod", as saved: the
/// `remote` section they allowed and the folder they allowed it for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct RemoteGrant {
    pub(crate) spec: RemoteSpec,
    pub(crate) dir: String,
}

/// Why a paired computer may not use something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteRefusal {
    /// Unknown mod, no `remote` section, switched off, or not running. One
    /// answer for all, so a device learns only "not available".
    NotOffered,
    /// The mod is offered, but not this name.
    NotAllowed,
}

impl RemoteRefusal {
    /// The `data.code` paired computers get.
    pub fn code(self) -> &'static str {
        match self {
            RemoteRefusal::NotOffered => "not_offered",
            RemoteRefusal::NotAllowed => "not_allowed",
        }
    }

    pub fn message(self, mod_id: &str, name: &str) -> String {
        match self {
            RemoteRefusal::NotOffered => format!(
                "mod {mod_id} is not available to paired computers (it must offer itself, and be allowed in Settings › Mods on that computer)"
            ),
            RemoteRefusal::NotAllowed => {
                format!("mod.{mod_id}.{name} is not one of the methods mod {mod_id} offers paired computers")
            }
        }
    }

    pub fn error(self, mod_id: &str, name: &str) -> ModError {
        ModError::new(self.code(), self.message(mod_id, name))
    }
}

/// A call running in a mod: its sequence number and the party it acts for.
type RunningCall = (u64, Option<RemoteOrigin>);

/// The host's remote state, in memory.
#[derive(Default)]
pub(crate) struct RemoteState {
    /// The saved grants (`SavedState.remote`), read on every check.
    grants: RwLock<BTreeMap<String, RemoteGrant>>,
    /// Per mod, bumped by every change of its grant: a reply computed under
    /// an older one is not delivered (design §4, late replies).
    generations: Mutex<HashMap<String, u64>>,
    next_generation: AtomicU64,
    /// Per mod, the calls running in it now: a paired computer's (Some) or
    /// this computer's (None: the user, a session's tool).
    origins: Mutex<HashMap<String, Vec<RunningCall>>>,
    next_origin: AtomicU64,
    /// `uiSha256` per mod, with the UI stamp it was computed for.
    ui_shas: Mutex<HashMap<String, (u64, Option<String>)>>,
}

/// Who the calls running in a mod act for, as far as the host can tell. A
/// mod's `aura.mods.call` cannot be tied to the call it was made for (QuickJS
/// has no async context), so a delegated call is attributed only when every
/// call running in the mod acts for the same party.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RunningOrigin {
    /// Nothing from a paired computer runs in it: the call is this computer's.
    Local,
    /// Only calls of this paired computer run in it.
    Remote(RemoteOrigin),
    /// Calls of several paired computers, or of one and this computer: a
    /// delegated call cannot be attributed, and is refused.
    Mixed,
}

/// While alive, a call runs in a mod (see [`RunningOrigin`]).
pub(crate) struct OriginGuard<'a> {
    state: &'a RemoteState,
    mod_id: String,
    seq: u64,
}

impl Drop for OriginGuard<'_> {
    fn drop(&mut self) {
        let mut origins = self.state.origins.lock();
        if let Some(list) = origins.get_mut(&self.mod_id) {
            list.retain(|(s, _)| *s != self.seq);
            if list.is_empty() {
                origins.remove(&self.mod_id);
            }
        }
    }
}

/// SHA-256 of a UI half as paired computers compare it: `ui.js`, a 0 byte,
/// then `ui.css` (nothing when there is none). Lowercase hex.
pub fn ui_sha256(js: &str, css: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(js.as_bytes());
    h.update([0u8]);
    if let Some(css) = css {
        h.update(css.as_bytes());
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

impl Inner {
    pub(super) fn load_remote_grants(&self, saved: &SavedState) {
        *self.remote.grants.write() = saved.remote.clone();
    }

    /// What paired computers may use of `id` now, or None when it is not offered.
    pub(crate) fn remote_effective(&self, id: &str) -> Option<RemoteSpec> {
        let mods = self.mods.read();
        let e = mods.get(id)?;
        if e.status != Status::Running {
            return None;
        }
        let spec = e.manifest.remote.as_ref()?;
        let grants = self.remote.grants.read();
        let grant = grants.get(id).filter(|g| g.dir == e.identity)?;
        Some(spec.intersect(&grant.spec))
    }

    pub(crate) fn remote_generation(&self, id: &str) -> u64 {
        self.remote.generations.lock().get(id).copied().unwrap_or(0)
    }

    fn bump_remote_generation(&self, id: &str) {
        let g = self.remote.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.remote.generations.lock().insert(id.to_string(), g);
    }

    /// Whether a paired computer may call `mod.<id>.<name>` now; Ok holds the
    /// grant generation to check the reply against.
    pub(crate) fn remote_admit(&self, id: &str, name: &str) -> Result<u64, RemoteRefusal> {
        let spec = self.remote_effective(id).ok_or(RemoteRefusal::NotOffered)?;
        if !spec.rpc.iter().any(|n| n == name) {
            return Err(RemoteRefusal::NotAllowed);
        }
        Ok(self.remote_generation(id))
    }

    /// Who the calls running in `id` now act for.
    pub(crate) fn running_origin(&self, id: &str) -> RunningOrigin {
        let origins = self.remote.origins.lock();
        let Some(list) = origins.get(id) else {
            return RunningOrigin::Local;
        };
        let remote: Vec<&RemoteOrigin> = list.iter().filter_map(|(_, o)| o.as_ref()).collect();
        let Some(first) = remote.first() else {
            return RunningOrigin::Local;
        };
        let one_device = remote.iter().all(|o| o.device_id == first.device_id);
        if one_device && remote.len() == list.len() {
            RunningOrigin::Remote((*first).clone())
        } else {
            RunningOrigin::Mixed
        }
    }

    /// How many calls run in `id` now.
    #[cfg(test)]
    pub(crate) fn running_calls(&self, id: &str) -> usize {
        self.remote.origins.lock().get(id).map_or(0, Vec::len)
    }

    pub(super) fn track_origin(&self, id: &str, origin: Option<RemoteOrigin>) -> OriginGuard<'_> {
        let seq = self.remote.next_origin.fetch_add(1, Ordering::SeqCst);
        self.remote
            .origins
            .lock()
            .entry(id.to_string())
            .or_default()
            .push((seq, origin));
        OriginGuard {
            state: &self.remote,
            mod_id: id.to_string(),
            seq,
        }
    }

    /// Call `mod.<id>.<name>`, counted as running in `id` for `origin` (a
    /// paired computer's, or None: this computer's) while it runs.
    pub(crate) async fn call_mod_from(
        &self,
        id: &str,
        name: &str,
        params: Value,
        caller: Value,
        origin: Option<RemoteOrigin>,
    ) -> OpResult {
        let _guard = self.track_origin(id, origin);
        self.call_mod(id, name, params, caller).await
    }

    /// `aura.mods.call` from mod `from`: as `from`'s own call when nothing of
    /// a paired computer runs in it; as that computer's (`via`) when only its
    /// calls do, through `target`'s own remote gate, with the answer (result
    /// or error) held back if that gate changed meanwhile; refused when calls
    /// of several parties run in `from`, as it cannot be told whose it is.
    pub(crate) async fn delegate(
        &self,
        from: &str,
        target: &str,
        name: &str,
        params: Value,
    ) -> OpResult {
        match self.running_origin(from) {
            RunningOrigin::Local => {
                self.call_mod_from(target, name, params, json!({"kind": "mod", "id": from}), None)
                    .await
            }
            RunningOrigin::Mixed => Err(ModError::new(
                "ambiguous_origin",
                format!(
                    "mod {from} is handling calls from more than one computer (a paired one among them), so Aura cannot tell for whom it calls mod.{target}.{name}; try again when they have finished"
                ),
            )),
            RunningOrigin::Remote(origin) => {
                let generation = self
                    .remote_admit(target, name)
                    .map_err(|r| r.error(target, name))?;
                let caller = json!({"kind": "mod", "id": from, "via": origin});
                let answer = self
                    .call_mod_from(target, name, params, caller, Some(origin))
                    .await;
                if self.remote_admit(target, name) != Ok(generation) {
                    return Err(ModError::new(
                        "revoked",
                        format!("mod {target} stopped offering {name} to paired computers while it ran; the answer was dropped"),
                    ));
                }
                answer
            }
        }
    }

    /// `uiSha256` of `id`'s UI half as on disk, cached per UI stamp.
    pub(crate) fn ui_sha256_of(&self, id: &str) -> Option<String> {
        let (dir, ui, styles, stamp) = {
            let mods = self.mods.read();
            let e = mods.get(id)?;
            (
                e.dir.clone(),
                e.manifest.ui.clone(),
                e.manifest.styles.clone(),
                e.stamp.ui,
            )
        };
        if let Some((s, sha)) = self.remote.ui_shas.lock().get(id) {
            if *s == stamp {
                return sha.clone();
            }
        }
        let read = |rel: &Option<String>, cap: usize| -> Option<Option<String>> {
            match rel {
                None => Some(None),
                Some(r) => crate::manifest::entry_path(&dir, r)
                    .and_then(|p| crate::manifest::read_mod_file(&p, cap))
                    .ok()
                    .map(Some),
            }
        };
        let sha = match (
            read(&ui, crate::manifest::MAX_SCRIPT_BYTES),
            read(&styles, crate::manifest::MAX_STYLES_BYTES),
        ) {
            (Some(Some(js)), Some(css)) => Some(ui_sha256(&js, css.as_deref())),
            _ => None,
        };
        self.remote
            .ui_shas
            .lock()
            .insert(id.to_string(), (stamp, sha.clone()));
        sha
    }

    /// Whether a notification of the host's bus may go to paired computers.
    pub(crate) fn remote_forwards(&self, note: &Value) -> bool {
        let method = note["method"].as_str().unwrap_or("");
        let params = &note["params"];
        let of_mod = || {
            params["modId"]
                .as_str()
                .and_then(|m| self.remote_effective(m))
        };
        match method {
            "mods.remote_changed" | "notifications.lagged" => true,
            "mods.notify" => of_mod().is_some_and(|s| s.notify),
            "mods.inbox.changed" => of_mod().is_some_and(|s| s.inbox),
            "mods.settings.changed" => {
                let key = params["key"].as_str().unwrap_or("");
                of_mod().is_some_and(|s| s.settings.iter().any(|k| k == key))
            }
            m => match m.strip_prefix("mod.").and_then(|r| r.split_once('.')) {
                Some((id, event)) => self
                    .remote_effective(id)
                    .is_some_and(|s| s.events.iter().any(|n| n == event)),
                None => false,
            },
        }
    }
}

impl ModHost {
    /// See [`Inner::remote_admit`].
    pub fn remote_admit(&self, id: &str, name: &str) -> Result<u64, RemoteRefusal> {
        self.0.remote_admit(id, name)
    }

    /// Whether a reply to a call admitted under `generation` may still be
    /// delivered: the call is still allowed and the grant did not change
    /// meanwhile (not even off and on again).
    pub fn remote_still_admits(&self, id: &str, name: &str, generation: u64) -> bool {
        self.0.remote_admit(id, name) == Ok(generation)
    }

    /// Whether `note` (`{method, params}` from the notification bus) may go
    /// to a paired computer. Only the offered mods' allowed events, their
    /// notifications, inbox and allowed setting changes, `mods.remote_changed`
    /// and `notifications.lagged` pass.
    pub fn remote_forwards(&self, note: &Value) -> bool {
        self.0.remote_forwards(note)
    }

    /// The methods a paired computer reaches: `mods.remote_list`,
    /// `mods.remote_ui`, `mods.remote_inbox` and the offered names of
    /// `mod.<id>.<name>`. Anything else is refused.
    pub async fn handle_remote(
        &self,
        method: &str,
        params: &Value,
        origin: RemoteOrigin,
    ) -> Result<Option<Value>> {
        let refused =
            |r: RemoteRefusal, id: &str, name: &str| -> anyhow::Error { r.error(id, name).into() };
        if let Some(rest) = method.strip_prefix("mod.") {
            let Some((id, name)) = rest.split_once('.') else {
                anyhow::bail!("mod methods are mod.<id>.<name>");
            };
            self.0
                .remote_admit(id, name)
                .map_err(|r| refused(r, id, name))?;
            let caller = json!({"kind": "remote", "deviceId": origin.device_id, "deviceName": origin.device_name});
            return Ok(Some(
                self.0
                    .call_mod_from(id, name, params.clone(), caller, Some(origin))
                    .await?,
            ));
        }
        Ok(Some(match method {
            "mods.remote_list" => self.remote_list(),
            "mods.remote_ui" => {
                let id = params
                    .get("id")
                    .and_then(Value::as_str)
                    .context("id is required")?;
                if self.0.remote_effective(id).is_none() {
                    return Err(refused(RemoteRefusal::NotOffered, id, ""));
                }
                let mut src = self.ui_source(id)?;
                let sha = src["js"]
                    .as_str()
                    .map(|js| ui_sha256(js, src["css"].as_str()));
                src["uiSha256"] = json!(sha);
                src
            }
            "mods.remote_inbox" => {
                let ids: Vec<String> = self.0.inbox.lock().keys().cloned().collect();
                let offered: Vec<String> = ids
                    .into_iter()
                    .filter(|id| self.0.remote_effective(id).is_some_and(|s| s.inbox))
                    .collect();
                let inbox = self.0.inbox.lock();
                json!(offered
                    .iter()
                    .filter_map(|id| inbox
                        .get(id)
                        .map(|items| json!({"modId": id, "items": items})))
                    .collect::<Vec<_>>())
            }
            other => {
                return Err(ModError::new(
                    "forbidden",
                    format!("{other} is not available to paired computers"),
                )
                .into())
            }
        }))
    }

    /// `mods.remote_list`: the mods offered to paired computers, with what
    /// each offers and only its offered settings.
    fn remote_list(&self) -> Value {
        let ids: Vec<String> = self.0.mods.read().keys().cloned().collect();
        let mut out = vec![];
        for id in ids {
            let Some(spec) = self.0.remote_effective(&id) else {
                continue;
            };
            let info = {
                let mods = self.0.mods.read();
                let Some(e) = mods.get(&id) else { continue };
                let m = &e.manifest;
                let settings: Vec<_> = m
                    .settings
                    .iter()
                    .filter(|s| spec.settings.contains(&s.key))
                    .cloned()
                    .collect();
                json!({
                    "id": m.id,
                    "name": m.name,
                    "version": m.version,
                    "description": m.description,
                    "source": e.source,
                    "hasUi": m.ui.is_some(),
                    "remote": spec,
                    "settings": settings,
                })
            };
            let all = self.0.settings_of(&id);
            let values: serde_json::Map<String, Value> = spec
                .settings
                .iter()
                .map(|k| (k.clone(), all.get(k).cloned().unwrap_or(Value::Null)))
                .collect();
            let mut info = info;
            info["settingValues"] = Value::Object(values);
            info["uiSha256"] = json!(self.0.ui_sha256_of(&id));
            out.push(info);
        }
        json!(out)
    }

    /// `mods.remote_set {id, enabled, spec?, revision?}`: the user's switch.
    /// Turning it on needs the window (`window`), the `spec` the user was
    /// shown (within the manifest's section) and the `remoteRevision` it was
    /// shown for; a changed mod is refused as `stale`. Turning it off works
    /// for the user's CLI too. Session tokens may do neither.
    pub(crate) fn remote_set(
        &self,
        params: &Value,
        session: Option<&str>,
        window: bool,
    ) -> Result<Value> {
        if session.is_some() {
            return Err(ModError::denied(
                "an agent's session cannot change which mods paired computers may use",
            )
            .into());
        }
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .context("id is required")?
            .to_string();
        let enabled = params
            .get("enabled")
            .and_then(Value::as_bool)
            .context("enabled (true or false) is required")?;
        let (offered, dir) = self
            .0
            .mods
            .read()
            .get(&id)
            .map(|e| (e.manifest.remote.clone(), e.identity.clone()))
            .context("no such mod")?;
        let mut saved = self.saved();
        if enabled {
            if !window {
                return Err(ModError::new(
                    "needs_window",
                    "Letting paired computers use a mod is granted only by a click in the Aura app on this computer (Settings › Mods).",
                )
                .into());
            }
            let offered = offered.with_context(|| {
                format!("mod {id} does not offer itself to paired computers (its mod.json has no remote section)")
            })?;
            // Consent is for what the user was shown: that spec, of that
            // revision of the mod (folder, version, remote section).
            let spec: RemoteSpec = serde_json::from_value(
                params
                    .get("spec")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .context("spec (the remote section the user was shown) is required")?,
            )
            .context("spec is not a remote section")?;
            let revision = params
                .get("revision")
                .and_then(Value::as_str)
                .context("revision (the mod's remoteRevision the user was shown) is required")?;
            let current = self.remote_revision(&id);
            if current.as_deref() != Some(revision) || !spec.within(&offered) {
                return Err(ModError::new(
                    "stale",
                    format!("mod {id} changed since this was shown (its mod.json or folder); review what it offers again"),
                )
                .into());
            }
            saved.remote.insert(id.clone(), RemoteGrant { spec, dir });
        } else {
            saved.remote.remove(&id);
        }
        self.save(&saved)?;
        self.0.load_remote_grants(&saved);
        self.0.bump_remote_generation(&id);
        self.0.log(
            &id,
            "info",
            if enabled {
                "paired computers may use this mod (Settings › Mods)"
            } else {
                "paired computers may no longer use this mod"
            },
        );
        self.changed();
        let list = self.list();
        Ok(list
            .as_array()
            .and_then(|l| {
                l.iter()
                    .find(|m| m["id"] == id.as_str() && m["broken"].is_null())
            })
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// What the user consents to when allowing remote use: a hash of the mod's
    /// folder, version and `remote` section (`remoteRevision` in `mods.list`).
    pub(crate) fn remote_revision(&self, id: &str) -> Option<String> {
        let mods = self.0.mods.read();
        let e = mods.get(id)?;
        let remote = e.manifest.remote.as_ref()?;
        let text =
            json!({"dir": e.identity, "version": e.manifest.version, "remote": remote}).to_string();
        use sha2::{Digest, Sha256};
        Some(
            Sha256::digest(text.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
        )
    }

    /// The `remote*` fields of a mod in `mods.list`.
    pub(super) fn remote_fields(&self, saved: &SavedState, id: &str) -> Value {
        let (offered, dir) = match self.0.mods.read().get(id) {
            Some(e) => (e.manifest.remote.clone(), e.identity.clone()),
            None => return json!({}),
        };
        let grant = saved.remote.get(id).filter(|g| g.dir == dir);
        let granted = match (&offered, grant) {
            (Some(o), Some(g)) => Some(o.intersect(&g.spec)),
            _ => None,
        };
        json!({
            "remote": offered,
            "remoteEnabled": grant.is_some(),
            "remoteGranted": granted,
            "remoteNeedsReview": matches!((&offered, grant), (Some(o), Some(g)) if !o.within(&g.spec)),
            "remoteRevision": self.remote_revision(id),
            "uiSha256": self.0.ui_sha256_of(id),
        })
    }
}
