//! Starts `tenet lsp` for YAML files. The server itself only speaks about *.tenet.yaml.
use zed_extension_api::{self as zed, settings::LspSettings, Result};

struct Tenet;

impl zed::Extension for Tenet {
    fn new() -> Self {
        Tenet
    }

    // Only the settings name the command, never a guess at a file in the folder. A project's own settings count
    // among them; Zed's worktree trust is what holds those back.
    fn language_server_command(&mut self, id: &zed::LanguageServerId, worktree: &zed::Worktree) -> Result<zed::Command> {
        let binary = LspSettings::for_worktree(id.as_ref(), worktree)?.binary;
        match binary.and_then(|b| b.path.map(|path| (path, b.arguments.unwrap_or_default()))) {
            Some((command, args)) => Ok(zed::Command { command, args, env: Default::default() }),
            None => Err("set lsp.tenet.binary in your Zed settings: path (Node 26.15.1+) and arguments \
                         [\"/path/to/tenet/bin/tenet.mjs\", \"lsp\"]".into()),
        }
    }
}

zed::register_extension!(Tenet);
