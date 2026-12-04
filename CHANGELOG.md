# Changelog

## Unreleased

- Added: swallowed errors. An empty `catch`, `except: pass` (catch-alls only), `rescue nil`, `.catch(() => {})`, `if err != nil {}` or `Err(_) => {}` costs 2 points, up to 6. A comment in the block that explains why makes it a decision instead.
- Added: cheating. Comments and attributes that switch off a linter, type checker or coverage tool (`@ts-ignore`, `eslint-disable`, `noqa`, `type: ignore`, `#[allow(...)]`, `@SuppressWarnings`, `istanbul ignore`, ...) cost 1 point each, up to 5.
- Added: copy-paste. A block of 6 or more lines that already appears earlier in the file costs 2 points, up to 6.
- Added: too many parameters. A function with more than 5 parameters (setting `maxParameters`; `self` and `this` do not count) costs 1 point per extra parameter, up to 5.
- Fixed: functions with braces in their parameters (`function C({ a, b })`, `opts: { a: string }`) were not recognized, and an `if` whose condition contains a callback (`if (xs.some((x) => { ... }))`) did not count as nesting.
- Added: long functions. A function with more than 150 lines of code (setting `maxFunctionLength`) costs 2 points for every started 50 lines over the limit, up to 6. Blank lines, comments and docstrings do not count. Classes, test suites and callbacks passed as arguments are not functions here.
- Changed: nesting now counts only control flow (`if`, `for`, `while`, `switch`, `try`, `match`, ...). Functions, classes, lambdas and object literals in between no longer add a level, and `else`, `elif` and `catch` belong to their `if` or `try`. From the 6th level on (setting `maxNesting`, default 5), every level costs one point more than the one before, up to 10 points: nine levels deep is ass on its own. Before, any `{ }` block counted, from the 7th level on and with at most 5 points.
- Languages without control flow keywords (Haskell, Elm, OCaml, F#, Erlang, Pascal, CSS, ...) keep the old block depth rule.

## 0.1.1

Safety release: nothing should go wrong beyond what Code Judge is supposed to do. And more 67.

- Added: 67 variants. `0x43` (67 in hex), `6 7`, `six seven` and `sechs sieben` (also `SixSeven`, `SIX_SEVEN`, `six-seven`) count like `67`. Lookalikes such as `0x431`, `[5, 6, 7]`, `16 7` or `sixteen seven` do not.
- Changed: only making the code **worse** is punished: a new `67`, or a save that reaches the score limit and is higher than the version on disk. Before, a file that already contained a `67` (or was already over the limit) could never be saved again, and with an old `67` every keystroke ended the session.
- Fixed: a CSS comment like `/* a::a::a:: ... */` made the judge hang (exponential regex backtracking), which would have frozen the editor. Comment lines over 300 characters are no longer checked for commented-out code.
- Fixed: discarding an ass save in VS Code damaged non-ASCII characters in files that are not UTF-8 (e.g. Latin-1). Files are now read in the encoding VS Code uses for them.
- Fixed (Zed): restoring a file after an ass save could write back an outdated version, losing changes from e.g. `git pull` in between, and could change bytes of non-UTF-8 files. It now writes back the exact previous bytes.
- Fixed (Zed): the server would have terminated its parent process even if that was not Zed. It now only terminates a process whose executable is Zed, otherwise it shows a message.
- Fixed (Zed): a missing browser opener (`xdg-open`) could crash the server.
- Fixed: a failed or cancelled save could trigger a termination on a later, clean save.
- Fixed: discarding changes could abort halfway on a document VS Code cannot show (notebook cells). Dirty notebooks are now reverted too.
- Fixed: safe mode (`messageOnly`) did nothing when typing 67. It now shows the verdict once per file.
- Changed: auto save now intercepts a 67 (before, auto save could write it to disk). Other bad code may still be auto saved.
- Fixed: if a file could not be read while saving (e.g. a broken remote connection), VS Code wrote an **empty file**. Now the save goes through unchanged and nothing is punished.
- Fixed: typing while a save runs made VS Code drop the no-op edit, so the 67 reached the disk. Code Judge now notices and writes the previous content back.
- Fixed: the verdict screen closed all tabs, the sidebar and the panel, and VS Code remembered that for the next start. The layout is no longer touched.
- Fixed: **Code Judge: Judge This File** terminated the session and discarded all unsaved work. It now only shows the verdict.
- Fixed: errors from language extensions that existed before VS Code started were not known, so any save of such a file counted as "worse".
- Fixed (Zed): the editor process is looked up and verified right before terminating, so a pid reused by another program after Zed quit is never killed.
- Fixed (Zed): changes from outside (git pull) while a buffer is unsaved are now tracked for restoring.
- Fixed: errors that a language server reports late (e.g. still indexing when you start typing) counted as new errors. Now an error only counts as new if it is on a line you added or changed.
- Fixed: if the verdict screen could not be opened, the changes were discarded but VS Code stayed open.
- Fixed: an untitled document that an extension created with content (e.g. from an AI chat) counted all its content as typed.
- Fixed (Zed, security): the verdict page was written to a predictable file name in the temp folder. On Linux, where `/tmp` is shared, another user could have pointed that name at one of your files. It is now written to a fresh private folder.
- Fixed (Zed, security): on Windows the browser was opened through `cmd`, which interprets characters like `&` in the path. It is now opened without a shell.
- Fixed (Zed): if the server file in the extension's work folder was deleted, the server could not start again until Zed was restarted.
- Changed: only files, unsaved new files and remote files are judged; notebook cells, chat code blocks and diff views are not.
- Changed: files over 500 KB are not judged (they took several hundred milliseconds per check and are generated code anyway).
- Changed: invalid settings (wrong types, `maxScore` of 0, ...) fall back to defaults instead of breaking the judge.
- Requires VS Code 1.100 or newer.

## 0.1.0

First release.
