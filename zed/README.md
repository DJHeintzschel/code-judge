# Code Judge for Zed

The same judge as the VS Code extension (all languages, the 67 rule, comment checks), running as a language server inside Zed.

## Install

1. In Zed: Command Palette, **zed: install dev extension**, pick the folder `code-judge/zed`.
   Zed compiles the extension itself (needs Rust via rustup and `rustup target add wasm32-wasip2`).
2. On the first start the extension downloads `code-judge-server.js` from the GitHub release that matches its version (`v` + `version` in `extension.toml`) and runs it with the Node.js that ships with Zed.

### Developing the server

The extension always runs the released server. To try local changes in `src/`, build the bundle and point Zed at it:

```bash
npm install
npm run build:zed      # writes zed/server/code-judge-server.js
```

```json
"lsp": {
  "code-judge": {
    "binary": {
      "path": "node",
      "arguments": ["/absolute/path/to/code-judge/zed/server/code-judge-server.js", "--stdio"]
    }
  }
}
```

After a change: run `npm run build:zed` again, then **editor: restart language server**.

### Releasing

Every GitHub release `vX.Y.Z` needs the asset `code-judge-server.js` (from `npm run build:zed`), otherwise the Zed extension of that version cannot start. Bump `version` in `extension.toml` and `Cargo.toml` together, they must match the tag.

## What happens

- **While typing:** findings show up as diagnostics (squiggles, problems panel). If the file is ass, the first line says `THIS CODE IS ASS (score ...)`.
- Only making things worse counts: a *new* `67`, or a save that pushes the score to the limit or higher than the version on disk. Files that are already ass can still be edited and improved.
- **67 typed** (or a variant: `0x43`, `6 7`, `six seven`, `sechs sieben`): after one second without typing, unsaved changes in all open files are discarded, the big **THIS CODE IS ASS** page opens in the browser, and Zed is terminated after the countdown.
- **Saving ass code:** Zed has no way for a language server to intercept a save (`willSaveWaitUntil` is not supported, checked with Zed 1.30). So Zed writes the file, and Code Judge immediately writes the previous content back. Then the same as above.
- Changes that come from disk (git checkout, npm install) never terminate anything, and files over 500 KB are not judged.
- **Restoring after a save** writes back the exact bytes that were on disk before, so other encodings and changes from a `git pull` in between are kept.
- **Terminating Zed:** the server only ever kills a process whose executable is Zed (`zed`, `zed-editor`, `zeditor`). If it cannot find one, it shows a message and does nothing.
- **Zed is terminated as a whole**, not just one window: a language server cannot close a single window. Unsaved changes in *other* Zed windows are not discarded by Code Judge; whether they come back after the restart depends on Zed's own session restore.
- **Auto save:** Zed does not tell language servers why a file is saved. With Zed's `"autosave"` turned on, every auto save of ass code counts like a manual save.

Unlike VS Code, errors and warnings from other language servers (rust-analyzer, ...) are not counted: a language server cannot see the diagnostics of other servers.

## Settings

In Zed's `settings.json`:

```json
{
  "lsp": {
    "code-judge": {
      "initialization_options": {
        "action": "quit",
        "instantSixtySeven": true,
        "judgeOnSave": true,
        "maxScore": 10,
        "checkComments": true,
        "maxLineLength": 120,
        "maxNesting": 5,
        "maxFunctionLength": 150,
        "maxParameters": 5,
        "countdownSeconds": 4,
        "excludedLanguages": [],
        "openScreen": true,
        "logFile": "/tmp/code-judge.log"
      }
    }
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `action` | `"quit"` | `"messageOnly"` only shows diagnostics and the verdict (once per file), never closes Zed |
| `enabled` | `true` | `false` behaves like `"messageOnly"` |
| `maxNesting` | `5` | How deep control flow (`if`, `for`, `while`, ...) may be nested before it costs points |
| `maxFunctionLength` | `150` | Lines of code a function may have (blank lines and comments do not count) |
| `maxParameters` | `5` | Parameters a function may have (`self` and `this` do not count) |
| `instantSixtySeven` | `true` | Terminate as soon as 67 is typed |
| `judgeOnSave` | `true` | Judge on save (auto save is ignored) |
| `countdownSeconds` | `4` | Time between the verdict and terminating Zed |
| `openScreen` | `true` | Open the big verdict page in the browser |
| `logFile` | none | Debug log of the server; the Zed log (**zed: open log**, **dev: open language server logs**) also has it |

Settings are read when the server starts; restart it (**editor: restart language server**) after a change.

## Languages

The server registers for 91 Zed language names (see `extension.toml`). Languages that come from Zed extensions only work if that extension is installed. If Zed reports a name the server does not know, it falls back to the file name and extension, so e.g. `.ex` is judged as Elixir no matter what the language is called in Zed.
