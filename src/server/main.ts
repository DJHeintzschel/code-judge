/**
 * Code Judge language server, used by the Zed extension.
 *
 * Zed extensions cannot hook into saving or close the editor, but a language server sees every edit and every save.
 * When the code is ass, the server discards unsaved changes (via workspace/applyEdit), shows the verdict screen in
 * the browser and terminates the editor process that started it.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Diagnostic,
  DiagnosticSeverity,
  InitializeParams,
  InitializeResult,
  MessageType,
  ProposedFeatures,
  TextDocumentSaveReason,
  TextDocumentSyncKind,
  TextDocuments,
  TextEdit,
  createConnection,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { Finding, RULES, Verdict, judgeSource } from "../judge";
import { verdictScreenHtml } from "../screen";
import { resolveLanguage } from "./languageMap";

/** Settings, passed by Zed as `initialization_options` of the `code-judge` language server. */
interface Settings {
  /** When false, only diagnostics are shown and nothing is closed. */
  enabled: boolean;
  /** `quit` terminates the editor, `messageOnly` only shows the verdict. */
  action: "quit" | "messageOnly";
  instantSixtySeven: boolean;
  judgeOnSave: boolean;
  maxScore: number;
  checkComments: boolean;
  maxLineLength: number;
  countdownSeconds: number;
  excludedLanguages: string[];
  /** Open the big "this code is ass" page in the browser. */
  openScreen: boolean;
  /** Optional path of a debug log file. */
  logFile?: string;
}

const DEFAULTS: Settings = {
  enabled: true,
  action: "quit",
  instantSixtySeven: true,
  judgeOnSave: true,
  maxScore: 10,
  checkComments: true,
  maxLineLength: 120,
  countdownSeconds: 4,
  excludedLanguages: [],
  openScreen: true,
};

/** Integration tests: report terminations as notifications instead of opening a browser and killing the editor. */
const DRY_RUN = process.env.CODE_JUDGE_DRY_RUN === "1";
const TYPING_DELAY_MS = 1000;
const DIAGNOSTICS_DELAY_MS = 250;

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

let settings: Settings = { ...DEFAULTS };
let clientSupportsApplyEdit = false;
let terminating = false;

/** Last content known to be on disk and not ass. Used to undo a save the client did not let us intercept. */
const lastGoodDisk = new Map<string, string>();
/** Verdicts of documents whose save was turned into a no-op by willSaveWaitUntil. */
const pendingTermination = new Map<string, Verdict>();
const lastSaveReason = new Map<string, TextDocumentSaveReason>();
const typingTimers = new Map<string, NodeJS.Timeout>();
const diagnosticTimers = new Map<string, NodeJS.Timeout>();

/** Fire-and-forget for messages to the client: a client that rejects one must not crash the server. */
function fire(promise: Thenable<unknown> | Promise<unknown>): void {
  Promise.resolve(promise).catch((err) => log(`client rejected a message: ${String(err)}`));
}

/** Shows an error notification. A plain notification, so it needs no answer from the client. */
function showError(message: string): void {
  fire(connection.sendNotification("window/showMessage", { type: MessageType.Error, message }));
}

process.on("unhandledRejection", (err) => log(`unhandled rejection: ${String(err)}`));
process.on("uncaughtException", (err) => log(`uncaught exception: ${err.stack ?? String(err)}`));

