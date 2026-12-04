/**
 * Code Judge language server, used by the Zed extension.
 *
 * Zed extensions cannot hook into saving or close the editor, but a language server sees every edit and every save.
 * When the code is ass, the server discards unsaved changes (via workspace/applyEdit), shows the verdict screen in
 * the browser and terminates the editor process that started it.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { Finding, RULES, Verdict, countSixtySeven, isJudgeable, judgeSource, madeWorse, sanitizeOptions } from "../judge";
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
  maxNesting: number;
  maxFunctionLength: number;
  maxParameters: number;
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
  maxNesting: 5,
  maxFunctionLength: 150,
  maxParameters: 5,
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

/** The exact bytes on disk before the latest save. Used to undo a save the client did not let us intercept. */
const lastDisk = new Map<string, Buffer>();
/** Verdicts of documents whose save was turned into a no-op by willSaveWaitUntil. */
const pendingTermination = new Map<string, { verdict: Verdict; since: number }>();
const PENDING_TIMEOUT_MS = 10_000;
/** Documents whose 67 was already shown in message-only mode; cleared once the 67 is gone. */
const verdictShown = new Set<string>();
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

function readDiskBytes(uri: string): Buffer | undefined {
  const p = filePath(uri);
  if (!p) return undefined;
  try {
    return readFileSync(p);
  } catch {
    return undefined;
  }
}

/** Decodes a file only if it is valid UTF-8; other encodings would be damaged by a round trip. */
function decodeUtf8(bytes: Buffer): string | undefined {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
}

/** Validates the initialization options; wrong types or values fall back to the defaults. */
function sanitizeSettings(raw: unknown): Settings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const bool = (key: keyof Settings) => (typeof o[key] === "boolean" ? (o[key] as boolean) : (DEFAULTS[key] as boolean));
  const countdown = o.countdownSeconds;
  return {
    ...DEFAULTS,
    ...sanitizeOptions(o),
    enabled: bool("enabled"),
    action: o.action === "messageOnly" ? "messageOnly" : "quit",
    instantSixtySeven: bool("instantSixtySeven"),
    judgeOnSave: bool("judgeOnSave"),
    openScreen: bool("openScreen"),
    countdownSeconds: typeof countdown === "number" && Number.isFinite(countdown) ? Math.min(30, Math.max(0, countdown)) : DEFAULTS.countdownSeconds,
    excludedLanguages: Array.isArray(o.excludedLanguages) ? o.excludedLanguages.filter((x): x is string => typeof x === "string") : [],
    logFile: typeof o.logFile === "string" ? o.logFile : undefined,
  };
}

function judge(doc: TextDocument): Verdict | undefined {
  return judgeText(doc.getText(), doc);
}

/** Judges a version of a document (the buffer, or the file on disk). */
function judgeText(text: string, doc: TextDocument): Verdict | undefined {
  const lang = resolveLanguage(doc.languageId, doc.uri);
  if (!lang || settings.excludedLanguages.includes(lang)) return undefined;
  if (!isJudgeable(text)) return undefined;
  return judgeSource(text, lang, {
    maxScore: settings.maxScore,
    checkComments: settings.checkComments,
    maxLineLength: settings.maxLineLength,
    maxNesting: settings.maxNesting,
    maxFunctionLength: settings.maxFunctionLength,
    maxParameters: settings.maxParameters,
  });
}

function fullRange(doc: TextDocument) {
  return { start: { line: 0, character: 0 }, end: doc.positionAt(doc.getText().length) };
}

function severityOf(finding: Finding): DiagnosticSeverity {
  if (RULES[finding.rule].fatal) return DiagnosticSeverity.Error;
  return RULES[finding.rule].points * (finding.weight ?? 1) >= 2 ? DiagnosticSeverity.Warning : DiagnosticSeverity.Information;
}

