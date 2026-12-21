use super::LANGUAGES;
use std::{collections::BTreeSet, fs, path::Path};

fn collect_labels(dir: &Path, labels: &mut BTreeSet<String>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect_labels(&path, labels);
        } else if path.extension().is_some_and(|ext| ext == "slint") {
            let source = fs::read_to_string(path).unwrap();
            for tail in source.split(r#"@tr("OpenWave" => "#).skip(1) {
                let key = serde_json::Deserializer::from_str(tail)
                    .into_iter::<String>()
                    .next()
                    .unwrap()
                    .unwrap();
                labels.insert(key);
            }
        }
    }
}

#[test]
fn every_language_covers_the_ui() {
    let ui = Path::new(env!("CARGO_MANIFEST_DIR")).join("ui");
    let mut labels = BTreeSet::new();
    collect_labels(&ui, &mut labels);
    assert!(labels.contains("Mixer"));
    assert_eq!(LANGUAGES[0], "");
    for &lang in &LANGUAGES[1..] {
        let path = ui.join("lang").join(lang).join("LC_MESSAGES/openwave.po");
        let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        let mut entries = BTreeSet::new();
        let mut lines = text.lines();
        while let Some(line) = lines.next() {
            if line != r#"msgctxt "OpenWave""# {
                continue;
            }
            let key: String =
                serde_json::from_str(lines.next().unwrap().strip_prefix("msgid ").unwrap())
                    .unwrap();
            let value: String =
                serde_json::from_str(lines.next().unwrap().strip_prefix("msgstr ").unwrap())
                    .unwrap();
            assert!(!value.trim().is_empty(), "{lang}: empty translation for {key}");
            assert!(entries.insert(key.clone()), "{lang}: duplicate translation for {key}");
        }
        let missing: Vec<_> = labels.difference(&entries).collect();
        assert!(missing.is_empty(), "{lang}: missing {missing:?}");
        let unused: Vec<_> = entries.difference(&labels).collect();
        assert!(unused.is_empty(), "{lang}: unused {unused:?}");
    }
}