function log(message: string): void {
  const line = `[code-judge] ${message}`;
  connection.console.log(line);
  if (settings.logFile) {
    try {
      appendFileSync(settings.logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Logging must never break the server.
    }
  }
}

function filePath(uri: string): string | undefined {
  return uri.startsWith("file:") ? fileURLToPath(uri) : undefined;
}

function readDisk(uri: string): string | undefined {
  const p = filePath(uri);
  if (!p) return undefined;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

function judge(doc: TextDocument): Verdict | undefined {
  const lang = resolveLanguage(doc.languageId, doc.uri);
  if (!lang || settings.excludedLanguages.includes(lang)) return undefined;
  return judgeSource(doc.getText(), lang, {
    maxScore: settings.maxScore,
    checkComments: settings.checkComments,
    maxLineLength: settings.maxLineLength,
  });
}

function fullRange(doc: TextDocument) {
  return { start: { line: 0, character: 0 }, end: doc.positionAt(doc.getText().length) };
}

function severityOf(finding: Finding): DiagnosticSeverity {
  if (RULES[finding.rule].fatal) return DiagnosticSeverity.Error;
  return RULES[finding.rule].points >= 2 ? DiagnosticSeverity.Warning : DiagnosticSeverity.Information;
}

function publishDiagnostics(doc: TextDocument): void {
  const verdict = judge(doc);
  const diagnostics: Diagnostic[] = [];
  if (verdict) {
    const lines = doc.getText().split("\n");
    for (const f of verdict.findings) {
      const text = lines[f.line] ?? "";
      const col = f.rule === "sixty-seven" ? Math.max(0, text.indexOf("67")) : text.length - text.trimStart().length;
      const end = f.rule === "sixty-seven" ? col + 2 : text.replace(/\r$/, "").length;
      diagnostics.push({
        range: { start: { line: f.line, character: col }, end: { line: f.line, character: Math.max(end, col) } },
        severity: severityOf(f),
        source: "code-judge",
        code: f.rule,
        message: f.message,
      });
    }
    if (verdict.isAss) {
      diagnostics.unshift({
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        severity: DiagnosticSeverity.Error,
        source: "code-judge",
        code: "verdict",
        message: `THIS CODE IS ASS (score ${verdict.score}/${verdict.maxScore}${verdict.fatal ? ", 67 detected" : ""})`,
      });
    }
  }
  fire(connection.sendDiagnostics({ uri: doc.uri, diagnostics }));
}

function scheduleDiagnostics(doc: TextDocument): void {
  clearTimeout(diagnosticTimers.get(doc.uri));
  diagnosticTimers.set(
    doc.uri,
    setTimeout(() => {
      diagnosticTimers.delete(doc.uri);
      const current = documents.get(doc.uri);
      if (current) publishDiagnostics(current);
    }, DIAGNOSTICS_DELAY_MS),
  );
}

function terminates(): boolean {
  return settings.enabled && settings.action === "quit";
}

/** Replaces every document whose buffer differs from the file on disk with the disk content. */
async function discardUnsavedChanges(): Promise<number> {
  if (!clientSupportsApplyEdit) {
    log("client does not support workspace/applyEdit, unsaved changes cannot be discarded");
    return 0;
  }
  let discarded = 0;
  for (const doc of documents.all()) {
    const disk = readDisk(doc.uri);
    if (disk === undefined || disk === doc.getText()) continue;
    try {
      const result = await Promise.race([
        connection.workspace.applyEdit({ label: "Code Judge: discard", edit: { changes: { [doc.uri]: [TextEdit.replace(fullRange(doc), disk)] } } }),
        new Promise<{ applied: false }>((resolve) => setTimeout(() => resolve({ applied: false }), 3000)),
      ]);
      if (result.applied) discarded++;
      log(`discard ${doc.uri}: applied=${result.applied}`);
    } catch (err) {
      log(`discard ${doc.uri} failed: ${String(err)}`);
    }
  }
  return discarded;
}

function openScreen(verdict: Verdict, terminatingSession: boolean): string | undefined {
  if (!settings.openScreen) return undefined;
  const file = join(tmpdir(), `code-judge-${Date.now()}.html`);
  writeFileSync(
    file,
    verdictScreenHtml(verdict, { terminating: terminatingSession, seconds: settings.countdownSeconds, nonce: randomBytes(16).toString("base64") }),
  );
  if (DRY_RUN) return file;
  const opener: [string, string[]] =
    process.platform === "darwin" ? ["open", [file]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", file]] : ["xdg-open", [file]];
  try {
    spawn(opener[0], opener[1], { detached: true, stdio: "ignore" }).unref();
  } catch (err) {
    log(`could not open the screen: ${String(err)}`);
  }
  return file;
}

/** Finds the editor process: the closest ancestor whose name contains "zed", else the direct parent. */
function editorPid(): number {
  if (process.platform === "win32") return process.ppid;
  let pid = process.ppid;
  for (let i = 0; i < 6 && pid > 1; i++) {
    try {
      const [ppid, ...comm] = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/);
      if (/zed/i.test(comm.join(" "))) return pid;
      pid = Number(ppid);
    } catch {
      break;
    }
  }
  return process.ppid;
}

async function terminate(verdict: Verdict, reason: string): Promise<void> {
  if (terminating) return;
  terminating = true;
  log(`terminating (${reason}): score ${verdict.score}/${verdict.maxScore}, fatal ${verdict.fatal}`);
  showError("THIS CODE IS ASS. Session terminated.");
  const discarded = await discardUnsavedChanges();
  const screen = openScreen(verdict, true);
  const pid = editorPid();
  if (DRY_RUN) {
    fire(connection.sendNotification("codeJudge/terminated", { reason, score: verdict.score, fatal: verdict.fatal, discarded, screen, pid }));
    terminating = false;
    return;
  }
  // Give the editor time to persist the discarded buffers before it goes down.
  await new Promise((r) => setTimeout(r, Math.max(1, settings.countdownSeconds) * 1000));
  log(`killing editor process ${pid}`);
  try {
    process.kill(pid, "SIGTERM");
    setTimeout(() => {
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }, 3000);
  } catch (err) {
    log(`could not terminate the editor: ${String(err)}`);
    terminating = false;
  }
}

function showVerdictOnly(verdict: Verdict): void {
  showError(`THIS CODE IS ASS (score ${verdict.score}/${verdict.maxScore}). Session spared: Code Judge is in message-only mode.`);
  openScreen(verdict, false);
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  settings = { ...DEFAULTS, ...((params.initializationOptions as Partial<Settings> | undefined) ?? {}) };
  clientSupportsApplyEdit = params.capabilities.workspace?.applyEdit === true;
  const sync = params.capabilities.textDocument?.synchronization;
  log(
    `initialize from ${params.clientInfo?.name ?? "unknown client"} ${params.clientInfo?.version ?? ""}: ` +
      `applyEdit=${clientSupportsApplyEdit} willSave=${sync?.willSave === true} willSaveWaitUntil=${sync?.willSaveWaitUntil === true} didSave=${sync?.didSave === true}`,
  );
  return {
    capabilities: {
      textDocumentSync: {
        openClose: true,
        change: TextDocumentSyncKind.Incremental,
        willSave: true,
        willSaveWaitUntil: true,
        save: { includeText: false },
      },
    },
    serverInfo: { name: "code-judge", version: "0.1.0" },
  };
});

documents.onDidOpen((e) => {
  const disk = readDisk(e.document.uri);
  if (disk !== undefined) lastGoodDisk.set(e.document.uri, disk);
  log(`open ${e.document.uri} as ${e.document.languageId} -> ${resolveLanguage(e.document.languageId, e.document.uri) ?? "not judged"}`);
});

documents.onDidChangeContent((e) => {
  const doc = e.document;
  scheduleDiagnostics(doc);
  if (terminating || !settings.instantSixtySeven || !terminates()) return;
  clearTimeout(typingTimers.get(doc.uri));
  typingTimers.set(
    doc.uri,
    setTimeout(() => {
      typingTimers.delete(doc.uri);
      const current = documents.get(doc.uri);
      if (!current || terminating) return;
      const disk = readDisk(current.uri);
      // A buffer equal to the file on disk was not typed: it was opened or reloaded (git checkout, npm install).
      if (disk !== undefined && disk === current.getText()) {
        if (!judge(current)?.isAss) lastGoodDisk.set(current.uri, disk);
        return;
      }
      const verdict = judge(current);
      if (verdict?.fatal) void terminate(verdict, "67 typed");
    }, TYPING_DELAY_MS),
  );
});

documents.onDidClose((e) => {
  clearTimeout(typingTimers.get(e.document.uri));
  clearTimeout(diagnosticTimers.get(e.document.uri));
  lastGoodDisk.delete(e.document.uri);
  fire(connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] }));
});

