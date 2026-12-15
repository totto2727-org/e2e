use crate::cache::PreparedImage;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Initial readiness banner printed by `caseyard-host-driver-unkernel serve`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyMessage {
    pub ready: bool,
    pub prepared: PreparedImage,
    pub default_user: String,
    pub default_home: String,
}

/// NDJSON request sent to `caseyard-host-driver-unkernel serve` on stdin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum HostRequest {
    Open {
        id: u64,
    },
    Exec {
        id: u64,
        #[serde(rename = "vmId")]
        vm_id: String,
        args: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        user: Option<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
        #[serde(default, rename = "stdinBase64")]
        stdin_base64: Option<String>,
        #[serde(default, rename = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
    Close {
        id: u64,
        #[serde(rename = "vmId")]
        vm_id: String,
    },
    Shutdown {
        id: u64,
    },
}

/// NDJSON response emitted by `caseyard-host-driver-unkernel serve` on stdout.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vm_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restore_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stdout_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl HostResponse {
    #[must_use]
    pub fn ok_empty(id: u64) -> Self {
        Self {
            id,
            ok: true,
            vm_id: None,
            restore_ms: None,
            exit_code: None,
            signal: None,
            stdout_base64: None,
            stderr_base64: None,
            error: None,
        }
    }

    #[must_use]
    pub fn err(id: u64, message: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            vm_id: None,
            restore_ms: None,
            exit_code: None,
            signal: None,
            stdout_base64: None,
            stderr_base64: None,
            error: Some(message.into()),
        }
    }
}
