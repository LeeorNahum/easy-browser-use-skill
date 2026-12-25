//! The words an agent reads: the tool catalog in text/tools.json and the errors and phrases in text/messages.json.
use serde_json::{Map, Value};
use std::sync::LazyLock;

static TOOLS: LazyLock<Value> = LazyLock::new(|| {
    let mut file: Value = serde_json::from_str(include_str!("../text/tools.json")).expect("text/tools.json is valid JSON");
    let shared = file["shared"].take();
    expand(&mut file, &shared);
    file
});
static MESSAGES: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("../text/messages.json")).expect("text/messages.json is valid JSON"));

/// Puts each shared text in place of its {{name}}
fn expand(value: &mut Value, shared: &Value) {
    match value {
        Value::String(text) => {
            while let Some(start) = text.find("{{") {
                let end = start + text[start..].find("}}").expect("{{ without }} in text/tools.json");
                let name = text[start + 2..end].trim().to_string();
                let with = shared[&name].as_str().unwrap_or_else(|| panic!("text/tools.json has no shared text {name}"));
                text.replace_range(start..end + 2, with);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| expand(v, shared)),
        Value::Object(fields) => fields.values_mut().for_each(|v| expand(v, shared)),
        _ => {}
    }
}

pub fn instructions() -> &'static str {
    TOOLS["instructions"].as_str().unwrap_or("")
}

/// The answer to tools/list
pub fn tools() -> &'static [Value] {
    TOOLS["tools"].as_array().map(Vec::as_slice).unwrap_or(&[])
}

pub fn tool(name: &str) -> Option<&'static Value> {
    tools().iter().find(|t| t["name"] == name)
}

/// Whether a call whose answer was lost can be made again without doing anything twice. Not what the catalog's hints say, since
/// scrolling counts as reading there.
pub fn repeats_safely(name: &str) -> bool {
    ["list_tabs", "read_page", "find", "wait_for", "status"].contains(&name)
}

pub fn properties(tool: &Value) -> &Map<String, Value> {
    static EMPTY: LazyLock<Map<String, Value>> = LazyLock::new(Map::new);
    tool["inputSchema"]["properties"].as_object().unwrap_or(&EMPTY)
}

pub fn required(tool: &Value) -> impl Iterator<Item = &str> {
    tool["inputSchema"]["required"].as_array().into_iter().flatten().filter_map(Value::as_str)
}

/// The headline and the next step of an error code
pub fn error(code: &str) -> (&'static str, &'static str) {
    let entry = match &MESSAGES["errors"][code] {
        Value::Null => &MESSAGES["errors"]["INTERNAL"],
        found => found,
    };
    (entry["message"].as_str().unwrap_or(""), entry["hint"].as_str().unwrap_or(""))
}

/// A phrase with its {fields} filled in
pub fn phrase(key: &str, fields: &[(&str, &str)]) -> String {
    let Some(template) = MESSAGES["phrases"][key].as_str() else {
        debug_assert!(false, "text/messages.json has no phrase {key}");
        return key.to_string();
    };
    let mut out = String::new();
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        let Some(length) = rest[open..].find('}') else { break };
        out.push_str(&rest[..open]);
        let name = &rest[open + 1..open + length];
        match fields.iter().find(|(field, _)| *field == name) {
            Some((_, value)) => out.push_str(value),
            None => debug_assert!(false, "{key} names {name}, which it is not given"),
        }
        rest = &rest[open + length + 1..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_and_argument_has_its_words() {
        assert!(!instructions().is_empty());
        for tool in tools() {
            let name = tool["name"].as_str().unwrap();
            assert!(tool["title"].is_string() && tool["description"].is_string() && tool["annotations"].is_object(), "{name}");
            for (arg, schema) in properties(tool) {
                assert!(schema["description"].is_string(), "{name} {arg} has no description");
            }
            for arg in required(tool) {
                assert!(properties(tool).contains_key(arg), "{name} requires {arg}, which it does not declare");
            }
        }
    }

    #[test]
    fn every_phrase_the_code_uses_exists() {
        let source = [include_str!("render.rs"), include_str!("server/tools.rs"), include_str!("install.rs")].concat();
        let used = regex_lite::Regex::new(r#""([a-z]+\.[a-z_]+)""#).unwrap();
        let mut found = 0;
        for key in used.captures_iter(&source).map(|c| c.get(1).unwrap().as_str()).filter(|k| !k.ends_with(".json") && !k.ends_with(".toml") && !k.ends_with(".exe")) {
            let group = key.split('.').next().unwrap();
            // Only names in a group the file has, since other quoted words can hold a dot too
            if MESSAGES["phrases"].as_object().unwrap().keys().any(|k| k.starts_with(&format!("{group}."))) && !crate::server::is_op(key) {
                assert!(MESSAGES["phrases"][key].is_string(), "no phrase {key}");
                found += 1;
            }
        }
        assert!(found > 80, "{found}");
    }

    #[test]
    fn no_em_or_en_dashes() {
        for file in [include_str!("../text/tools.json"), include_str!("../text/messages.json")] {
            assert!(!file.contains('\u{2014}') && !file.contains('\u{2013}'));
        }
    }
}