documents.onWillSave((e) => {
  lastSaveReason.set(e.document.uri, e.reason);
});

documents.onWillSaveWaitUntil((e) => {
  lastSaveReason.set(e.document.uri, e.reason);
  if (terminating || !settings.judgeOnSave || e.reason !== TextDocumentSaveReason.Manual) return [];
  const verdict = judge(e.document);
  log(`will save ${e.document.uri}: ${verdict ? `${verdict.score}/${verdict.maxScore}${verdict.isAss ? " ASS" : ""}` : "not judged"}`);
  if (!verdict?.isAss || !terminates()) return [];
  pendingTermination.set(e.document.uri, verdict);
  const disk = readDisk(e.document.uri) ?? "";
  return [TextEdit.replace(fullRange(e.document), disk)];
});

documents.onDidSave((e) => {
  const doc = e.document;
  const reason = lastSaveReason.get(doc.uri);
  lastSaveReason.delete(doc.uri);
  const intercepted = pendingTermination.get(doc.uri);
  if (intercepted) {
    pendingTermination.delete(doc.uri);
    void terminate(intercepted, "save (intercepted)");
    return;
  }
  const verdict = judge(doc);
  log(`did save ${doc.uri}: ${verdict ? `${verdict.score}/${verdict.maxScore}${verdict.isAss ? " ASS" : ""}` : "not judged"}`);
  const autoSave = reason === TextDocumentSaveReason.AfterDelay || reason === TextDocumentSaveReason.FocusOut;
  if (!verdict?.isAss || !settings.judgeOnSave || autoSave || terminating) {
    if (!verdict?.isAss) lastGoodDisk.set(doc.uri, doc.getText());
    return;
  }
  if (!terminates()) {
    showVerdictOnly(verdict);
    return;
  }
  // The client saved without asking us first: put the previous file content back on disk.
  const p = filePath(doc.uri);
  const previous = lastGoodDisk.get(doc.uri);
  if (p && previous !== undefined) {
    try {
      writeFileSync(p, previous);
      log(`restored ${p} to its content before the save`);
    } catch (err) {
      log(`could not restore ${p}: ${String(err)}`);
    }
  }
  void terminate(verdict, "save");
});

documents.listen(connection);
connection.listen();
