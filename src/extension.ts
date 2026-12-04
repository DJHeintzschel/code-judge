import * as vscode from "vscode";
import { DiagnosticInfo, Verdict, changedLines, countSixtySeven, formatFinding, isJudgeable, judgeSource, madeWorse, sanitizeOptions } from "./judge";
import { randomBytes } from "node:crypto";
import { isSupported } from "./languages";
import { verdictScreenHtml } from "./screen";

type Action = "quit" | "closeWindow" | "messageOnly";

interface Config {
  enabled: boolean;
  action: Action;
  judgeOnSave: boolean;
  instantSixtySeven: boolean;
  countdownSeconds: number;
  maxScore: number;
  checkComments: boolean;
  useDiagnostics: boolean;
  maxLineLength: number;
  maxNesting: number;
  maxFunctionLength: number;
  maxParameters: number;
  excludedLanguages: string[];
}

let statusItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;
let statusTimer: NodeJS.Timeout | undefined;
let terminating = false;
/** Per-document debounce timers for judging while typing. */
const typingTimers = new Map<string, NodeJS.Timeout>();
const TYPING_DELAY_MS = 1000;
/** Set by integration tests: record terminations instead of showing the dialog and quitting. */
const DRY_RUN = process.env.CODE_JUDGE_DRY_RUN === "1";
/** Terminations recorded in dry-run mode. */
export const recordedTerminations: Array<{ verdict: Verdict; screenShown: boolean }> = [];
/** Verdict screens shown in message-only mode, recorded in dry-run mode. */
export const recordedVerdictScreens: string[] = [];
/** Documents whose 67 was already shown in message-only mode; cleared once the 67 is gone. */
const verdictShown = new Set<string>();
/** Content of untitled documents when they were opened (an extension may create them with content). */
const untitledBaseline = new Map<string, string>();

function log(message: string): void {
  output?.appendLine(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
  if (DRY_RUN) console.log(`[code-judge] ${message}`);
}

/** Verdicts of documents whose save was turned into a no-op; the session ends once the save completes. */
const pendingTermination = new Map<string, { verdict: Verdict; since: number; restore: string }>();
/** Only real files and unsaved new files are judged, not notebook cells, chat code blocks, diff views or settings. */
const JUDGED_SCHEMES = new Set(["file", "untitled", "vscode-remote"]);
/** A save that did not complete within this time (failed, cancelled) must not trigger a later termination. */
const PENDING_TIMEOUT_MS = 10_000;
const ACTIONS: readonly Action[] = ["quit", "closeWindow", "messageOnly"];

/** Reads the settings and replaces invalid values (wrong types, out of range) with defaults. */
function readConfig(): Config {
  const c = vscode.workspace.getConfiguration("codeJudge");
  const bool = (key: string, fallback: boolean) => {
    const v = c.get<unknown>(key);
    return typeof v === "boolean" ? v : fallback;
  };
  const action = c.get<unknown>("action");
  const countdown = c.get<unknown>("countdownSeconds");
  const excluded = c.get<unknown>("excludedLanguages");
  const judge = sanitizeOptions({
    maxScore: c.get("maxScore"),
    maxLineLength: c.get("maxLineLength"),
    maxNesting: c.get("maxNesting"),
    maxFunctionLength: c.get("maxFunctionLength"),
    maxParameters: c.get("maxParameters"),
    checkComments: c.get("checkComments"),
  });
  return {
    enabled: bool("enabled", true),
    action: ACTIONS.includes(action as Action) ? (action as Action) : "quit",
    judgeOnSave: bool("judgeOnSave", true),
    instantSixtySeven: bool("instantSixtySeven", true),
    countdownSeconds: typeof countdown === "number" && Number.isFinite(countdown) ? Math.min(30, Math.max(0, countdown)) : 4,
    useDiagnostics: bool("useDiagnostics", true),
    excludedLanguages: Array.isArray(excluded) ? excluded.filter((x): x is string => typeof x === "string") : [],
    ...judge,
  };
}

/** The effective action; a disabled extension only shows messages. */
function effectiveAction(cfg: Config): Action {
  return cfg.enabled ? cfg.action : "messageOnly";
}

function collectDiagnostics(doc: vscode.TextDocument): DiagnosticInfo[] {
  return vscode.languages
    .getDiagnostics(doc.uri)
    .filter((d) => d.severity === vscode.DiagnosticSeverity.Error || d.severity === vscode.DiagnosticSeverity.Warning)
    .map((d) => ({
      severity: d.severity === vscode.DiagnosticSeverity.Error ? ("error" as const) : ("warning" as const),
      line: d.range.start.line,
      message: d.message,
      source: d.source,
    }));
}

function evaluate(doc: vscode.TextDocument): Verdict | undefined {
  return judgeText(doc.getText(), doc, collectDiagnostics(doc));
}

/** Judges a version of a document (the buffer, or the file on disk) with the given diagnostics. */
function judgeText(text: string, doc: vscode.TextDocument, diagnostics: DiagnosticInfo[]): Verdict | undefined {
  const cfg = readConfig();
  if (!JUDGED_SCHEMES.has(doc.uri.scheme)) return undefined;
  if (!isSupported(doc.languageId) || cfg.excludedLanguages.includes(doc.languageId)) return undefined;
  if (!isJudgeable(text)) return undefined;
  return judgeSource(text, doc.languageId, {
    maxScore: cfg.maxScore,
    checkComments: cfg.checkComments,
    maxLineLength: cfg.maxLineLength,
    maxNesting: cfg.maxNesting,
    maxFunctionLength: cfg.maxFunctionLength,
    maxParameters: cfg.maxParameters,
    diagnostics: cfg.useDiagnostics ? diagnostics : [],
  });
}

function onOpen(doc: vscode.TextDocument): void {
  if (doc.uri.scheme === "untitled") untitledBaseline.set(doc.uri.toString(), doc.getText());
}

function summary(verdict: Verdict, limit = 8): string {
  const lines = [`Score: ${verdict.score}/${verdict.maxScore}${verdict.fatal ? " (fatal)" : ""}`, ""];
  lines.push(...verdict.findings.slice(0, limit).map(formatFinding));
  if (verdict.findings.length > limit) lines.push(`... and ${verdict.findings.length - limit} more`);
  return lines.join("\n");
}

/**
 * Reverts every unsaved document and notebook so that quitting neither prompts nor backs up the changes.
 * A document that cannot be reverted is skipped; VS Code's hot exit then keeps it, nothing is lost by accident.
 */
async function discardAllChanges(): Promise<void> {
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isDirty || doc.uri.scheme === "vscode-notebook-cell") continue;
    try {
      await vscode.window.showTextDocument(doc, { preview: false });
      await vscode.commands.executeCommand("workbench.action.files.revert");
    } catch (err) {
      log(`could not discard ${doc.uri.toString()}: ${String(err)}`);
    }
  }
  for (const notebook of vscode.workspace.notebookDocuments) {
    if (!notebook.isDirty) continue;
    try {
      await vscode.window.showNotebookDocument(notebook, { preview: false });
      await vscode.commands.executeCommand("workbench.action.files.revert");
    } catch (err) {
      log(`could not discard notebook ${notebook.uri.toString()}: ${String(err)}`);
    }
  }
}

