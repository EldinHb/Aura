//! A JSON Schema check for `aura.agents.runOnce` answers from agents that
//! have no schema option of their own (OpenCode): the schema goes into the
//! prompt, and the reply is parsed and checked here.
//!
//! Covers what mods' schemas use: `type` (one or a list; `integer` too),
//! `properties`, `required`, `additionalProperties` (false or a schema),
//! `items`, `enum`, `const`, `minLength`/`maxLength`, `minimum`/`maximum`,
//! `minItems`/`maxItems`, `anyOf`/`oneOf`/`allOf`. Other keywords
//! (`description`, `format`, `$ref`, …) are not checked.

use serde_json::Value;

/// Check `value` against `schema`. Err says where and what, e.g.
/// "`$.notes`: expected string or null, got number".
pub fn validate(schema: &Value, value: &Value) -> Result<(), String> {
    check(schema, value, "$")
}

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn is_type(v: &Value, t: &str) -> bool {
    match t {
        "number" => v.is_number(),
        "integer" => match v {
            Value::Number(n) => {
                n.is_i64() || n.is_u64() || n.as_f64().is_some_and(|f| f.fract() == 0.0)
            }
            _ => false,
        },
        other => type_name(v) == other,
    }
}

fn check(schema: &Value, v: &Value, at: &str) -> Result<(), String> {
    let Some(s) = schema.as_object() else {
        // `true` or `{}`: anything; `false`: nothing.
        return if schema == &Value::Bool(false) {
            Err(format!("`{at}`: not allowed"))
        } else {
            Ok(())
        };
    };
    if let Some(t) = s.get("type") {
        let types: Vec<&str> = match t {
            Value::String(one) => vec![one.as_str()],
            Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
            _ => vec![],
        };
        if !types.is_empty() && !types.iter().any(|t| is_type(v, t)) {
            return Err(format!(
                "`{at}`: expected {}, got {}",
                types.join(" or "),
                type_name(v)
            ));
        }
    }
    if let Some(Value::Array(options)) = s.get("enum") {
        if !options.contains(v) {
            return Err(format!(
                "`{at}`: {v} is not one of {}",
                Value::Array(options.clone())
            ));
        }
    }
    if let Some(c) = s.get("const") {
        if c != v {
            return Err(format!("`{at}`: must be {c}"));
        }
    }
    match v {
        Value::String(text) => {
            let n = text.chars().count() as u64;
            if let Some(min) = s.get("minLength").and_then(Value::as_u64) {
                if n < min {
                    return Err(format!("`{at}`: shorter than {min} characters"));
                }
            }
            if let Some(max) = s.get("maxLength").and_then(Value::as_u64) {
                if n > max {
                    return Err(format!("`{at}`: longer than {max} characters"));
                }
            }
        }
        Value::Number(n) => {
            let x = n.as_f64().unwrap_or(0.0);
            if let Some(min) = s.get("minimum").and_then(Value::as_f64) {
                if x < min {
                    return Err(format!("`{at}`: less than {min}"));
                }
            }
            if let Some(max) = s.get("maximum").and_then(Value::as_f64) {
                if x > max {
                    return Err(format!("`{at}`: more than {max}"));
                }
            }
        }
        Value::Array(items) => {
            if let Some(min) = s.get("minItems").and_then(Value::as_u64) {
                if (items.len() as u64) < min {
                    return Err(format!("`{at}`: fewer than {min} items"));
                }
            }
            if let Some(max) = s.get("maxItems").and_then(Value::as_u64) {
                if (items.len() as u64) > max {
                    return Err(format!("`{at}`: more than {max} items"));
                }
            }
            if let Some(item) = s.get("items") {
                for (i, x) in items.iter().enumerate() {
                    check(item, x, &format!("{at}[{i}]"))?;
                }
            }
        }
        Value::Object(fields) => {
            if let Some(Value::Array(required)) = s.get("required") {
                for name in required.iter().filter_map(Value::as_str) {
                    if !fields.contains_key(name) {
                        return Err(format!("`{at}`: `{name}` is missing"));
                    }
                }
            }
            let props = s.get("properties").and_then(Value::as_object);
            for (name, x) in fields {
                let path = format!("{at}.{name}");
                match props.and_then(|p| p.get(name)) {
                    Some(sub) => check(sub, x, &path)?,
                    None => match s.get("additionalProperties") {
                        Some(Value::Bool(false)) => {
                            return Err(format!("`{at}`: `{name}` is not allowed"))
                        }
                        Some(extra @ Value::Object(_)) => check(extra, x, &path)?,
                        _ => {}
                    },
                }
            }
        }
        _ => {}
    }
    if let Some(Value::Array(all)) = s.get("allOf") {
        for sub in all {
            check(sub, v, at)?;
        }
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(Value::Array(subs)) = s.get(key) {
            let matches = subs.iter().filter(|sub| check(sub, v, at).is_ok()).count();
            let ok = if key == "anyOf" {
                matches >= 1
            } else {
                matches == 1
            };
            if !ok {
                return Err(format!("`{at}`: does not match {key}"));
            }
        }
    }
    Ok(())
}

