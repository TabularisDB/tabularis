//! Driver-declared SSL/TLS modes (`capabilities.ssl_modes`). The frontend
//! mirrors these checks in `packages/web-ui/src/utils/sslMode.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::drivers::driver_trait::DriverCapabilities;

const MAX_MODES: usize = 16;
const MAX_TOKEN_LEN: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SslModes {
    /// From the weakest to the strongest: an imported URL naming several
    /// gets the strongest.
    pub modes: Vec<String>,
    pub default: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub verifying_modes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub url_params: Vec<SslModeUrlParam>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_export: Option<SslModeUrlExport>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SslModeUrlParam {
    pub names: Vec<String>,
    /// Empty: the parameter takes the declared modes themselves.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SslModeUrlExport {
    pub name: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub values: BTreeMap<String, String>,
}

impl SslModes {
    pub fn validated(mut self) -> Result<Self, String> {
        self.modes = self.modes.iter().map(|m| m.trim().to_string()).collect();
        if self.modes.is_empty() || self.modes.len() > MAX_MODES {
            return Err(format!("modes must list 1 to {MAX_MODES} values"));
        }
        for (index, mode) in self.modes.iter().enumerate() {
            check_token("mode", mode)?;
            let lower = mode.to_lowercase();
            if self.modes[..index]
                .iter()
                .any(|earlier| earlier.to_lowercase() == lower)
            {
                return Err(format!("mode '{mode}' is listed twice"));
            }
        }

        self.default = self.default.trim().to_string();
        self.require_mode("default", &self.default)?;
        self.verifying_modes = self
            .verifying_modes
            .iter()
            .map(|m| m.trim().to_string())
            .collect();
        for mode in &self.verifying_modes {
            self.require_mode("verifying_modes", mode)?;
        }

        let mut params = Vec::with_capacity(self.url_params.len());
        for param in std::mem::take(&mut self.url_params) {
            params.push(self.validated_param(param)?);
        }
        self.url_params = params;

        if let Some(export) = self.url_export.take() {
            self.url_export = Some(self.validated_export(export)?);
        }
        Ok(self)
    }

    pub fn read_url_value(&self, name: &str, value: &str) -> Option<&str> {
        let name = name.trim().to_lowercase();
        let value = value.trim().to_lowercase();
        let param = self.url_params.iter().find(|p| p.names.contains(&name))?;
        if param.values.is_empty() {
            self.modes
                .iter()
                .find(|mode| mode.to_lowercase() == value)
                .map(String::as_str)
        } else {
            param.values.get(&value).map(String::as_str)
        }
    }

    fn require_mode(&self, field: &str, mode: &str) -> Result<(), String> {
        if self.modes.iter().any(|m| m == mode) {
            Ok(())
        } else {
            Err(format!("{field} names '{mode}', which is not in modes"))
        }
    }

    fn validated_param(&self, param: SslModeUrlParam) -> Result<SslModeUrlParam, String> {
        if param.names.is_empty() {
            return Err("a url_params entry has no names".into());
        }
        let mut names = Vec::with_capacity(param.names.len());
        for name in &param.names {
            let name = name.trim().to_lowercase();
            check_token("url_params name", &name)?;
            names.push(name);
        }
        let mut values = BTreeMap::new();
        for (value, mode) in param.values {
            let value = value.trim().to_lowercase();
            check_token("url_params value", &value)?;
            let mode = mode.trim().to_string();
            self.require_mode("url_params", &mode)?;
            values.insert(value, mode);
        }
        Ok(SslModeUrlParam { names, values })
    }

    /// Every mode the export writes must import back to the same mode.
    fn validated_export(&self, export: SslModeUrlExport) -> Result<SslModeUrlExport, String> {
        let name = export.name.trim().to_string();
        check_token("url_export name", &name)?;
        let mut values = BTreeMap::new();
        for (mode, value) in export.values {
            let mode = mode.trim().to_string();
            self.require_mode("url_export", &mode)?;
            let value = value.trim().to_string();
            check_token("url_export value", &value)?;
            values.insert(mode, value);
        }
        for mode in &self.modes {
            let written = values.get(mode).unwrap_or(mode);
            if self.read_url_value(&name, written) != Some(mode.as_str()) {
                return Err(format!(
                    "url_export writes {name}={written} for '{mode}', which url_params does not read back as '{mode}'"
                ));
            }
        }
        Ok(SslModeUrlExport { name, values })
    }
}

fn check_token(what: &str, token: &str) -> Result<(), String> {
    if token.is_empty() {
        return Err(format!("{what} is empty"));
    }
    if token.len() > MAX_TOKEN_LEN {
        return Err(format!(
            "{what} '{token}' is longer than {MAX_TOKEN_LEN} bytes"
        ));
    }
    Ok(())
}

/// An invalid declaration is logged and dropped instead of failing the manifest.
pub fn deserialize_lenient<'de, D>(deserializer: D) -> Result<Option<SslModes>, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw.and_then(|value| {
        match serde_json::from_value::<SslModes>(value)
            .map_err(|e| e.to_string())
            .and_then(SslModes::validated)
        {
            Ok(modes) => Some(modes),
            Err(reason) => {
                log::warn!("Ignoring ssl_modes in plugin manifest: {reason}");
                None
            }
        }
    }))
}

/// COMPAT(ssl-modes): plugins published before `ssl_modes`, whose modes the
/// form picked by driver id. Remove an entry once every supported release of
/// the plugin declares its own.
pub fn legacy_ssl_modes(driver_id: &str) -> Option<SslModes> {
    match driver_id {
        "clickhouse" => Some(SslModes {
            modes: vec!["disable".into(), "require".into()],
            default: "disable".into(),
            verifying_modes: Vec::new(),
            url_params: vec![
                SslModeUrlParam {
                    names: vec!["sslmode".into()],
                    values: BTreeMap::new(),
                },
                SslModeUrlParam {
                    names: vec!["secure".into(), "ssl".into()],
                    values: [
                        ("true", "require"),
                        ("1", "require"),
                        ("false", "disable"),
                        ("0", "disable"),
                    ]
                    .into_iter()
                    .map(|(value, mode)| (value.to_string(), mode.to_string()))
                    .collect(),
                },
            ],
            url_export: Some(SslModeUrlExport {
                name: "secure".into(),
                values: [("disable", "false"), ("require", "true")]
                    .into_iter()
                    .map(|(mode, value)| (mode.to_string(), value.to_string()))
                    .collect(),
            }),
        }),
        _ => None,
    }
}

pub fn apply_legacy_ssl_modes(driver_id: &str, capabilities: &mut DriverCapabilities) {
    if capabilities.supports_ssl && capabilities.ssl_modes.is_none() {
        capabilities.ssl_modes = legacy_ssl_modes(driver_id);
    }
}
