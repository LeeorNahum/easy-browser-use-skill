//! One tool call from the command line, for an agent whose session cannot load the tools, such as a session that began
//! before the install. It prints what an agent would read.
use crate::{adapter::Adapter, common::*, text};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// The session of an agent its harness names. Its adapter and the commands it runs in a shell come to the same one, so they are one
/// agent and work in the same tabs.
pub fn session_of(id: &str) -> String {
    let hash = Sha256::digest(id.as_bytes());
    format!("c-{}", hash[..6].iter().map(|b| format!("{b:02x}")).collect::<String>())
}
/// The name a harness gives the agent in the variables of its shell. Without one, each run is a session of its own. With both names one
/// harness was started from the other, and which of them this belongs to cannot be told, so it is an agent of its own.
fn session() -> Option<String> {
    let set: Vec<String> = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].iter().filter_map(|name| std::env::var(name).ok().filter(|v| !v.is_empty())).collect();
    (!set.is_empty()).then(|| session_of(&set.join(" ")))
}
/// The process of the Claude Code this command runs in. It holds one agent, and starts that agent's adapter too. A Codex process can
/// hold several.
fn claude() -> Option<u32> {
    if std::env::var("CODEX_THREAD_ID").is_ok_and(|v| !v.is_empty()) { None } else { std::env::var("CLAUDE_PID").ok()?.parse().ok() }
}

/// Makes the call and gives whether it succeeded, and its text
pub async fn call(tool: &str, args: &Value) -> (bool, String) {
    if !INSTALLED.exists() {
        return (false, format!("{NAME} is not installed in {}. Run the install first.", APP.display()));
    }
    let result = Adapter::new(json!({ "harness": "command line", "claude": claude() }), INSTALLED.clone(), session()).call(tool, args).await;
    let said: Vec<&str> = result["content"].as_array().into_iter().flatten().filter_map(|c| c["text"].as_str()).collect();
    let mut said = said.join("\n");
    if said.starts_with("TAB_NOT_OWNED") {
        said.push_str(&format!(" {}", text::phrase("error.not_owned_from_shell", &[])));
    }
    (result["isError"] != true, said)
}

/// What a shell-only agent needs in place of a tool list: each tool's name, what it does, and its arguments
pub fn catalog() -> String {
    let tools = text::tools().iter().map(|tool| {
        let required: Vec<&str> = text::required(tool).collect();
        let mut lines = vec![format!("{}: {}", tool["name"].as_str().unwrap_or(""), tool["description"].as_str().unwrap_or(""))];
        for (name, schema) in text::properties(tool) {
            let about = schema["description"].as_str().map(|d| format!(". {d}")).unwrap_or_default();
            lines.push(format!("    {name}{}: {}{about}", if required.contains(&name.as_str()) { "" } else { " (optional)" }, type_label(schema)));
        }
        lines.join("\n")
    });
    tools.collect::<Vec<_>>().join("\n\n")
}

fn type_label(schema: &Value) -> String {
    if let Some(choices) = schema["enum"].as_array() {
        return format!("one of {}", choices.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "));
    }
    match schema["type"].as_str() {
        Some("array") if schema["items"]["type"] != "object" => "a list, by repeating the name",
        Some("array" | "object") => "only through a JSON file, --json path",
        Some("integer") => "a whole number",
        Some("number") => "a number",
        Some("boolean") => "true or false",
        _ => "text",
    }
    .into()
}

/// The problem with a value for an argument, if there is one
fn misfit(name: &str, value: &Value, schema: &Value) -> Option<String> {
    let problem = |takes: &str| Some(format!("{name} takes {takes}."));
    match schema["type"].as_str() {
        Some("boolean") => return if value.is_boolean() { None } else { problem("true or false") },
        Some("integer") => return if value.is_i64() || value.is_u64() { None } else { problem("a whole number") },
        Some("number") => return if value.is_number() { None } else { problem("a number") },
        Some("array") => {}
        _ => {
            let Some(text) = value.as_str() else { return problem("text") };
            let choices = schema["enum"].as_array()?;
            return if choices.iter().any(|c| c == text) { None } else { problem(&format!("one of {}", choices.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))) };
        }
    }
    let Some(items) = value.as_array().filter(|items| !items.is_empty()) else { return problem("a list") };
    let item = &schema["items"];
    match item["type"].as_str() {
        Some("string") => return if items.iter().all(Value::is_string) { None } else { problem("a list of text") },
        Some("integer") if schema["minItems"] == 2 && schema["maxItems"] == 2 => return if items.len() == 2 && items.iter().all(|n| n.is_i64()) { None } else { problem("a list of two whole numbers") },
        Some("integer") => return if items.iter().all(|n| n.is_i64()) { None } else { problem("a list of whole numbers") },
        Some("number") => return if items.iter().all(Value::is_number) { None } else { problem("a list of numbers") },
        _ => {}
    }
    // A list of objects is checked against the item's own fields, every required one present and nothing else
    for entry in items {
        let Some(entry) = entry.as_object() else { return problem("a list of objects") };
        for key in item["required"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if !entry.contains_key(key) {
                return Some(format!("Each item of {name} needs {key}."));
            }
        }
        for (key, value) in entry {
            let Some(field) = item["properties"].get(key) else { return Some(format!("An item of {name} has {key}, which it does not take.")) };
            let types: Vec<&str> = match &field["type"] {
                Value::Array(types) => types.iter().filter_map(Value::as_str).collect(),
                one => vec![one.as_str().unwrap_or("string")],
            };
            let fits = types.iter().any(|t| match *t {
                "string" => value.is_string(),
                "boolean" => value.is_boolean(),
                "integer" => value.is_i64() || value.is_u64(),
                "number" => value.is_number(),
                _ => false,
            });
            if !fits {
                return Some(format!("{key} in {name} takes {}.", types.join(" or ")));
            }
        }
    }
    None
}