async function terminate(verdict: Verdict): Promise<void> {
  if (terminating) return;
  terminating = true;
  log(`terminating (score ${verdict.score}/${verdict.maxScore}, fatal: ${verdict.fatal})`);
  try {
    if (DRY_RUN) {
      const panel = await showScreen(verdict, { terminating: true, seconds: 0 });
      recordedTerminations.push({ verdict, screenShown: panel.visible });
      panel.dispose();
      return;
    }
    await discardAllChanges();
    try {
      await showScreen(verdict, { terminating: true, seconds: readConfig().countdownSeconds });
    } catch (err) {
      // The changes are already discarded: quit anyway, the verdict is in the log.
      log(`could not show the verdict screen: ${String(err)}`);
    }
    if (effectiveAction(readConfig()) === "messageOnly") return; // Disarmed during the countdown.
    const action = effectiveAction(readConfig());
    await vscode.commands.executeCommand(action === "closeWindow" ? "workbench.action.closeWindow" : "workbench.action.quit");
  } finally {
    terminating = false;
  }
}

/**
 * Opens the verdict page in a webview in the active editor group.
 *
 * It deliberately does not close tabs, the sidebar or the panel: VS Code would remember that layout for the next
 * session. Resolves after the countdown, or early if the page is closed.
 */
