use tauri::State;

use crate::correction::dictionary::{load, save, SubEntry};
use crate::AppState;

const MAX_DICT_TERM_CHARS: usize = 120;

fn validate_dictionary_entry(from: &str, to: &str) -> Result<(String, String), String> {
    let from_trimmed = from.trim();
    let to_trimmed = to.trim();
    if from_trimmed.is_empty() {
        return Err("Spoken phrase cannot be empty.".into());
    }
    if from_trimmed.chars().count() > MAX_DICT_TERM_CHARS {
        return Err(format!(
            "Spoken phrase must be at most {MAX_DICT_TERM_CHARS} characters."
        ));
    }
    if to_trimmed.chars().count() > MAX_DICT_TERM_CHARS {
        return Err(format!(
            "Replacement must be at most {MAX_DICT_TERM_CHARS} characters."
        ));
    }
    Ok((from_trimmed.to_string(), to_trimmed.to_string()))
}

#[tauri::command]
pub fn get_dictionary(_state: State<AppState>) -> Vec<SubEntry> {
    load().unwrap_or_default()
}

#[tauri::command]
pub fn add_dictionary_entry(_state: State<AppState>, from: String, to: String) -> Result<(), String> {
    let (from, to) = validate_dictionary_entry(&from, &to)?;
    let mut entries = load().map_err(|e| e.to_string())?;
    // Update if exists, else add
    if let Some(e) = entries.iter_mut().find(|e| e.from == from) {
        e.to = to;
    } else {
        entries.push(SubEntry { from, to });
    }
    save(&entries).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_dictionary_entry(_state: State<AppState>, from: String) -> Result<(), String> {
    let mut entries = load().map_err(|e| e.to_string())?;
    entries.retain(|e| e.from != from);
    save(&entries).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_dictionary_term_lengths_and_empty_replacement() {
        assert_eq!(
            validate_dictionary_entry("  um  ", "").unwrap(),
            ("um".to_string(), "".to_string())
        );
        assert!(validate_dictionary_entry("   ", "ok").is_err());
        let long_term = "a".repeat(MAX_DICT_TERM_CHARS + 1);
        assert!(validate_dictionary_entry(&long_term, "ok").is_err());
        assert!(validate_dictionary_entry("ok", &long_term).is_err());
        let exact_term = "é".repeat(MAX_DICT_TERM_CHARS);
        assert!(validate_dictionary_entry(&exact_term, &exact_term).is_ok());
    }
}
