// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
use keyring::Entry;

const KEYRING_SERVICE: &str = "org.mutantcat.newapi.desktop";

fn validate_secret_key(key: &str) -> Result<(), String> {
    if key.trim().is_empty() {
        Err("secret key must not be empty".to_string())
    } else {
        Ok(())
    }
}

fn secret_entry(key: &str) -> Result<Entry, String> {
    validate_secret_key(key)?;
    Entry::new(KEYRING_SERVICE, key).map_err(|error| error.to_string())
}

#[tauri::command]
fn secure_get(key: String) -> Result<Option<String>, String> {
    match secret_entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn secure_set(key: String, value: String) -> Result<(), String> {
    secret_entry(&key)?
        .set_password(&value)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn secure_delete(key: String) -> Result<(), String> {
    match secret_entry(&key)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            greet,
            secure_get,
            secure_set,
            secure_delete
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::validate_secret_key;

    #[test]
    fn secret_key_must_not_be_empty() {
        assert!(validate_secret_key("account-1").is_ok());
        assert!(validate_secret_key("account-2").is_ok());
        assert_eq!(
            validate_secret_key("").unwrap_err(),
            "secret key must not be empty"
        );
        assert!(validate_secret_key("   ").is_err());
        assert!(validate_secret_key("\t\n").is_err());
    }
}