async function showScreen(verdict: Verdict, options: { terminating: boolean; seconds: number }): Promise<vscode.WebviewPanel> {
  const panel = vscode.window.createWebviewPanel(
    "codeJudge.verdict",
    options.terminating ? "SESSION TERMINATED" : "Code Judge",
    vscode.ViewColumn.Active,
    { enableScripts: true },
  );
  panel.webview.html = verdictScreenHtml(verdict, {
    terminating: options.terminating,
    seconds: options.seconds,
    nonce: randomBytes(16).toString("base64"),
  });
  if (options.seconds > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, options.seconds * 1000);
      panel.onDidDispose(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return panel;
}

async function showVerdictOnly(verdict: Verdict, doc?: vscode.TextDocument): Promise<void> {
  if (DRY_RUN) recordedVerdictScreens.push(doc?.uri.toString() ?? "");
  const panel = await showScreen(verdict, { terminating: false, seconds: 0 });
  if (DRY_RUN) panel.dispose();
}

/**
 * Reads a file in the encoding VS Code uses for it, so restoring it never changes non-ASCII characters.
 *
 * @returns The content, `""` for a file that does not exist yet (or an untitled document), and `undefined` if the
 *   content cannot be known (read error, e.g. a broken remote connection). Callers must then do nothing.
 */
async function contentsOnDisk(uri: vscode.Uri): Promise<string | undefined> {
  if (uri.scheme === "untitled") return untitledBaseline.get(uri.toString()) ?? "";
  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(uri);
  } catch (err) {
    if (err instanceof vscode.FileSystemError && err.code === "FileNotFound") return "";
    log(`could not read ${uri.toString()}: ${String(err)}`);
    return undefined;
  }
  try {
    return await vscode.workspace.decode(bytes, { uri });
  } catch (err) {
    log(`could not decode ${uri.toString()}: ${String(err)}`);
    return undefined;
  }
}

function onWillSave(e: vscode.TextDocumentWillSaveEvent): void {
  const doc = e.document;
  const key = doc.uri.toString();
  pendingTermination.delete(key);
  if (terminating) return;
  const cfg = readConfig();
  if (!cfg.judgeOnSave) return;
  const verdict = evaluate(doc);
  log(`will save ${vscode.workspace.asRelativePath(doc.uri)} (reason ${e.reason}): ${verdict ? `${verdict.score}/${verdict.maxScore}${verdict.isAss ? " ASS" : ""}` : "not judged"}`);
  if (!verdict?.isAss) return;
  const manual = e.reason === vscode.TextDocumentSaveReason.Manual;
  const text = doc.getText();
  const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(text.length));
  e.waitUntil(
    (async () => {
      const disk = await contentsOnDisk(doc.uri);
      // Could not read the file safely: let this save through instead of risking a broken file.
      if (disk === undefined) return [];
      // Errors on lines the user did not touch were already there (also when a language server reports them late,
      // e.g. while still indexing): they count for both versions. Errors on added or edited lines are new.
      const changed = changedLines(disk, text);
      const current = collectDiagnostics(doc);
      const before = { text: disk, verdict: judgeText(disk, doc, current.filter((d) => !changed.has(d.line))) };
      if (!madeWorse(before, { text, verdict })) {
        log("not worse than the version on disk, saving");
        return [];
      }
      // Auto save only counts for a new 67: the score of half-typed code is often only briefly bad.
      if (!manual && countSixtySeven(text) <= countSixtySeven(disk)) return [];
      if (effectiveAction(readConfig()) === "messageOnly") {
        if (manual) void showVerdictOnly(verdict, doc);
        return [];
      }
      // Replace the buffer with what is on disk, so the save writes nothing new.
      pendingTermination.set(key, { verdict, since: Date.now(), restore: disk });
      return [vscode.TextEdit.replace(fullRange, disk)];
    })(),
  );
}

async function onDidSave(doc: vscode.TextDocument): Promise<void> {
  const key = doc.uri.toString();
  const pending = pendingTermination.get(key);
  pendingTermination.delete(key);
  const fresh = pending !== undefined && Date.now() - pending.since < PENDING_TIMEOUT_MS;
  log(`did save ${vscode.workspace.asRelativePath(doc.uri)} (pending termination: ${fresh})`);
  if (!fresh) return;
  if (doc.getText() !== pending.restore) {
    // VS Code did not apply our edit (the document changed during the save), so the ass code was written: undo it.
    try {
      await vscode.workspace.fs.writeFile(doc.uri, await vscode.workspace.encode(pending.restore, { uri: doc.uri }));
      log("the save could not be turned into a no-op, restored the previous content on disk");
    } catch (err) {
      log(`could not restore ${key}: ${String(err)}`);
    }
  }
  void terminate(pending.verdict);
}

