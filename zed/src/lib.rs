//! Zed extension for Code Judge.
//!
//! Zed extensions cannot hook into saving or close the editor themselves, so all the work happens in a
//! language server (`server/code-judge-server.js`, bundled from the TypeScript sources). This extension
//! only writes that server into its work directory and starts it with the Node runtime that ships with Zed.

use std::fs;

use zed_extension_api::{self as zed, settings::LspSettings, LanguageServerId, Result};

/// The bundled language server, embedded at build time.
const SERVER_JS: &str = include_str!("../server/code-judge-server.js");
const SERVER_FILE: &str = "code-judge-server.js";

struct CodeJudge {
    server_written: bool,
}

impl CodeJudge {
    /// Writes the embedded server next to the extension (only if it changed) and returns its absolute path.
    fn server_path(&mut self) -> Result<String> {
        if !self.server_written {
            let current = fs::read_to_string(SERVER_FILE).unwrap_or_default();
            if current != SERVER_JS {
                fs::write(SERVER_FILE, SERVER_JS)
                    .map_err(|err| format!("failed to write the Code Judge server: {err}"))?;
            }
            self.server_written = true;
        }
        let dir = std::env::current_dir().map_err(|err| format!("no work directory: {err}"))?;
        Ok(dir.join(SERVER_FILE).to_string_lossy().into_owned())
    }
}

impl zed::Extension for CodeJudge {
    fn new() -> Self {
        Self { server_written: false }
    }

    fn language_server_command(
        &mut self,
        _language_server_id: &LanguageServerId,
        _worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec![self.server_path()?, "--stdio".to_string()],
            env: Default::default(),
        })
    }

    fn language_server_initialization_options(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<Option<zed::serde_json::Value>> {
        // Settings from `"lsp": { "code-judge": { "initialization_options": { ... } } }`.
        Ok(LspSettings::for_worktree(language_server_id.as_ref(), worktree)
            .ok()
            .and_then(|settings| settings.initialization_options))
    }
}

zed::register_extension!(CodeJudge);
