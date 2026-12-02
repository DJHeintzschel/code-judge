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
      await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand("workbench.action.files.revert");
    }
  }
}
