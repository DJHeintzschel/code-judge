# Code Judge for Zed

The same judge as the VS Code extension (all languages, the 67 rule, comment checks), running as a language server inside Zed.

## Install

1. Build the server bundle (once, and after every change to `src/`):
   ```bash
   cd code-judge
   npm install
   npm run build:zed      # writes zed/server/code-judge-server.js
   ```
2. In Zed: Command Palette, **zed: install dev extension**, pick the folder `code-judge/zed`.
   Zed compiles the extension itself (needs Rust via rustup and `rustup target add wasm32-wasip2`).

After a change: run `npm run build:zed` again, then click **Rebuild** next to the extension in the Zed extensions view.

## What happens

- **While typing:** findings show up as diagnostics (squiggles, problems panel). If the file is ass, the first line says `THIS CODE IS ASS (score ...)`.
- **67 typed:** after one second without typing, unsaved changes in all open files are discarded, the big **THIS CODE IS ASS** page opens in the browser, and Zed is terminated after the countdown.
- **Saving ass code:** Zed has no way for a language server to intercept a save (`willSaveWaitUntil` is not supported, checked with Zed 1.30). So Zed writes the file, and Code Judge immediately writes the previous content back. Then the same as above.
- Changes that come from disk (git checkout, npm install) never terminate anything.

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
| `action` | `"quit"` | `"messageOnly"` only shows diagnostics and the verdict, never closes Zed |
| `enabled` | `true` | `false` behaves like `"messageOnly"` |
| `instantSixtySeven` | `true` | Terminate as soon as 67 is typed |
| `judgeOnSave` | `true` | Judge on save (auto save is ignored) |
| `countdownSeconds` | `4` | Time between the verdict and terminating Zed |
| `openScreen` | `true` | Open the big verdict page in the browser |
| `logFile` | none | Debug log of the server; the Zed log (**zed: open log**, **dev: open language server logs**) also has it |

Settings are read when the server starts; restart it (**editor: restart language server**) after a change.

## Languages

The server registers for 91 Zed language names (see `extension.toml`). Languages that come from Zed extensions only work if that extension is installed. If Zed reports a name the server does not know, it falls back to the file name and extension, so e.g. `.ex` is judged as Elixir no matter what the language is called in Zed.
