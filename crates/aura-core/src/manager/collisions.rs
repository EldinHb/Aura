//! Collision warnings (`collision.*`) between active worktrees of a
//! repository. See [`crate::collisions`].

use super::*;
use crate::collisions::{self as co, Collision, CollisionFile, Side};
use chrono::{DateTime, Utc};
use std::path::{Path, PathBuf};

/// Quiet time after a change before a repository is compared again.
const DEBOUNCE: std::time::Duration = std::time::Duration::from_secs(10);
/// A repository is compared at least this often while it has active worktrees.
const EVERY: chrono::Duration = chrono::Duration::minutes(5);

/// The cache key of a pair: both heads and both uncommitted states.
type PairKey = (String, String, String, String);

/// What the collision check holds in memory.
#[derive(Default)]
pub(super) struct State {
    /// Each repository's current collisions.
    repos: HashMap<String, Vec<Collision>>,
    computed: HashMap<String, DateTime<Utc>>,
    /// Repositories with a comparison waiting for the debounce.
    scheduled: HashSet<String>,
    cache: HashMap<PairKey, Vec<CollisionFile>>,
}

/// An active worktree in a repository.
#[derive(Debug, Clone)]
struct Tree {
    session: SessionId,
    dir: PathBuf,
    last_activity: DateTime<Utc>,
}

impl Manager {
    fn collisions_on(&self) -> bool {
        self.get_setting(co::ENABLED_KEY).ok().flatten().as_deref() != Some("false")
    }

    /// The current collisions, of one repository or involving one session
    /// (`collision.list`).
    pub fn collision_list(
        &self,
        repo_root: Option<&str>,
        session_id: Option<&str>,
    ) -> Result<Vec<Collision>> {
        if !self.collisions_on() {
            return Ok(vec![]);
        }
        let st = self.inner.collisions.lock();
        Ok(st
            .repos
            .iter()
            .filter(|(root, _)| repo_root.is_none_or(|r| canonical_root(r) == **root))
            .flat_map(|(_, c)| c.iter())
            .filter(|c| session_id.is_none_or(|s| c.a == s || c.b == s))
            .cloned()
            .collect())
    }

    /// Recompute a repository's collisions now (`collision.refresh`).
    pub async fn collision_refresh(&self, repo_root: &str) -> Result<Vec<Collision>> {
        if !self.collisions_on() {
            return Ok(vec![]);
        }
        self.collisions_compute(repo_root).await;
        self.collision_list(Some(repo_root), None)
    }

    /// The checkout a folder is in: the nearest folder up from it with a
    /// `.git` (the main checkout, or a linked worktree's).
    fn checkout_of(dir: &Path) -> Option<PathBuf> {
        dir.ancestors()
            .find(|d| d.join(".git").exists())
            .map(Path::to_path_buf)
    }

    /// Something changed in a session's folder (a file change, a turn's
    /// end, a push): compare its repository again after a quiet moment.
    pub(super) fn collisions_touch(&self, session_id: &str) {
        if !self.collisions_on() {
            return;
        }
        let Ok(s) = self.get_session(session_id) else {
            return;
        };
        let me = self.clone();
        tokio::spawn(async move {
            let root = match s.worktree.as_ref().map(|w| w.repo_root.clone()) {
                Some(root) => root,
                None => match me.repo_root_of(&s.cwd).await {
                    Some(root) => root,
                    None => return,
                },
            };
            let root = canonical_root(&root);
            if !me.inner.collisions.lock().scheduled.insert(root.clone()) {
                return;
            }
            tokio::time::sleep(DEBOUNCE).await;
            me.inner.collisions.lock().scheduled.remove(&root);
            me.collisions_compute(&root).await;
        });
    }

    /// The B2 tick: repositories not compared for 5 minutes are.
    pub(super) fn collisions_tick(&self) {
        if !self.collisions_on() {
            return;
        }
        let now = crate::now();
        let roots: HashSet<String> = self
            .list_sessions()
            .into_iter()
            .filter_map(|s| s.worktree.map(|w| canonical_root(&w.repo_root)))
            .collect();
        for root in roots {
            let due = {
                let st = self.inner.collisions.lock();
                !st.scheduled.contains(&root)
                    && st.computed.get(&root).is_none_or(|at| now - *at >= EVERY)
            };
            if due {
                let me = self.clone();
                tokio::spawn(async move { me.collisions_compute(&root).await });
            }
        }
    }

    /// Whether a session in work state `state` takes part in collisions:
    /// not done or idle. A change across this line compares its repository
    /// again (see `work_state.rs`).
    pub(super) fn collides_in(state: WorkState) -> bool {
        !matches!(state, WorkState::Done | WorkState::Idle)
    }