/// The JSON value in an agent's reply: the whole reply, else the inside of a
/// ```json fence, else the outermost `{…}` or `[…]`.
pub fn extract_json(reply: &str) -> Option<Value> {
    let t = reply.trim();
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        return Some(v);
    }
    if let Some(start) = t.find("```") {
        let rest = &t[start + 3..];
        let rest = rest.strip_prefix("json").unwrap_or(rest);
        if let Some(end) = rest.find("```") {
            if let Ok(v) = serde_json::from_str::<Value>(rest[..end].trim()) {
                return Some(v);
            }
        }
    }
    for (open, close) in [('{', '}'), ('[', ']')] {
        if let (Some(a), Some(b)) = (t.find(open), t.rfind(close)) {
            if a < b {
                if let Ok(v) = serde_json::from_str::<Value>(&t[a..=b]) {
                    return Some(v);
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn assist() -> Value {
        json!({
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "notes": {"type": ["string", "null"]}
            },
            "required": ["text", "notes"],
            "additionalProperties": false
        })
    }

    #[test]
    fn answers_are_checked_against_the_schema() {
        let s = assist();
        assert_eq!(validate(&s, &json!({"text": "Hi", "notes": null})), Ok(()));
        assert_eq!(
            validate(&s, &json!({"text": "Hi"})),
            Err("`$`: `notes` is missing".into())
        );
        assert_eq!(
            validate(&s, &json!({"text": "Hi", "notes": 3})),
            Err("`$.notes`: expected string or null, got integer".into())
        );
        assert_eq!(
            validate(&s, &json!({"text": "Hi", "notes": null, "x": 1})),
            Err("`$`: `x` is not allowed".into())
        );
        assert!(validate(&s, &json!("Hi")).is_err());
    }

    #[test]
    fn nested_items_enums_and_integers() {
        let s = json!({
            "type": "object",
            "required": ["comments"],
            "properties": {
                "confidence": {"type": ["number", "null"], "minimum": 0, "maximum": 1},
                "comments": {"type": "array", "items": {
                    "type": "object",
                    "required": ["line", "side"],
                    "properties": {"line": {"type": "integer"}, "side": {"type": "string", "enum": ["LEFT", "RIGHT"]}}
                }}
            }
        });
        assert_eq!(
            validate(
                &s,
                &json!({"comments": [{"line": 3, "side": "LEFT"}], "confidence": 0.5})
            ),
            Ok(())
        );
        assert_eq!(
            validate(&s, &json!({"comments": [{"line": 3.5, "side": "LEFT"}]})),
            Err("`$.comments[0].line`: expected integer, got number".into())
        );
        assert!(
            validate(&s, &json!({"comments": [{"line": 3, "side": "UP"}]}))
                .unwrap_err()
                .starts_with("`$.comments[0].side`: \"UP\" is not one of")
        );
        assert_eq!(
            validate(&s, &json!({"comments": [], "confidence": 2})),
            Err("`$.confidence`: more than 1".into())
        );
    }

    #[test]
    fn json_is_found_in_a_reply() {
        assert_eq!(extract_json(" {\"a\":1} "), Some(json!({"a": 1})));
        assert_eq!(
            extract_json("Here you go:\n```json\n{\"a\": 2}\n```\nDone."),
            Some(json!({"a": 2}))
        );
        assert_eq!(
            extract_json("Sure! {\"a\": 3} hope that helps"),
            Some(json!({"a": 3}))
        );
        assert_eq!(extract_json("no json here"), None);
    }
}
