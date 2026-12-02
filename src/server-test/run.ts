/**
 * End-to-end tests for the language server: spawns the bundled server like Zed does and talks LSP over stdio.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { StreamMessageReader, StreamMessageWriter, createMessageConnection } from "vscode-jsonrpc/node";

const SERVER = join(__dirname, "..", "..", "zed", "server", "code-judge-server.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Terminated {
  reason: string;
  discarded: number;
  pid: number;
  screen?: string;
}

class Client {
  readonly diagnostics = new Map<string, Array<{ code: string; severity: number; message: string }>>();
  readonly terminated: Terminated[] = [];
  readonly appliedEdits: string[] = [];
  private readonly texts = new Map<string, { text: string; version: number }>();
  private readonly conn;
  private readonly proc;

  constructor(options: Record<string, unknown> = {}) {
    this.proc = spawn(process.execPath, [SERVER, "--stdio"], { env: { ...process.env, CODE_JUDGE_DRY_RUN: "1" } });
    this.conn = createMessageConnection(new StreamMessageReader(this.proc.stdout), new StreamMessageWriter(this.proc.stdin));
    this.conn.onNotification("textDocument/publishDiagnostics", (p: { uri: string; diagnostics: [] }) => this.diagnostics.set(p.uri, p.diagnostics));
    this.conn.onNotification("codeJudge/terminated", (p: Terminated) => this.terminated.push(p));
    this.conn.onNotification("window/logMessage", () => undefined);
    this.conn.onNotification("window/showMessage", () => undefined);
    this.conn.onRequest("workspace/applyEdit", (p: { edit: { changes: Record<string, Array<{ newText: string }>> } }) => {
      for (const [uri, edits] of Object.entries(p.edit.changes)) {
        this.appliedEdits.push(uri);
        void this.change(uri, edits[0].newText);
      }
      return { applied: true };
    });
    this.conn.listen();
    this.options = options;
  }

  private options: Record<string, unknown>;

  async init(capabilities: { willSaveWaitUntil?: boolean; applyEdit?: boolean } = {}): Promise<void> {
    await this.conn.sendRequest("initialize", {
      processId: process.pid,
      rootUri: null,
      clientInfo: { name: "test-client" },
      initializationOptions: this.options,
      capabilities: {
        workspace: { applyEdit: capabilities.applyEdit ?? true },
        textDocument: { synchronization: { willSave: true, willSaveWaitUntil: capabilities.willSaveWaitUntil ?? true, didSave: true } },
      },
    });
    await this.conn.sendNotification("initialized", {});
  }

  async open(path: string, languageId: string, text: string): Promise<string> {
    writeFileSync(path, text);
    const uri = pathToFileURL(path).toString();
    this.texts.set(uri, { text, version: 1 });
    await this.conn.sendNotification("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
    // Like a real editor: the server reads the file on open, long before the user saves.
    await sleep(150);
    return uri;
  }

  async change(uri: string, text: string): Promise<void> {
    const doc = this.texts.get(uri)!;
    doc.text = text;
    doc.version++;
    await this.conn.sendNotification("textDocument/didChange", { textDocument: { uri, version: doc.version }, contentChanges: [{ text }] });
  }

  text(uri: string): string {
    return this.texts.get(uri)!.text;
  }

  /** Saves like an editor: willSaveWaitUntil (if supported), apply the returned edits, write to disk, didSave. */
  async save(uri: string, path: string, useWaitUntil: boolean): Promise<void> {
    if (useWaitUntil) {
      const edits = await this.conn.sendRequest<Array<{ newText: string }> | null>("textDocument/willSaveWaitUntil", { textDocument: { uri }, reason: 1 });
      if (edits && edits.length > 0) await this.change(uri, edits[0].newText);
    }
    writeFileSync(path, this.text(uri));
    await this.conn.sendNotification("textDocument/didSave", { textDocument: { uri } });
  }

  async waitFor(check: () => boolean, ms = 4000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (check()) return true;
      await sleep(50);
    }
    return check();
  }

  dispose(): void {
    this.conn.dispose();
    this.proc.kill();
  }
}

