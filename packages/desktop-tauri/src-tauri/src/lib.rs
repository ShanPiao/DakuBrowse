use keyring::{Entry, Error as KeyringError};
use rand::RngCore;
use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, State};

const SERVICE_NAME: &str = "dev.dakubrowse.console";

#[derive(Clone, Serialize)]
pub struct GatewayConfig {
    url: String,
    secret: String,
}

struct GatewayState {
    url: String,
    secret: String,
    child: Mutex<Option<Child>>,
}

impl GatewayState {
    fn start(resource_dir: Option<PathBuf>) -> Self {
        let mut secret_bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut secret_bytes);
        let secret = secret_bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let script = gateway_script(resource_dir);
        let Some(script) = script else {
            return Self {
                url: String::new(),
                secret,
                child: Mutex::new(None),
            };
        };
        let node = std::env::var("MYBROWSER_NODE_BIN").unwrap_or_else(|_| "node".into());
        let mut command = Command::new(node);
        command
            .arg(&script)
            .arg("--port")
            .arg("0")
            .env("MYBROWSER_GATEWAY_SECRET", &secret)
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(root) = script.parent().and_then(|parent| parent.parent()) {
            if !root.as_os_str().is_empty() && root.is_dir() {
                let dist = root.join("packages").join("web-console").join("dist");
                if dist.is_dir() {
                    command.current_dir(root).env("MYBROWSER_WEB_CONSOLE_DIST", dist);
                }
            }
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                return Self {
                    url: String::new(),
                    secret,
                    child: Mutex::new(None),
                };
            }
        };
        let mut url = String::new();
        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().take(20) {
                let Ok(line) = line else { break };
                if let Some(value) = line
                    .strip_prefix("DakuBrowse console: ")
                    .or_else(|| line.strip_prefix("MyBrowser console: "))
                {
                    url = value.trim().to_string();
                    break;
                }
            }
        }
        if url.is_empty() {
            let _ = child.kill();
            let _ = child.wait();
        }
        Self {
            url,
            secret,
            child: Mutex::new(Some(child)),
        }
    }

    fn stop(&self) {
        if let Ok(mut child) = self.child.lock() {
            if let Some(mut process) = child.take() {
                let _ = process.kill();
                let _ = process.wait();
            }
        }
    }
}

fn gateway_script(resource_dir: Option<PathBuf>) -> Option<PathBuf> {
    if let Ok(path) = std::env::var("MYBROWSER_GATEWAY_SCRIPT") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Some(path);
        }
    }
    let mut candidates = Vec::new();
    if let Some(resource_dir) = resource_dir {
        candidates.push(resource_dir.join("scripts").join("mybrowser-console.mjs"));
    }
    candidates.extend(
        ["scripts", "../../scripts", "../../../scripts"]
            .iter()
            .map(|prefix| Path::new(*prefix).join("mybrowser-console.mjs")),
    );
    candidates.into_iter().find(|path| path.is_file())
}

#[tauri::command]
fn get_gateway_config(state: State<'_, GatewayState>) -> GatewayConfig {
    GatewayConfig {
        url: state.url.clone(),
        secret: state.secret.clone(),
    }
}

fn validate_endpoint_id(endpoint_id: &str) -> Result<(), String> {
    if endpoint_id.is_empty() || endpoint_id.len() > 128 {
        return Err("Invalid endpoint_id length".into());
    }
    if !endpoint_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("Invalid characters in endpoint_id".into());
    }
    Ok(())
}

fn entry_for(endpoint_id: &str) -> Result<Entry, String> {
    validate_endpoint_id(endpoint_id)?;
    let account = format!("endpoint:{endpoint_id}:bearer");
    Entry::new(SERVICE_NAME, &account).map_err(|e| format!("Keychain init failed: {e}"))
}

#[tauri::command]
fn save_node_token(endpoint_id: String, token: String) -> Result<(), String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return delete_node_token(endpoint_id);
    }
    let entry = entry_for(&endpoint_id)?;
    entry
        .set_password(trimmed)
        .map_err(|e| format!("Failed to store token in keychain: {e}"))
}

#[tauri::command]
fn get_node_token(endpoint_id: String) -> Result<Option<String>, String> {
    let entry = entry_for(&endpoint_id)?;
    match entry.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(format!("Failed to read token from keychain: {e}")),
    }
}

#[tauri::command]
fn delete_node_token(endpoint_id: String) -> Result<(), String> {
    let entry = entry_for(&endpoint_id)?;
    match entry.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(e) => Err(format!("Failed to delete token from keychain: {e}")),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            app.manage(GatewayState::start(resource_dir));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            save_node_token,
            get_node_token,
            delete_node_token,
            get_gateway_config
        ])
        .build(tauri::generate_context!())
        .expect("error while running DakuBrowse Console");
    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = handle.try_state::<GatewayState>() {
                state.stop();
            }
        }
    });
}