/** Ends the session as soon as a 67 shows up, without waiting for a save. */
function onDidChange(e: vscode.TextDocumentChangeEvent): void {
  const doc = e.document;
  if (doc === vscode.window.activeTextEditor?.document) scheduleStatusUpdate();
  const cfg = readConfig();
  if (terminating || e.contentChanges.length === 0 || !cfg.instantSixtySeven || !isSupported(doc.languageId)) return;
  const key = doc.uri.toString();
  clearTimeout(typingTimers.get(key));
  typingTimers.set(
    key,
    setTimeout(async () => {
      typingTimers.delete(key);
      // Only react to typing. Reloads from disk (git checkout, npm install) leave the document clean.
      // Checked here and not in the event: on the first edit of a clean file the event fires before isDirty is set.
      if (!doc.isDirty || terminating) return;
      const verdict = evaluate(doc);
      // Only a new 67 counts: a 67 that is already in the file on disk must not block editing the file.
      const disk = verdict?.fatal ? await contentsOnDisk(doc.uri) : undefined;
      const newSixtySeven = disk !== undefined && countSixtySeven(doc.getText()) > countSixtySeven(disk);
      log(`typing check ${vscode.workspace.asRelativePath(doc.uri)} (${doc.languageId}): ${verdict ? `${verdict.score}/${verdict.maxScore}${newSixtySeven ? " new 67" : ""}` : "not judged"}`);
      if (!verdict || !newSixtySeven || !doc.isDirty || terminating) {
        verdictShown.delete(key);
        return;
      }
      if (effectiveAction(readConfig()) !== "messageOnly") {
        void terminate(verdict);
      } else if (!verdictShown.has(key)) {
        // Safe mode: show the verdict once, not on every keystroke.
        verdictShown.add(key);
        void showVerdictOnly(verdict, doc);
      }
    }, TYPING_DELAY_MS),
  );
}

async function judgeActiveFile(): Promise<void> {
  const doc = vscode.window.activeTextEditor?.document;
  const verdict = doc && evaluate(doc);
  if (!verdict) {
    void vscode.window.showInformationMessage("Code Judge: this language is not supported (or excluded in codeJudge.excludedLanguages).");
    return;
  }
  if (!verdict.isAss) {
    void vscode.window.showInformationMessage(`Code Judge: ${verdict.score}/${verdict.maxScore}. Not ass. Yet.`);
    return;
  }
  // A command someone runs out of curiosity must never discard their work: only show the verdict.
  await showVerdictOnly(verdict);
}

function reportActiveFile(): void {
  const doc = vscode.window.activeTextEditor?.document;
  const verdict = doc && evaluate(doc);
  output.clear();
  if (!doc || !verdict) {
    output.appendLine("Open a file in a supported language to get a report.");
  } else {
    output.appendLine(`Code Judge report for ${vscode.workspace.asRelativePath(doc.uri)}`);
    output.appendLine(`Verdict: ${verdict.isAss ? "ASS" : "not ass"}`);
    output.appendLine(summary(verdict, Infinity));
    output.appendLine("");
    output.appendLine("Points per rule:");
    for (const t of verdict.totals) output.appendLine(`  ${t.rule}: ${t.count}x -> ${t.points} points`);
  }
  output.show(true);
}

function updateStatus(): void {
  const doc = vscode.window.activeTextEditor?.document;
  const verdict = doc && evaluate(doc);
  if (!verdict) {
    statusItem.hide();
    return;
  }
  if (verdict.isAss) {
    statusItem.text = "$(flame) ASS";
    statusItem.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  } else {
    statusItem.text = `$(law) ${verdict.score}/${verdict.maxScore}`;
    statusItem.backgroundColor =
      verdict.score >= verdict.maxScore * 0.7 ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
  }
  const hint = verdict.isAss ? "\nOnly changes that make it worse (a new 67, a higher score) are punished." : "";
  statusItem.tooltip = `Code Judge\n${summary(verdict, 5)}\n${hint}\nClick for the full report.`;
  statusItem.show();
}

function scheduleStatusUpdate(): void {
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(updateStatus, 300);
}

/**
 * Activates the extension.
 *
 * @param context - The extension context provided by VS Code.
 */
export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("Code Judge");
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = "codeJudge.report";
  context.subscriptions.push(
    output,
    statusItem,
    vscode.commands.registerCommand("codeJudge.judge", judgeActiveFile),
    vscode.commands.registerCommand("codeJudge.report", reportActiveFile),
    vscode.workspace.onWillSaveTextDocument(onWillSave),
    vscode.workspace.onDidSaveTextDocument((doc) => void onDidSave(doc)),
    vscode.window.onDidChangeActiveTextEditor(scheduleStatusUpdate),
    vscode.workspace.onDidChangeTextDocument(onDidChange),
    vscode.languages.onDidChangeDiagnostics(scheduleStatusUpdate),
    vscode.workspace.onDidOpenTextDocument(onOpen),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      untitledBaseline.delete(doc.uri.toString());
      verdictShown.delete(doc.uri.toString());
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("codeJudge")) scheduleStatusUpdate();
    }),
  );
  for (const doc of vscode.workspace.textDocuments) onOpen(doc);
  updateStatus();
}

/** Deactivates the extension. */
export function deactivate(): void {
  if (statusTimer) clearTimeout(statusTimer);
  for (const timer of typingTimers.values()) clearTimeout(timer);
}
