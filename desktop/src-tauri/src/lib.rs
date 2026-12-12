// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
use keyring_core::Entry;
use std::sync::{Mutex, MutexGuard};

const KEYRING_SERVICE: &str = "org.mutantcat.newapi.desktop";
const SECRET_MAGIC_PREFIX: &[u8] = b"NPAS1\0";
const MAX_SECRET_KEY_BYTES: usize = 512;
const MAX_SECRET_BYTES: usize = 2_560;
static KEYRING_LOCK: Mutex<()> = Mutex::new(());

fn validate_secret_key(key: &str) -> Result<(), String> {
    if key.trim().is_empty() {
        Err("secret key must not be empty".to_string())
    } else if key.as_bytes().contains(&0) {
        Err("secret key must not contain NUL".to_string())
    } else if key.len() > MAX_SECRET_KEY_BYTES {
        Err(format!(
            "secret key must be at most {MAX_SECRET_KEY_BYTES} bytes"
        ))
    } else {
        Ok(())
    }
}

fn validate_secret_size(secret: &[u8]) -> Result<(), String> {
    if secret.len() > MAX_SECRET_BYTES {
        Err(format!("secret must be at most {MAX_SECRET_BYTES} bytes"))
    } else {
        Ok(())
    }
}

fn encode_secret(value: &str) -> Result<Vec<u8>, String> {
    let mut secret = Vec::with_capacity(SECRET_MAGIC_PREFIX.len() + value.len());
    secret.extend_from_slice(SECRET_MAGIC_PREFIX);
    secret.extend_from_slice(value.as_bytes());
    validate_secret_size(&secret)?;
    Ok(secret)
}

fn decode_secret(secret: &[u8], legacy_windows: bool) -> Result<String, String> {
    if let Some(marked_value) = secret.strip_prefix(SECRET_MAGIC_PREFIX) {
        return std::str::from_utf8(marked_value)
            .map(str::to_owned)
            .map_err(|error| format!("marked secret is not valid UTF-8: {error}"));
    }

    if legacy_windows {
        if !secret.len().is_multiple_of(2) {
            return Err("legacy Windows secret has an odd byte length".to_string());
        }

        let utf16: Vec<u16> = secret
            .chunks_exact(2)
            .map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]]))
            .collect();
        String::from_utf16(&utf16)
            .map_err(|error| format!("legacy Windows secret is not valid UTF-16LE: {error}"))
    } else {
        std::str::from_utf8(secret)
            .map(str::to_owned)
            .map_err(|error| format!("legacy non-Windows secret is not valid UTF-8: {error}"))
    }
}

fn ensure_keyring_store() -> Result<(), String> {
    // The keyring v1 compatibility layer selects and registers the native
    // credential store. Entries are then built through keyring-core so Windows
    // can request local persistence instead of the backend's enterprise default.
    keyring::Entry::store_status()
        .as_ref()
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn lock_keyring() -> Result<MutexGuard<'static, ()>, String> {
    KEYRING_LOCK
        .lock()
        .map_err(|_| "keyring operation lock is poisoned".to_string())
}

fn secret_entry(key: &str) -> Result<Entry, String> {
    validate_secret_key(key)?;
    ensure_keyring_store()?;

    #[cfg(windows)]
    let entry = {
        // Windows credentials default to enterprise persistence, which can make
        // local app secrets depend on domain/roaming behavior. Local persistence
        // keeps the credential on this machine for the current user across logons.
        let modifiers = std::collections::HashMap::from([("persistence", "local")]);
        Entry::new_with_modifiers(KEYRING_SERVICE, key, &modifiers)
    };

    #[cfg(not(windows))]
    let entry = Entry::new(KEYRING_SERVICE, key);

    entry.map_err(|error| error.to_string())
}

fn read_secret_with(
    legacy_windows: bool,
    get_secret: impl FnOnce() -> keyring_core::Result<Vec<u8>>,
    get_password: impl FnOnce() -> keyring_core::Result<String>,
) -> Result<Option<String>, String> {
    match get_secret() {
        Ok(secret) => decode_secret(&secret, legacy_windows).map(Some),
        Err(keyring_core::Error::NoEntry) => match get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        },
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
async fn secure_get(key: String) -> Result<Option<String>, String> {
    validate_secret_key(&key)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_keyring()?;
        let entry = secret_entry(&key)?;
        read_secret_with(
            cfg!(windows),
            || entry.get_secret(),
            || entry.get_password(),
        )
    })
    .await
    .map_err(|error| format!("failed to join keyring task: {error}"))?
}

#[tauri::command]
async fn secure_set(key: String, value: String) -> Result<(), String> {
    validate_secret_key(&key)?;
    let secret = encode_secret(&value)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_keyring()?;
        secret_entry(&key)?
            .set_secret(&secret)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("failed to join keyring task: {error}"))?
}