function publishDiagnostics(doc: TextDocument): void {
  const verdict = judge(doc);
  const diagnostics: Diagnostic[] = [];
  if (verdict) {
    const lines = doc.getText().split("\n");
    for (const f of verdict.findings) {
      const text = lines[f.line] ?? "";
      const col = f.column ?? text.length - text.trimStart().length;
      const end = f.length !== undefined ? col + f.length : text.replace(/\r$/, "").length;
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
    const bytes = readDiskBytes(doc.uri);
    const disk = bytes && decodeUtf8(bytes);
    if (bytes && disk === undefined) log(`not discarding ${doc.uri}: the file is not UTF-8`);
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
  let file: string;
  try {
    // A fresh private directory (mode 700, random name) and an exclusive create: on Linux /tmp is shared, and a
    // predictable file name there could be pre-created by another user as a link to one of your files.
    file = join(mkdtempSync(join(tmpdir(), "code-judge-")), "verdict.html");
    writeFileSync(
      file,
      verdictScreenHtml(verdict, { terminating: terminatingSession, seconds: settings.countdownSeconds, nonce: randomBytes(16).toString("base64") }),
      { flag: "wx", mode: 0o600 },
    );
  } catch (err) {
    log(`could not write the screen: ${String(err)}`);
    return undefined;
  }
  if (DRY_RUN) return file;
  // No shell anywhere: `cmd /c start` would interpret characters like & in the path.
  const opener: [string, string[]] =
    process.platform === "darwin" ? ["open", [file]] : process.platform === "win32" ? ["explorer.exe", [file]] : ["xdg-open", [file]];
  try {
    const child = spawn(opener[0], opener[1], { detached: true, stdio: "ignore" });
    child.on("error", (err) => log(`could not open the screen: ${String(err)}`));
    child.unref();
  } catch (err) {
    log(`could not open the screen: ${String(err)}`);
  }
  return file;
}

/** Zed's executable: `zed` (macOS, Windows), `zed-editor` or `zeditor` (Linux packages). */
const EDITOR_NAME = /(^|[\\/])(zed|zed-editor|zeditor)(\.exe)?$/i;

/** Checks right now whether a process is Zed, so a pid that was reused by another program is never killed. */
function isEditorProcess(pid: number): boolean {
  if (pid <= 1 || pid === process.pid) return false;
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
      return EDITOR_NAME.test(out.split(",")[0]?.replace(/"/g, "").trim() ?? "");
    }
    return EDITOR_NAME.test(execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim());
  } catch {
    return false;
  }
}

/**
 * Finds the editor process: the closest ancestor whose executable is Zed.
 *
 * @returns The pid, or `undefined` if no ancestor is Zed. Nothing is ever killed on a guess.
 */
function editorPid(): number | undefined {
  if (process.platform === "win32") {
    try {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${process.ppid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
      const name = out.split(",")[0]?.replace(/"/g, "").trim() ?? "";
      return EDITOR_NAME.test(name) ? process.ppid : undefined;
    } catch {
      return undefined;
    }
  }
  let pid = process.ppid;
  for (let i = 0; i < 6 && pid > 1; i++) {
    try {
      const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
      const match = /^(\d+)\s+(.*)$/.exec(out);
      if (!match) break;
      if (EDITOR_NAME.test(match[2].trim())) return pid;
      pid = Number(match[1]);
    } catch {
      break;
    }
  }
  return undefined;
}

async function terminate(verdict: Verdict, reason: string): Promise<void> {
  if (terminating) return;
  terminating = true;
  log(`terminating (${reason}): score ${verdict.score}/${verdict.maxScore}, fatal ${verdict.fatal}`);
  showError("THIS CODE IS ASS. Session terminated.");
  const discarded = await discardUnsavedChanges();
  const screen = openScreen(verdict, true);
  if (DRY_RUN) {
    const pid = editorPid();
    fire(connection.sendNotification("codeJudge/terminated", { reason, score: verdict.score, fatal: verdict.fatal, discarded, screen, pid }));
    terminating = false;
    return;
  }
  // Give the editor time to persist the discarded buffers before it goes down.
  await new Promise((r) => setTimeout(r, Math.max(1, settings.countdownSeconds) * 1000));
  // Looked up only now: Zed may have quit during the countdown and its pid may belong to another program.
  const pid = editorPid();
  if (pid === undefined || !isEditorProcess(pid)) {
    log("Zed process not found, not terminating anything");
    showError("THIS CODE IS ASS. Code Judge could not find the Zed process, so the session survives. This time.");
    terminating = false;
    return;
  }
  log(`killing editor process ${pid}`);
  try {
    process.kill(pid, "SIGTERM");
    setTimeout(() => {
      // Only if it is still Zed: after a clean exit the pid may already belong to another program.
      if (!isEditorProcess(pid)) return;
      try {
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

/** Message-only mode: show the verdict without closing anything, at most once per document until it is fixed. */
function showVerdictOnly(verdict: Verdict, uri: string): void {
  if (verdictShown.has(uri)) return;
  verdictShown.add(uri);
  if (DRY_RUN) fire(connection.sendNotification("codeJudge/verdictShown", { uri, score: verdict.score }));
  showError(`THIS CODE IS ASS (score ${verdict.score}/${verdict.maxScore}). Session spared: Code Judge is in message-only mode.`);
  openScreen(verdict, false);
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  settings = sanitizeSettings(params.initializationOptions);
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
    serverInfo: { name: "code-judge", version: "0.1.1" },
  };
});

documents.onDidOpen((e) => {
  const bytes = readDiskBytes(e.document.uri);
  if (bytes !== undefined) lastDisk.set(e.document.uri, bytes);
  log(`open ${e.document.uri} as ${e.document.languageId} -> ${resolveLanguage(e.document.languageId, e.document.uri) ?? "not judged"}`);
});

documents.onDidChangeContent((e) => {
  const doc = e.document;
  scheduleDiagnostics(doc);
  if (terminating) return;
  // Always runs, also with instantSixtySeven off: it keeps track of the file on disk for restoring after a save.
  clearTimeout(typingTimers.get(doc.uri));
  typingTimers.set(
    doc.uri,
    setTimeout(() => {
      typingTimers.delete(doc.uri);
      const current = documents.get(doc.uri);
      if (!current || terminating) return;
      const verdict = judge(current);
      if (!verdict) return; // Not judged (language, size): nothing to track either.
      // The latest disk state before any save, used to undo an ass save. Also picks up changes from outside
      // (git pull) while the buffer is unsaved. If the file cannot be read, the last known state is kept.
      const bytes = readDiskBytes(current.uri);
      if (bytes !== undefined) lastDisk.set(current.uri, bytes);
      const known = bytes ?? lastDisk.get(current.uri);
      const disk = known?.toString("utf8") ?? "";
      // Only a new 67 counts: a 67 that is already in the file on disk must not block editing the file.
      const newSixtySeven = countSixtySeven(current.getText()) > countSixtySeven(disk);
      if (!newSixtySeven) verdictShown.delete(current.uri);
      // A buffer equal to the file on disk was not typed: it was opened or reloaded (git checkout, npm install).
      if (known !== undefined && disk === current.getText()) return;
      if (!newSixtySeven || !settings.instantSixtySeven) return;
      if (terminates()) void terminate(verdict, "67 typed");
      else showVerdictOnly(verdict, current.uri);
    }, TYPING_DELAY_MS),
  );
});

documents.onDidClose((e) => {
  clearTimeout(typingTimers.get(e.document.uri));
  clearTimeout(diagnosticTimers.get(e.document.uri));
  lastDisk.delete(e.document.uri);
  verdictShown.delete(e.document.uri);
  fire(connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] }));
});

documents.onWillSave((e) => {
  lastSaveReason.set(e.document.uri, e.reason);
});

documents.onWillSaveWaitUntil((e) => {
  lastSaveReason.set(e.document.uri, e.reason);
  pendingTermination.delete(e.document.uri);
  if (terminating || !settings.judgeOnSave || e.reason !== TextDocumentSaveReason.Manual) return [];
  const verdict = judge(e.document);
  log(`will save ${e.document.uri}: ${verdict ? `${verdict.score}/${verdict.maxScore}${verdict.isAss ? " ASS" : ""}` : "not judged"}`);
  if (!verdict?.isAss || !terminates()) return [];
  const bytes = readDiskBytes(e.document.uri);
  const disk = bytes === undefined ? "" : decodeUtf8(bytes);
  if (disk === undefined) return []; // Not UTF-8: restored after the save instead, byte for byte.
  const text = e.document.getText();
  if (!madeWorse({ text: disk, verdict: judgeText(disk, e.document) }, { text, verdict })) return [];
  pendingTermination.set(e.document.uri, { verdict, since: Date.now() });
  return [TextEdit.replace(fullRange(e.document), disk)];
});

documents.onDidSave((e) => {
  const doc = e.document;
  const reason = lastSaveReason.get(doc.uri);
  lastSaveReason.delete(doc.uri);
  const intercepted = pendingTermination.get(doc.uri);
  pendingTermination.delete(doc.uri);
  if (intercepted && Date.now() - intercepted.since < PENDING_TIMEOUT_MS) {
    void terminate(intercepted.verdict, "save (intercepted)");
    return;
  }
  const verdict = judge(doc);
  log(`did save ${doc.uri}: ${verdict ? `${verdict.score}/${verdict.maxScore}${verdict.isAss ? " ASS" : ""}` : "not judged"}`);
  const autoSave = reason === TextDocumentSaveReason.AfterDelay || reason === TextDocumentSaveReason.FocusOut;
  // Compare with the bytes that were on disk before this save: only making the code worse is punished.
  const previousText = lastDisk.get(doc.uri)?.toString("utf8") ?? "";
  const text = doc.getText();
  const worse = verdict !== undefined && madeWorse({ text: previousText, verdict: judgeText(previousText, doc) }, { text, verdict });
  const newSixtySeven = countSixtySeven(text) > countSixtySeven(previousText);
  const judged = verdict?.isAss === true && worse && settings.judgeOnSave && !terminating && (!autoSave || newSixtySeven);
  if (!judged) {
    const bytes = readDiskBytes(doc.uri);
    if (bytes !== undefined) lastDisk.set(doc.uri, bytes);
    if (!verdict?.isAss) verdictShown.delete(doc.uri);
    return;
  }
  if (!terminates()) {
    showVerdictOnly(verdict, doc.uri);
    return;
  }
  // The client saved without asking us first: put the exact previous bytes back on disk.
  const p = filePath(doc.uri);
  const previous = lastDisk.get(doc.uri);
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
