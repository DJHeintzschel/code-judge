//! Zed extension for Code Judge.
//!
//! Zed extensions cannot hook into saving or close the editor themselves, so all the work happens in a
//! language server (`code-judge-server.js`, bundled from the TypeScript sources by `npm run build:zed`).
//! This extension downloads that server from the GitHub release matching its own version and starts it
//! with the Node runtime that ships with Zed.

use std::fs;

use zed_extension_api::{
    self as zed, settings::LspSettings, DownloadedFileType, LanguageServerId,
    LanguageServerInstallationStatus, Result,
};

const REPO: &str = "DJHeintzschel/code-judge";
const ASSET: &str = "code-judge-server.js";
const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Every downloaded server starts with this prefix; files with it that are not the current version are old.
const FILE_PREFIX: &str = "code-judge-server";

struct CodeJudge {
    /// Path of the downloaded server, once it is known to exist.
    cached_path: Option<String>,
}

impl CodeJudge {
    /// Downloads the server for this extension version into the work directory (once) and returns its absolute path.
    fn server_path(&mut self, id: &LanguageServerId) -> Result<String> {
        let file = format!("{FILE_PREFIX}-{VERSION}.js");
        let dir = std::env::current_dir().map_err(|err| format!("no work directory: {err}"))?;
        let path = dir.join(&file).to_string_lossy().into_owned();

        if self.cached_path.as_deref() == Some(path.as_str()) && is_file(&file) {
            return Ok(path);
        }

        if !is_file(&file) {
            zed::set_language_server_installation_status(
                id,
                &LanguageServerInstallationStatus::Downloading,
            );
            if let Err(err) = download(&file) {
                zed::set_language_server_installation_status(
                    id,
                    &LanguageServerInstallationStatus::Failed(err.clone()),
                );
                return Err(err);
            }
            remove_old_versions(&file);
        }

        zed::set_language_server_installation_status(id, &LanguageServerInstallationStatus::None);
        self.cached_path = Some(path.clone());
        Ok(path)
    }
}

/// Downloads the server asset of release `v{VERSION}` to `file`, via a temporary file so a broken
/// download never looks like a finished one.
fn download(file: &str) -> Result<()> {
    let tag = format!("v{VERSION}");
    let release = zed::github_release_by_tag_name(REPO, &tag)
        .map_err(|err| format!("Code Judge release {tag} not found: {err}"))?;
    let asset = release
        .assets
        .iter()
        .find(|asset| asset.name == ASSET)
        .ok_or_else(|| format!("Code Judge release {tag} has no {ASSET}"))?;

    let partial = format!("{file}.download");
    let _ = fs::remove_file(&partial);
    zed::download_file(
        &asset.download_url,
        &partial,
        DownloadedFileType::Uncompressed,
    )
    .map_err(|err| format!("failed to download the Code Judge server: {err}"))?;
    fs::rename(&partial, file)
        .map_err(|err| format!("failed to store the Code Judge server: {err}"))?;
    Ok(())
}

/// Deletes servers of other versions (and leftovers of failed downloads) from the work directory.
fn remove_old_versions(current: &str) {
    let Ok(entries) = fs::read_dir(".") else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with(FILE_PREFIX) && name != current {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn is_file(path: &str) -> bool {
    fs::metadata(path)
        .map(|meta| meta.is_file())
        .unwrap_or(false)
}

impl zed::Extension for CodeJudge {
    fn new() -> Self {
        Self { cached_path: None }
    }

    fn language_server_command(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        // Development: a binary in the settings runs a local build instead of the released server:
        // "lsp": { "code-judge": { "binary": {
        //     "path": "node", "arguments": ["<path>/code-judge-server.js", "--stdio"] } } }
        let binary = LspSettings::for_worktree(language_server_id.as_ref(), worktree)
            .ok()
            .and_then(|settings| settings.binary);
        if let Some((path, binary)) = binary.and_then(|binary| Some((binary.path.clone()?, binary)))
        {
            return Ok(zed::Command {
                command: path,
                args: binary.arguments.unwrap_or_default(),
                env: binary
                    .env
                    .map(|env| env.into_iter().collect())
                    .unwrap_or_default(),
            });
        }

        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec![self.server_path(language_server_id)?, "--stdio".to_string()],
            env: Default::default(),
        })
    }

    fn language_server_initialization_options(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<Option<zed::serde_json::Value>> {
        // Settings from `"lsp": { "code-judge": { "initialization_options": { ... } } }`.
        Ok(
            LspSettings::for_worktree(language_server_id.as_ref(), worktree)
                .ok()
                .and_then(|settings| settings.initialization_options),
        )
    }
}

zed::register_extension!(CodeJudge);
