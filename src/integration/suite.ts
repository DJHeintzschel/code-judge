import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

/** Entry point called by VS Code's test runner. */
export async function run(): Promise<void> {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === "code-judge")!;
  const api = (await ext.activate()) as typeof import("../extension") | undefined;
  const mod: typeof import("../extension") = require("../extension");
  const recorded = mod.recordedTerminations;
  void api;

  // A run that failed half way can leave its temporary settings in the test profile: start from defaults.
  for (const [section, key] of [["files", "encoding"], ["files", "autoSave"], ["files", "autoSaveDelay"], ["codeJudge", "instantSixtySeven"], ["codeJudge", "maxScore"], ["codeJudge", "action"]]) {
    await vscode.workspace.getConfiguration(section).update(key, undefined, vscode.ConfigurationTarget.Global);
  }

  const dir = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const file = path.join(dir, "main.rs");
  const original = "/// Entry point.\nfn main() {\n    println!(\"hi\");\n}\n";
  fs.writeFileSync(file, original);

  const doc = await vscode.workspace.openTextDocument(file);
  const insert = async (line: string) => {
    const ed = await vscode.window.showTextDocument(doc);
    await ed.edit((b) => b.insert(new vscode.Position(2, 0), line));
  };
  await (await vscode.window.showTextDocument(doc)).edit((b) => b.insert(new vscode.Position(2, 0), "    let x = 67;\n"));
  assert.ok(doc.isDirty);

  await vscode.commands.executeCommand("workbench.action.files.save");
  const terminated = await waitFor(() => recorded.length > 0);

  console.log("RESULT terminated:", terminated);
  console.log("RESULT file on disk contains 67:", fs.readFileSync(file, "utf8").includes("67"));
  console.log("RESULT buffer contains 67:", doc.getText().includes("67"), "dirty:", doc.isDirty);
  assert.ok(terminated, "terminate() was not called after save");
  assert.ok(recorded[0].screenShown, "verdict screen was not shown");
  assert.ok(!fs.readFileSync(file, "utf8").includes("67"), "67 was written to disk");

  // Typing a 67 terminates without any save.
  recorded.length = 0;
  const mtime = fs.statSync(file).mtimeMs;
  await insert("    let z = 67;\n");
  const instant = await waitFor(() => recorded.length > 0, 3000);
  console.log(`RESULT typing 67: terminated ${instant}, file untouched: ${fs.statSync(file).mtimeMs === mtime}`);
  assert.ok(instant, "typing 67 did not terminate");
  assert.equal(fs.statSync(file).mtimeMs, mtime, "file was written");
  await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand("workbench.action.files.revert");

  // Typing clean code must not terminate.
  recorded.length = 0;
  await insert("    let ok = 1;\n");
  await sleep(1800);
  console.log(`RESULT typing clean code: terminated ${recorded.length > 0}`);
  assert.equal(recorded.length, 0, "clean code terminated");
  await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand("workbench.action.files.revert");

  // New languages work the same way, e.g. TypeScript and shell scripts.
  for (const [name, content] of [["main.ts", "const a = 1;\n"], ["run.sh", "echo hi\n"]]) {
    recorded.length = 0;
    const other = path.join(dir, name);
    fs.writeFileSync(other, content);
    const otherDoc = await vscode.workspace.openTextDocument(other);
    const otherEditor = await vscode.window.showTextDocument(otherDoc);
    await otherEditor.edit((b) => b.insert(new vscode.Position(0, 0), "// 67\n".replace("//", name.endsWith(".sh") ? "#" : "//")));
    const ok = await waitFor(() => recorded.length > 0, 3000);
    console.log(`RESULT ${name} (${otherDoc.languageId}): typing 67 terminated ${ok}`);
    assert.ok(ok, `${name} did not terminate`);
    await vscode.window.showTextDocument(otherDoc);
    await vscode.commands.executeCommand("workbench.action.files.revert");
  }
  // A 67 that arrives from disk (git checkout, npm install) must not terminate.
  recorded.length = 0;
  const external = path.join(dir, "external.ts");
  fs.writeFileSync(external, "const a = 1;\n");
  const externalDoc = await vscode.workspace.openTextDocument(external);
  await vscode.window.showTextDocument(externalDoc);
  fs.writeFileSync(external, "const a = 67;\n");
  await waitFor(() => externalDoc.getText().includes("67"), 5000);
  await sleep(1800);
  console.log(`RESULT external change with 67: reloaded ${externalDoc.getText().includes("67")}, terminated ${recorded.length > 0}`);
  assert.equal(recorded.length, 0, "a change from disk terminated the session");

  await vscode.window.showTextDocument(doc);

  for (const command of ["workbench.action.files.saveAll", "workbench.action.files.saveFiles"]) {
    recorded.length = 0;
    await insert("    let y = 67;\n");
    await vscode.commands.executeCommand(command);
    const ok = await waitFor(() => recorded.length > 0, 3000);
    assert.ok(ok, `${command} did not terminate`);
    console.log(`RESULT ${command}: terminated ${ok}, disk has 67: ${fs.readFileSync(file, "utf8").includes("67")}, dirty: ${doc.isDirty}`);
    if (doc.isDirty) {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }
  }

  const judgeConfig = vscode.workspace.getConfiguration("codeJudge");
  const filesConfig = vscode.workspace.getConfiguration("files");
  const global = vscode.ConfigurationTarget.Global;
  const typeInto = async (target: vscode.TextDocument, text: string) => {
    const ed = await vscode.window.showTextDocument(target);
    await ed.edit((b) => b.insert(new vscode.Position(0, 0), text));
  };
  const revert = async (target: vscode.TextDocument) => {
    await vscode.window.showTextDocument(target);
    await vscode.commands.executeCommand("workbench.action.files.revert");
  };

  // A file in another encoding keeps its exact bytes when an ass save is turned into a no-op.
  await filesConfig.update("encoding", "iso88591", global);
  await judgeConfig.update("instantSixtySeven", false, global);
  recorded.length = 0;
  const latinFile = path.join(dir, "latin.c");
  const latinBytes = Buffer.from("/* Gr\xfc\xdfe aus K\xf6ln */\nint x;\n", "latin1");
  fs.writeFileSync(latinFile, latinBytes);
  const latinDoc = await vscode.workspace.openTextDocument(latinFile);
  console.log(`RESULT latin1 file decoded: ${latinDoc.getText().includes("Grüße")}`);
  await typeInto(latinDoc, "// 67\n");
  await vscode.window.showTextDocument(latinDoc);
  await vscode.commands.executeCommand("workbench.action.files.save");
  const latinTerminated = await waitFor(() => recorded.length > 0, 3000);
  const latinSame = fs.readFileSync(latinFile).equals(latinBytes);
  console.log(`RESULT latin1 save: terminated ${latinTerminated}, bytes unchanged ${latinSame}`);
  assert.ok(latinTerminated && latinSame, "latin1 file was changed by the no-op save");
  await filesConfig.update("encoding", undefined, global);

  // Auto save: a 67 is never written, other bad code is (half-typed code is often briefly bad).
  await filesConfig.update("autoSave", "afterDelay", global);
  await filesConfig.update("autoSaveDelay", 300, global);
  recorded.length = 0;
  const autoFile = path.join(dir, "auto.ts");
  fs.writeFileSync(autoFile, "const a = 1;\n");
  const autoDoc = await vscode.workspace.openTextDocument(autoFile);
  await typeInto(autoDoc, "// 67\n");
  const autoTerminated = await waitFor(() => recorded.length > 0, 4000);
  console.log(`RESULT auto save with 67: terminated ${autoTerminated}, disk has 67: ${fs.readFileSync(autoFile, "utf8").includes("67")}`);
  assert.ok(autoTerminated, "auto save of a 67 did not terminate");
  assert.ok(!fs.readFileSync(autoFile, "utf8").includes("67"), "auto save wrote the 67");
  await revert(autoDoc);
  await judgeConfig.update("maxScore", 1, global);
  recorded.length = 0;
  await typeInto(autoDoc, "// TODO later\n");
  await sleep(2000);
  console.log(`RESULT auto save of bad code without 67: terminated ${recorded.length > 0}, saved ${fs.readFileSync(autoFile, "utf8").includes("TODO")}`);
  assert.equal(recorded.length, 0, "auto save of non-fatal code terminated");
  await judgeConfig.update("maxScore", undefined, global);
  await filesConfig.update("autoSave", undefined, global);
  await filesConfig.update("autoSaveDelay", undefined, global);
  await judgeConfig.update("instantSixtySeven", undefined, global);

  // Safe mode: typing 67 shows the verdict once and never terminates.
  await judgeConfig.update("action", "messageOnly", global);
  recorded.length = 0;
  mod.recordedVerdictScreens.length = 0;
  const safeFile = path.join(dir, "safe.py");
  fs.writeFileSync(safeFile, "x = 1\n");
  const safeDoc = await vscode.workspace.openTextDocument(safeFile);
  await typeInto(safeDoc, "# 67\n");
  const shown = await waitFor(() => mod.recordedVerdictScreens.length > 0, 3000);
  await typeInto(safeDoc, "# more\n");
  await sleep(1600);
  console.log(`RESULT safe mode: verdict shown ${mod.recordedVerdictScreens.length}x, terminated ${recorded.length > 0}`);
  assert.ok(shown, "safe mode did not show the verdict");
  assert.equal(mod.recordedVerdictScreens.length, 1, "safe mode showed the verdict more than once");
  assert.equal(recorded.length, 0, "safe mode terminated");
  await revert(safeDoc);
  await judgeConfig.update("action", undefined, global);

  // A file that already contains a 67 can be edited and saved; only a new 67 is punished.
  recorded.length = 0;
  const legacyFile = path.join(dir, "legacy.py");
  fs.writeFileSync(legacyFile, "year = 1967\n");
  const legacyDoc = await vscode.workspace.openTextDocument(legacyFile);
  await typeInto(legacyDoc, "x = 1\n");
  await sleep(1600);
  await vscode.window.showTextDocument(legacyDoc);
  await vscode.commands.executeCommand("workbench.action.files.save");
  await sleep(500);
  const legacySaved = fs.readFileSync(legacyFile, "utf8") === "x = 1\nyear = 1967\n";
  console.log(`RESULT file with old 67: edit+save terminated ${recorded.length > 0}, saved ${legacySaved}`);
  assert.equal(recorded.length, 0, "editing a file with an old 67 terminated");
  assert.ok(legacySaved, "the edit of a file with an old 67 was not saved");
  await typeInto(legacyDoc, "y = 67\n");
  const legacyNew = await waitFor(() => recorded.length > 0, 3000);
  console.log(`RESULT file with old 67: new 67 terminated ${legacyNew}`);
  assert.ok(legacyNew, "a new 67 in a file with an old 67 did not terminate");
  await revert(legacyDoc);

  // A file that cannot be read (e.g. a broken remote connection) must never be overwritten with an empty file.
  await judgeConfig.update("instantSixtySeven", false, global);
  recorded.length = 0;
  const lockedFile = path.join(dir, "locked.rs");
  fs.writeFileSync(lockedFile, "fn main() {}\n");
  const lockedDoc = await vscode.workspace.openTextDocument(lockedFile);
  await typeInto(lockedDoc, "// 67\n");
  fs.chmodSync(lockedFile, 0o200); // write-only: reading fails, writing works
  await vscode.window.showTextDocument(lockedDoc);
  await vscode.commands.executeCommand("workbench.action.files.save");
  await sleep(800);
  fs.chmodSync(lockedFile, 0o644);
  const lockedContent = fs.readFileSync(lockedFile, "utf8");
  console.log(`RESULT unreadable file: content length ${lockedContent.length}, terminated ${recorded.length > 0}`);
  assert.ok(lockedContent.includes("fn main"), "an unreadable file was overwritten with an empty file");
  if (lockedDoc.isDirty) await revert(lockedDoc);

  // Typing during the save: if the document changes while Code Judge reads the file, VS Code drops the no-op edit
  // and writes the ass code. Code Judge must then undo it on disk. Timing dependent, so it is tried several times.
  for (let attempt = 0; attempt < 8; attempt++) {
    recorded.length = 0;
    const raceFile = path.join(dir, `race${attempt}.rs`);
    fs.writeFileSync(raceFile, "fn main() {}\n");
    const raceDoc = await vscode.workspace.openTextDocument(raceFile);
    await typeInto(raceDoc, "// 67\n");
    await vscode.window.showTextDocument(raceDoc);
    const saving = vscode.commands.executeCommand("workbench.action.files.save");
    await sleep(attempt); // 0..7 ms: lands while the save participants run
    const edit = new vscode.WorkspaceEdit();
    edit.insert(raceDoc.uri, new vscode.Position(0, 0), "x");
    await vscode.workspace.applyEdit(edit);
    await saving;
    await waitFor(() => recorded.length > 0, 2000);
    await sleep(400);
    const raceDisk = fs.readFileSync(raceFile, "utf8");
    assert.ok(!raceDisk.includes("67"), `typing during the save let the 67 reach the disk (attempt ${attempt})`);
    if (raceDoc.isDirty) await revert(raceDoc);
  }
  console.log("RESULT typing during save: 67 never on disk in 8 attempts");
  await judgeConfig.update("instantSixtySeven", undefined, global);

  // The "Judge This File" command only shows the verdict, it never discards work.
  recorded.length = 0;
  mod.recordedVerdictScreens.length = 0;
  const cmdFile = path.join(dir, "cmd.py");
  fs.writeFileSync(cmdFile, "x = 67\n");
  const cmdDoc = await vscode.workspace.openTextDocument(cmdFile);
  await vscode.window.showTextDocument(cmdDoc);
  await vscode.commands.executeCommand("codeJudge.judge");
  console.log(`RESULT judge command: verdict shown ${mod.recordedVerdictScreens.length}, terminated ${recorded.length > 0}`);
  assert.equal(recorded.length, 0, "the judge command terminated the session");
  assert.equal(mod.recordedVerdictScreens.length, 1, "the judge command did not show the verdict");

  // Notebook cells are not judged (an old 67 in a cell must not end the session on every edit).
  try {
    recorded.length = 0;
    const data = new vscode.NotebookData([new vscode.NotebookCellData(vscode.NotebookCellKind.Code, "year = 1967\n", "python")]);
    const notebook = await vscode.workspace.openNotebookDocument("jupyter-notebook", data);
    await vscode.window.showNotebookDocument(notebook);
    const cell = notebook.cellAt(0).document;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(cell.uri, new vscode.Position(1, 0), "x = 67\n");
    await vscode.workspace.applyEdit(edit);
    await sleep(1600);
    console.log(`RESULT notebook cell with 67: terminated ${recorded.length > 0}`);
    assert.equal(recorded.length, 0, "a notebook cell was judged");
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    console.log(`RESULT notebook cell: skipped (${String(err).slice(0, 80)})`);
  }

  // Errors from a language server: old ones (also when reported late) do not count as "worse", new ones do.
  await judgeConfig.update("instantSixtySeven", false, global);
  recorded.length = 0;
  const tsFile = path.join(dir, "errors.ts");
  const fourErrors = 'export {};\nconst a: number = "x";\nconst b: number = "x";\nconst c: number = "x";\nconst d: number = "x";\n';
  fs.writeFileSync(tsFile, fourErrors);
  const tsDoc = await vscode.workspace.openTextDocument(tsFile);
  await vscode.window.showTextDocument(tsDoc);
  const errorCount = () => vscode.languages.getDiagnostics(tsDoc.uri).filter((x) => x.severity === vscode.DiagnosticSeverity.Error).length;
  const tsReady = await waitFor(() => errorCount() === 4, 30000);
  if (!tsReady) {
    console.log("RESULT TypeScript errors: skipped (no TypeScript diagnostics in the test VS Code)");
  } else {
    await typeInto(tsDoc, "// harmless comment\n");
    await sleep(1500);
    await vscode.window.showTextDocument(tsDoc);
    await vscode.commands.executeCommand("workbench.action.files.save");
    await sleep(800);
    const oldOk = recorded.length === 0 && fs.readFileSync(tsFile, "utf8").startsWith("// harmless");
    console.log(`RESULT file with 4 old errors (${errorCount()} reported): harmless edit saved ${oldOk}`);
    assert.ok(oldOk, "a harmless edit to a file with old errors was punished");
    await typeInto(tsDoc, 'const e: number = "x";\n');
    await waitFor(() => errorCount() === 5, 15000);
    await vscode.window.showTextDocument(tsDoc);
    await vscode.commands.executeCommand("workbench.action.files.save");
    const newErr = await waitFor(() => recorded.length > 0, 3000);
    const diskClean = !fs.readFileSync(tsFile, "utf8").includes("const e");
    console.log(`RESULT file with 4 old errors: a 5th error terminated ${newErr}, not saved ${diskClean}`);
    assert.ok(newErr && diskClean, "a new error in a file over the limit was not punished");
    if (tsDoc.isDirty) await revert(tsDoc);
  }
  // Typing before the language server has reported the old errors (still indexing): they are still old errors.
  recorded.length = 0;
  const lateFile = path.join(dir, "late.ts");
  fs.writeFileSync(lateFile, fourErrors);
  const lateDoc = await vscode.workspace.openTextDocument(lateFile);
  await typeInto(lateDoc, "// typed right away\n");
  const lateErrors = () => vscode.languages.getDiagnostics(lateDoc.uri).filter((x) => x.severity === vscode.DiagnosticSeverity.Error).length;
  if (await waitFor(() => lateErrors() === 4, 30000)) {
    await vscode.window.showTextDocument(lateDoc);
    await vscode.commands.executeCommand("workbench.action.files.save");
    await sleep(800);
    const lateOk = recorded.length === 0 && fs.readFileSync(lateFile, "utf8").startsWith("// typed right away");
    console.log(`RESULT errors reported after typing started: harmless edit saved ${lateOk}`);
    assert.ok(lateOk, "old errors reported late were punished as new");
  }
  if (lateDoc.isDirty) await revert(lateDoc);
  await judgeConfig.update("instantSixtySeven", undefined, global);

  // 67 variants: typing "six seven" ends the session like 67 does.
  recorded.length = 0;
  const variantFile = path.join(dir, "variant.js");
  fs.writeFileSync(variantFile, "const a = 1;\n");
  const variantDoc = await vscode.workspace.openTextDocument(variantFile);
  await typeInto(variantDoc, "// six seven\n");
  const variantHit = await waitFor(() => recorded.length > 0, 3000);
  console.log(`RESULT typing "six seven": terminated ${variantHit}`);
  assert.ok(variantHit, "a typed 67 variant did not terminate");
  await revert(variantDoc);

  // Huge (generated) files are not judged at all.
  recorded.length = 0;
  const bigFile = path.join(dir, "bundle.js");
  fs.writeFileSync(bigFile, "var a = 67;\n" + "var b = 1;\n".repeat(50_000));
  const bigDoc = await vscode.workspace.openTextDocument(bigFile);
  await typeInto(bigDoc, "x");
  await sleep(1600);
  console.log(`RESULT 550 KB file: terminated ${recorded.length > 0}`);
  assert.equal(recorded.length, 0, "a huge file was judged");
  await revert(bigDoc);
}