/// A JSON file as Windows tools write it: UTF-8 with or without a byte order mark, or UTF-16 with one, which Windows
/// PowerShell 5.1 writes by default
fn read_json_file(path: &str) -> Result<Value, String> {
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    let wide = |of: fn([u8; 2]) -> u16| String::from_utf16_lossy(&bytes[2..].chunks_exact(2).map(|b| of([b[0], b[1]])).collect::<Vec<_>>());
    let text = match &bytes[..] {
        [0xff, 0xfe, ..] => wide(u16::from_le_bytes),
        [0xfe, 0xff, ..] => wide(u16::from_be_bytes),
        [0xef, 0xbb, 0xbf, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        all => String::from_utf8_lossy(all).into_owned(),
    };
    serde_json::from_str(&text).map_err(|error| error.to_string())
}

/// The arguments of a call. name=value pairs, each read as the type the tool declares: text stays text, true or false for a
/// switch, a number where one is asked for, and a list by repeating its name (name=a name=b). Arguments that need more,
/// such as fill's fields, come from a JSON file given as --json path. Either way every argument must be one the tool
/// has and fit its type.
pub fn arguments(tool: &str, pairs: &[String]) -> Result<Value, String> {
    let spec = text::tool(tool).ok_or_else(|| format!("There is no tool named {tool}. Run call with no tool for the list."))?;
    let known = text::properties(spec);
    let mut args = Map::new();
    if pairs.first().is_some_and(|p| p == "--json") {
        let [_, path] = pairs else { return Err("--json takes one file path and nothing else.".into()) };
        let read = read_json_file(path).map_err(|error| format!("Could not read the arguments from {path}: {error}"))?;
        let Value::Object(fields) = read else { return Err(format!("{path} must hold one JSON object of arguments.")) };
        args = fields;
    } else {
        for pair in pairs {
            let Some((name, raw)) = pair.split_once('=').filter(|(name, _)| !name.is_empty()) else { return Err(format!("{pair} is not name=value.")) };
            let schema = known.get(name).ok_or_else(|| unknown(tool, name))?;
            if schema["type"] == "array" {
                let of = schema["items"]["type"].as_str().unwrap_or("");
                let item = match of {
                    "string" => json!(raw),
                    "integer" => raw.parse::<i64>().map(|n| json!(n)).unwrap_or(json!(raw)),
                    "number" => raw.parse::<f64>().map(|n| json!(n)).unwrap_or(json!(raw)),
                    _ => return Err(format!("{name} needs a JSON file: put all the arguments in one JSON object in a file and pass --json and its path.")),
                };
                args.entry(name).or_insert_with(|| json!([])).as_array_mut().unwrap().push(item);
                continue;
            }
            if args.contains_key(name) {
                return Err(format!("{name} is given twice."));
            }
            let value = match schema["type"].as_str() {
                Some("boolean") => raw.to_lowercase().parse::<bool>().map(Value::from).ok(),
                Some("integer") => raw.parse::<i64>().map(Value::from).ok(),
                Some("number") => raw.parse::<f64>().ok().filter(|n| n.is_finite()).map(Value::from),
                _ => None,
            };
            args.insert(name.into(), value.unwrap_or_else(|| json!(raw)));
        }
    }
    let args = Value::Object(args);
    match problem(tool, &args) {
        Some(problem) => Err(problem),
        None => Ok(args),
    }
}

fn unknown(tool: &str, name: &str) -> String {
    let names: Vec<&str> = text::tool(tool).into_iter().flat_map(text::properties).map(|(name, _)| name.as_str()).collect();
    format!("{tool} has no argument named {name}. Its arguments: {}.", if names.is_empty() { "none".into() } else { names.join(", ") })
}
/// What keeps a call from being made: an argument the tool does not have, or one that is not what it takes. The server asks this
/// too before it does anything, so nothing an agent says is passed over.
pub fn problem(tool: &str, args: &Value) -> Option<String> {
    let known = text::properties(text::tool(tool)?);
    args.as_object()?.iter().find_map(|(name, value)| match known.get(name) {
        Some(schema) => misfit(name, value, schema),
        None => Some(unknown(tool, name)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(tool: &str, pairs: &[&str]) -> Result<Value, String> {
        arguments(tool, &pairs.iter().map(|p| p.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn each_value_is_read_as_the_tool_declares_it() {
        assert_eq!(read("open_tab", &["url=https://example.com/?a=1", "front=False", "for_user=true"]).unwrap(), json!({ "url": "https://example.com/?a=1", "front": false, "for_user": true }));
        assert_eq!(read("wait_for", &["tab=t812", "text=123", "timeout_s=5"]).unwrap(), json!({ "tab": "t812", "text": "123", "timeout_s": 5 }));
        assert_eq!(read("upload", &["tab=t1", r"paths=C:\a.txt", r"paths=C:\b.txt"]).unwrap(), json!({ "tab": "t1", "paths": [r"C:\a.txt", r"C:\b.txt"] }));
        assert_eq!(read("click", &["tab=t1", "ref=e1", "drag_by=200", "drag_by=-5"]).unwrap()["drag_by"], json!([200, -5]));
        // Every list a tool takes has to be one this check knows
        for tool in text::tools() {
            for (name, schema) in text::properties(tool).iter().filter(|(_, s)| s["type"] == "array") {
                assert!(["string", "integer", "number", "object"].contains(&schema["items"]["type"].as_str().unwrap_or("")), "{} {name}", tool["name"]);
            }
        }
        for (tool, pairs) in [
            ("click", vec!["drag_by=200"]),
            ("open_tab", vec!["front=yes"]),
            ("wait_for", vec!["timeout_s=5s"]),
            ("navigate", vec!["action=up"]),
            ("open_tab", vec!["nope=1"]),
            ("fill", vec!["fields=x"]),
            ("nope", vec![]),
            ("open_tab", vec!["url=a", "url=b"]),
            ("read_page", vec!["tab"]),
        ] {
            assert!(read(tool, &pairs).is_err(), "{tool} {pairs:?}");
        }
    }

    #[test]
    fn a_json_file_is_read_as_windows_tools_write_it_and_checked_the_same_way() {
        let file = std::env::temp_dir().join(format!("ebu-call-{}.json", random_hex(4)));
        let path = file.to_string_lossy().into_owned();
        let try_bytes = |tool: &str, bytes: &[u8]| {
            std::fs::write(&file, bytes).unwrap();
            read(tool, &["--json", &path])
        };
        let fill = json!({ "tab": "t1", "fields": [{ "ref": "e1", "value": "Ada" }] });
        let text = fill.to_string();
        assert_eq!(try_bytes("fill", format!("\u{feff}{text}").as_bytes()).unwrap(), fill);
        let utf16: Vec<u8> = [0xff, 0xfe].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect();
        assert_eq!(try_bytes("fill", &utf16).unwrap(), fill);
        for (tool, bad) in [
            ("fill", r#"{"tab":"t1","fields":[{"ref":"e1"}]}"#),
            ("fill", r#"{"tab":"t1","fields":[{"ref":"e1","value":"a","extra":1}]}"#),
            ("fill", r#"{"tab":"t1","fields":[{"ref":"e1","value":null}]}"#),
            ("fill", r#"{"tab":"t1","fields":[{"ref":"e1","value":1e309}]}"#),
            ("open_tab", r#"{"url":"https://a/","front":"False"}"#),
            ("open_tab", r#"{"url":"https://a/","nope":1}"#),
            ("open_tab", r#"{"url":1}"#),
            ("open_tab", "[]"),
        ] {
            assert!(try_bytes(tool, bad.as_bytes()).is_err(), "{bad}");
        }
        std::fs::remove_file(&file).unwrap();
        assert!(read("list_tabs", &["--json", &path]).is_err());
    }
}