#[tauri::command]
async fn secure_delete(key: String) -> Result<(), String> {
    validate_secret_key(&key)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_keyring()?;
        match secret_entry(&key)?.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    })
    .await
    .map_err(|error| format!("failed to join keyring task: {error}"))?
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
    use super::{
        decode_secret, encode_secret, read_secret_with, validate_secret_key, validate_secret_size,
        MAX_SECRET_BYTES, SECRET_MAGIC_PREFIX,
    };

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

    #[test]
    fn secret_key_must_not_contain_nul() {
        assert_eq!(
            validate_secret_key("account\0suffix").unwrap_err(),
            "secret key must not contain NUL"
        );
    }

    #[test]
    fn secret_key_enforces_byte_length_limit() {
        let maximum_length_key = "a".repeat(512);
        assert!(validate_secret_key(&maximum_length_key).is_ok());
        assert_eq!(
            validate_secret_key(&"a".repeat(513)).unwrap_err(),
            "secret key must be at most 512 bytes"
        );
    }

    #[test]
    fn secret_size_accepts_2560_byte_boundary() {
        let secret = "é".repeat(1_280);
        assert_eq!(secret.len(), 2_560);
        assert!(validate_secret_size(secret.as_bytes()).is_ok());
    }

    #[test]
    fn secret_size_rejects_more_than_2560_bytes() {
        let secret = format!("{}a", "é".repeat(1_280));
        assert_eq!(secret.len(), 2_561);
        assert_eq!(
            validate_secret_size(secret.as_bytes()).unwrap_err(),
            "secret must be at most 2560 bytes"
        );
    }

    #[test]
    fn marked_secret_round_trips_non_ascii_and_embedded_nul() {
        let value = "秘密\0🔐";
        let encoded = encode_secret(value).unwrap();
        let mut expected = SECRET_MAGIC_PREFIX.to_vec();
        expected.extend_from_slice(value.as_bytes());
        assert_eq!(encoded, expected);

        for legacy_windows in [false, true] {
            assert_eq!(decode_secret(&encoded, legacy_windows).unwrap(), value);
        }

        let result = read_secret_with(
            false,
            || Ok(encoded),
            || panic!("password fallback must not run when byte secret exists"),
        );

        assert_eq!(result.unwrap(), Some(value.to_string()));
    }

    #[test]
    fn marked_secret_size_includes_magic_prefix() {
        let value = "a".repeat(MAX_SECRET_BYTES - SECRET_MAGIC_PREFIX.len());
        assert_eq!(encode_secret(&value).unwrap().len(), MAX_SECRET_BYTES);
        assert_eq!(
            encode_secret(&format!("{value}a")).unwrap_err(),
            "secret must be at most 2560 bytes"
        );
    }

    #[test]
    fn secret_read_decodes_legacy_non_windows_utf8_bytes() {
        let secret = "legacy-秘密\0value";
        let result = read_secret_with(
            false,
            || Ok(secret.as_bytes().to_vec()),
            || panic!("password fallback must not run when byte secret exists"),
        );

        assert_eq!(result.unwrap(), Some(secret.to_string()));
    }

    #[test]
    fn secret_read_decodes_legacy_windows_utf16le_bytes_with_embedded_nuls() {
        let secret = r#"{"token":"secret-value","user":"account-1"}"#;
        let encoded: Vec<u8> = secret.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert!(encoded.contains(&0));

        let result = read_secret_with(
            true,
            || Ok(encoded),
            || panic!("password fallback must not run when byte secret exists"),
        );

        assert_eq!(result.unwrap(), Some(secret.to_string()));
    }

    #[test]
    fn legacy_windows_utf16le_is_not_guessed_as_utf8() {
        let secret = "你好";
        let encoded: Vec<u8> = secret.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert!(!encoded.contains(&0));
        assert!(std::str::from_utf8(&encoded).is_ok());

        assert_eq!(decode_secret(&encoded, true).unwrap(), secret);
        assert_eq!(decode_secret(&encoded, false).unwrap(), "`O}Y");

        let result = read_secret_with(
            true,
            || Ok(encoded),
            || panic!("password fallback must not run when byte secret exists"),
        );

        assert_eq!(result.unwrap(), Some(secret.to_string()));
    }

    #[test]
    fn marked_secret_rejects_invalid_utf8_without_legacy_fallback() {
        let mut encoded = SECRET_MAGIC_PREFIX.to_vec();
        encoded.push(0xff);

        for legacy_windows in [false, true] {
            let error = decode_secret(&encoded, legacy_windows).unwrap_err();
            assert!(error.contains("marked secret is not valid UTF-8"));
        }
    }

    #[test]
    fn legacy_windows_secret_rejects_odd_byte_length() {
        let error = decode_secret(&[0xff], true).unwrap_err();

        assert!(error.contains("legacy Windows secret has an odd byte length"));
    }

    #[test]
    fn legacy_windows_secret_rejects_invalid_utf16le() {
        let error = decode_secret(&[0x00, 0xd8], true).unwrap_err();

        assert!(error.contains("legacy Windows secret is not valid UTF-16LE"));
    }

    #[test]
    fn legacy_non_windows_secret_rejects_invalid_utf8() {
        let error = decode_secret(&[0xff], false).unwrap_err();

        assert!(error.contains("legacy non-Windows secret is not valid UTF-8"));
    }

    #[test]
    fn secret_read_falls_back_to_password_when_byte_secret_is_missing() {
        let result = read_secret_with(
            false,
            || Err(keyring_core::Error::NoEntry),
            || Ok("legacy-value".to_string()),
        );

        assert_eq!(result.unwrap(), Some("legacy-value".to_string()));
    }

    #[test]
    fn secret_read_returns_none_when_both_apis_report_no_entry() {
        let result = read_secret_with(
            false,
            || Err(keyring_core::Error::NoEntry),
            || Err(keyring_core::Error::NoEntry),
        );

        assert_eq!(result.unwrap(), None);
    }
}