    /// The active worktrees of `root`: sessions not archived, not done or
    /// idle, each in its own checkout; the 20 most recently active.
    fn active_trees(&self, root: &str) -> Vec<Tree> {
        // Paths compared as they are on disk: `/tmp/x` is `/private/tmp/x`.
        let root = PathBuf::from(canonical_root(root));
        let mut trees: Vec<Tree> = vec![];
        for s in self.list_sessions() {
            if s.archived || !Self::collides_in(s.work_state) {
                continue;
            }
            let (repo, dir) = match &s.worktree {
                Some(w) => (Some(w.repo_root.clone()), PathBuf::from(&w.path)),
                // A session in a checkout of its own (the main one, say):
                // only a folder inside the repository can be in it, and
                // its checkout is what counts, not the folder it works in.
                None => {
                    let Ok(cwd) = std::fs::canonicalize(&s.cwd) else {
                        continue;
                    };
                    if !cwd.starts_with(&root) {
                        continue;
                    }
                    let Some(top) = Self::checkout_of(&cwd) else {
                        continue;
                    };
                    (
                        self.inner
                            .worktrees
                            .as_ref()
                            .and_then(|b| b.repo_root(&s.cwd)),
                        top,
                    )
                }
            };
            // The worktree as it is on disk, a folder, not a link elsewhere.
            let Ok(dir) = std::fs::canonicalize(&dir) else {
                continue;
            };
            let same_repo = repo.is_some_and(|r| Path::new(&canonical_root(&r)) == root);
            if !same_repo || !dir.is_dir() || trees.iter().any(|t| t.dir == dir) {
                continue;
            }
            trees.push(Tree {
                session: s.id,
                dir,
                last_activity: s.last_activity,
            });
        }
        trees.sort_by_key(|t| std::cmp::Reverse(t.last_activity));
        trees.truncate(co::MAX_WORKTREES);
        trees
    }

    /// Compare every pair of active worktrees of `root`; announce the set
    /// when it differs.
    async fn collisions_compute(&self, root: &str) {
        // One key per repository, however its root was spelt.
        let root = &canonical_root(root);
        let trees = self.active_trees(root);
        let previous = self
            .inner
            .collisions
            .lock()
            .repos
            .get(root)
            .cloned()
            .unwrap_or_default();
        let now = crate::now();
        let mut sides: Vec<Option<Side>> = vec![];
        let base = match trees.first() {
            Some(t) => co::default_base(&t.dir).await,
            None => None,
        };
        for t in &trees {
            sides.push(match &base {
                Some(base) => match self.dirty_of(&t.dir).await {
                    Some(dirty) => co::side(&t.dir, base, dirty).await.ok(),
                    None => None,
                },
                None => None,
            });
        }
        let mut found: Vec<Collision> = vec![];
        for i in 0..trees.len() {
            for j in i + 1..trees.len() {
                let (Some(a), Some(b)) = (&sides[i], &sides[j]) else {
                    // A side that could not be read keeps what was known.
                    if let Some(old) = previous
                        .iter()
                        .find(|c| pair_of(c, &trees[i].session, &trees[j].session))
                    {
                        found.push(Collision {
                            stale: true,
                            ..old.clone()
                        });
                    }
                    continue;
                };
                if a.changed.is_disjoint(&b.changed) {
                    continue;
                }
                let key = (
                    a.head.clone(),
                    b.head.clone(),
                    a.dirty_hash.clone(),
                    b.dirty_hash.clone(),
                );
                let cached = self.inner.collisions.lock().cache.get(&key).cloned();
                let (files, stale) = match cached {
                    Some(files) => (files, false),
                    None => match co::compare(&trees[i].dir, a, &trees[j].dir, b).await {
                        Ok(files) => {
                            self.inner
                                .collisions
                                .lock()
                                .cache
                                .insert(key, files.clone());
                            (files, false)
                        }
                        Err(_) => match previous
                            .iter()
                            .find(|c| pair_of(c, &trees[i].session, &trees[j].session))
                        {
                            Some(old) => (old.files.clone(), true),
                            None => continue,
                        },
                    },
                };
                let Some(worst) = files.iter().map(|f| f.severity).max() else {
                    continue;
                };
                found.push(Collision {
                    repo_root: root.to_string(),
                    a: trees[i].session.clone(),
                    b: trees[j].session.clone(),
                    files,
                    worst,
                    stale,
                    computed_at: now,
                });
            }
        }
        let changed = {
            let mut st = self.inner.collisions.lock();
            st.computed.insert(root.to_string(), now);
            if st.cache.len() > 500 {
                st.cache.clear();
            }
            let same = same_set(&previous, &found);
            if found.is_empty() {
                st.repos.remove(root);
            } else {
                st.repos.insert(root.to_string(), found.clone());
            }
            !same
        };
        if changed {
            // Every session in a collision before or now: its result's
            // `collision` gap follows.
            let mut touched: Vec<SessionId> = previous
                .iter()
                .chain(&found)
                .flat_map(|c| [c.a.clone(), c.b.clone()])
                .collect();
            touched.sort();
            touched.dedup();
            self.broadcast(Event::CollisionsChanged {
                repo_root: root.to_string(),
                collisions: found,
            });
            for id in touched {
                self.refresh_live_gaps(&id);
            }
        }
    }
}

impl Manager {
    /// A worktree's uncommitted files, from the restricted reader.
    async fn dirty_of(&self, dir: &Path) -> Option<std::collections::BTreeSet<String>> {
        let backend = self.inner.worktrees.clone()?;
        let dir = dir.to_string_lossy().into_owned();
        tokio::task::spawn_blocking(move || backend.dirty_files(&dir))
            .await
            .ok()
            .flatten()
            .map(|v| v.into_iter().collect())
    }
}

fn pair_of(c: &Collision, x: &str, y: &str) -> bool {
    (c.a == x && c.b == y) || (c.a == y && c.b == x)
}

/// The same collisions, whenever they were computed.
fn same_set(a: &[Collision], b: &[Collision]) -> bool {
    let strip = |c: &Collision| Collision {
        computed_at: DateTime::<Utc>::MIN_UTC,
        ..c.clone()
    };
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| strip(x) == strip(y))
}

/// A repository root as it is on disk (symlinks resolved); as given when it
/// cannot be resolved.
fn canonical_root(root: &str) -> String {
    std::fs::canonicalize(root)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| root.to_string())
}
