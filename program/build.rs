// Embeds the extension: every file in ../extension that Chrome loads, as (name, bytes) in EXTENSION_FILES.
use std::{env, fs, path::Path};

fn main() {
    let dir = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("../extension");
    println!("cargo:rerun-if-changed={}", dir.display());
    let mut names: Vec<String> = fs::read_dir(&dir)
        .expect("the extension folder")
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|name| name != "icon.svg")
        .collect();
    names.sort();
    let mut code = String::from("pub static EXTENSION_FILES: &[(&str, &[u8])] = &[\n");
    for name in names {
        let file = dir.join(&name);
        assert!(file.is_file(), "extension/{name} is not a file");
        println!("cargo:rerun-if-changed={}", file.display());
        code.push_str(&format!("    ({name:?}, include_bytes!({:?})),\n", file.canonicalize().unwrap()));
    }
    code.push_str("];\n");
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("extension.rs"), code).unwrap();
}
