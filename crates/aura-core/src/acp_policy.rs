//! An ACP agent's defaults for permission requests. Missing or unreadable
//! settings always leave the decision to the user.
use crate::Store;
use serde::Deserialize;

pub const PREFIX: &str = "acp.approvals.";

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Decision {
    #[default]
    Ask,
    Allow,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ApprovalPolicy {
    read: Decision,
    edit: Decision,
    execute: Decision,
    fetch: Decision,
    other: Decision,
}

pub fn category(kind: &str) -> &'static str {
    match kind {
        "read" => "read",
        "edit" => "edit",
        "execute" | "shell" => "execute",
        "fetch" | "network" => "fetch",
        _ => "other",
    }
}

impl ApprovalPolicy {
    pub fn load(store: &dyn Store, agent: &str) -> Self {
        store
            .get_setting(&format!("{PREFIX}{agent}"))
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_default()
    }

    pub fn allows(&self, kind: &str) -> bool {
        let decision = match category(kind) {
            "read" => &self.read,
            "edit" => &self.edit,
            "execute" => &self.execute,
            "fetch" => &self.fetch,
            _ => &self.other,
        };
        *decision == Decision::Allow
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemoryStore;

    #[test]
    fn policies_are_isolated_and_invalid_data_asks() {
        let store = MemoryStore::default();
        for (category, kinds) in [
            ("read", &["read"][..]),
            ("edit", &["edit"][..]),
            ("execute", &["execute", "shell"][..]),
            ("fetch", &["fetch", "network"][..]),
            ("other", &["", "delete", "unrecognized"][..]),
        ] {
            store
                .set_setting("acp.approvals.agy", &format!(r#"{{"{category}":"allow"}}"#))
                .unwrap();
            let policy = ApprovalPolicy::load(&store, "agy");
            for kind in [
                "read",
                "edit",
                "execute",
                "shell",
                "fetch",
                "network",
                "",
                "delete",
                "unrecognized",
            ] {
                assert_eq!(
                    policy.allows(kind),
                    kinds.contains(&kind),
                    "{category} {kind}"
                );
                assert!(!ApprovalPolicy::load(&store, "other").allows(kind));
            }
        }
        store
            .set_setting("acp.approvals.agy", r#"{"read":"allow","edit":"typo"}"#)
            .unwrap();
        assert!(!ApprovalPolicy::load(&store, "agy").allows("read"));
    }
}