const results: Array<[string, boolean, string?]> = [];
async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push([name, true]);
  } catch (err) {
    results.push([name, false, err instanceof Error ? err.message : String(err)]);
  }
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "code-judge-server-"));
  const clean = "/// Entry point.\nfn main() {\n    println!(\"hi\");\n}\n";

  await scenario("clean file: no diagnostics, no termination", async () => {
    const c = new Client();
    await c.init();
    const uri = await c.open(join(dir, "a.rs"), "rust", clean);
    await c.change(uri, clean + "// fine\n");
    await sleep(1600);
    assert.deepEqual(c.diagnostics.get(uri), []);
    assert.equal(c.terminated.length, 0);
    c.dispose();
  });

  await scenario("typing 67: diagnostics, unsaved change discarded, terminated, file untouched", async () => {
    const c = new Client();
    await c.init();
    const path = join(dir, "b.rs");
    const uri = await c.open(path, "rust", clean);
    await c.change(uri, clean.replace("hi", "hi 67"));
    assert.ok(await c.waitFor(() => c.terminated.length > 0), "not terminated");
    const diags = c.diagnostics.get(uri) ?? [];
    assert.ok(diags.some((d) => d.code === "sixty-seven" && d.severity === 1), JSON.stringify(diags));
    assert.equal(c.terminated[0].reason, "67 typed");
    assert.equal(c.terminated[0].discarded, 1);
    assert.equal(c.text(uri), clean, "buffer was not reset to the disk content");
    assert.equal(readFileSync(path, "utf8"), clean);
    assert.ok(c.terminated[0].screen && readFileSync(c.terminated[0].screen, "utf8").includes("is ass"), "no screen written");
    c.dispose();
  });

  await scenario("save with willSaveWaitUntil: save becomes a no-op, then terminated", async () => {
    const c = new Client({ instantSixtySeven: false });
    await c.init();
    const path = join(dir, "c.rs");
    const uri = await c.open(path, "rust", clean);
    await c.change(uri, clean + "// 67\n");
    await c.save(uri, path, true);
    assert.ok(await c.waitFor(() => c.terminated.length > 0), "not terminated");
    assert.equal(c.terminated[0].reason, "save (intercepted)");
    assert.equal(readFileSync(path, "utf8"), clean, "67 reached the disk");
    c.dispose();
  });

  await scenario("save without willSaveWaitUntil: file is restored afterwards, then terminated", async () => {
    const c = new Client({ instantSixtySeven: false });
    await c.init({ willSaveWaitUntil: false });
    const path = join(dir, "d.rs");
    const uri = await c.open(path, "rust", clean);
    await c.change(uri, clean + "// 67\n");
    await c.save(uri, path, false);
    assert.ok(await c.waitFor(() => c.terminated.length > 0), "not terminated");
    assert.equal(c.terminated[0].reason, "save");
    assert.equal(readFileSync(path, "utf8"), clean, "file was not restored");
    c.dispose();
  });

  await scenario("score-based ass on save (no 67)", async () => {
    const c = new Client({ maxScore: 3 });
    await c.init();
    const path = join(dir, "e.py");
    const uri = await c.open(path, "python", "x = 1\n");
    await c.change(uri, "x = 1\n# TODO a\n# TODO b\n# idk\n");
    await sleep(1300);
    assert.equal(c.terminated.length, 0, "terminated while typing without 67");
    await c.save(uri, path, true);
    assert.ok(await c.waitFor(() => c.terminated.length > 0), "not terminated on save");
    assert.equal(readFileSync(path, "utf8"), "x = 1\n");
    c.dispose();
  });

  await scenario("external change with 67 (git checkout) does not terminate", async () => {
    const c = new Client();
    await c.init();
    const path = join(dir, "f.ts");
    const uri = await c.open(path, "TypeScript", "const a = 1;\n");
    writeFileSync(path, "const a = 67;\n");
    await c.change(uri, "const a = 67;\n");
    await sleep(1600);
    assert.equal(c.terminated.length, 0);
    assert.ok((c.diagnostics.get(uri) ?? []).some((d) => d.code === "sixty-seven"), "no diagnostic for 67");
    c.dispose();
  });

  await scenario("Zed language names and unknown names resolve via file extension", async () => {
    const c = new Client({ action: "messageOnly" });
    await c.init();
    const cases: Array<[string, string, string]> = [
      ["g.sh", "Shell Script", "# 67\necho hi\n"],
      ["h.tsx", "TSX", "// 67\nconst a = 1;\n"],
      ["i.cpp", "C++", "// 67\nint x;\n"],
      ["j.ex", "Some Unknown Name", "# 67\nIO.puts 1\n"],
      ["Dockerfile", "Dockerfile", "# 67\nFROM node\n"],
    ];
    const uris: string[] = [];
    for (const [file, lang, text] of cases) uris.push(await c.open(join(dir, file), lang, text));
    for (const [k, uri] of uris.entries()) await c.change(uri, cases[k][2] + "\n");
    await sleep(600);
    for (const [k, uri] of uris.entries()) {
      assert.ok((c.diagnostics.get(uri) ?? []).some((d) => d.code === "sixty-seven"), `${cases[k][0]} (${cases[k][1]}) not judged`);
    }
    assert.equal(c.terminated.length, 0, "messageOnly must not terminate");
    c.dispose();
  });

  await scenario("editor pid is found (falls back to the parent process)", async () => {
    const c = new Client();
    await c.init();
    const uri = await c.open(join(dir, "k.rs"), "rust", clean);
    await c.change(uri, clean + "// 67\n");
    assert.ok(await c.waitFor(() => c.terminated.length > 0));
    assert.equal(c.terminated[0].pid, process.pid);
    c.dispose();
  });

  for (const [name, ok, err] of results) console.log(`${ok ? "PASS" : "FAIL"} ${name}${err ? `\n     ${err}` : ""}`);
  const failed = results.filter((r) => !r[1]).length;
  console.log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

void main();
