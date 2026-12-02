import * as vscode from "vscode";
import { DiagnosticInfo, Verdict, formatFinding, judgeSource } from "./judge";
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

function log(message: string): void {
  output?.appendLine(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
  if (DRY_RUN) console.log(`[code-judge] ${message}`);
}

/** Verdicts of documents whose save was turned into a no-op; the session ends once the save completes. */
const pendingTermination = new Map<string, Verdict>();

function readConfig(): Config {
  const c = vscode.workspace.getConfiguration("codeJudge");
  return {
    enabled: c.get("enabled", true),
    action: c.get<Action>("action", "quit"),
    judgeOnSave: c.get("judgeOnSave", true),
    instantSixtySeven: c.get("instantSixtySeven", true),
    countdownSeconds: c.get("countdownSeconds", 4),
    maxScore: c.get("maxScore", 10),
    checkComments: c.get("checkComments", true),
    useDiagnostics: c.get("useDiagnostics", true),
    maxLineLength: c.get("maxLineLength", 120),
    excludedLanguages: c.get<string[]>("excludedLanguages", []),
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
  const cfg = readConfig();
  if (!isSupported(doc.languageId) || cfg.excludedLanguages.includes(doc.languageId)) return undefined;
  return judgeSource(doc.getText(), doc.languageId, {
    maxScore: cfg.maxScore,
    checkComments: cfg.checkComments,
    maxLineLength: cfg.maxLineLength,
    diagnostics: cfg.useDiagnostics ? collectDiagnostics(doc) : [],
  });
}

function summary(verdict: Verdict, limit = 8): string {
  const lines = [`Score: ${verdict.score}/${verdict.maxScore}${verdict.fatal ? " (fatal)" : ""}`, ""];
  lines.push(...verdict.findings.slice(0, limit).map(formatFinding));
  if (verdict.findings.length > limit) lines.push(`... and ${verdict.findings.length - limit} more`);
  return lines.join("\n");
}

/** Reverts every unsaved document so that quitting neither prompts nor hot-exit-backs-up the changes. */
async function discardAllChanges(): Promise<void> {
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isDirty) continue;
    await vscode.window.showTextDocument(doc, { preview: false });
    await vscode.commands.executeCommand("workbench.action.files.revert");
  }
}

async function terminate(verdict: Verdict): Promise<void> {
  if (terminating) return;
  terminating = true;
  log(`terminating (score ${verdict.score}/${verdict.maxScore}, fatal: ${verdict.fatal})`);
  try {
    if (DRY_RUN) {
      const panel = await showScreen(verdict, { terminating: true, seconds: 0, takeOverLayout: false });
      recordedTerminations.push({ verdict, screenShown: panel.visible });
      panel.dispose();
      return;
    }
    await discardAllChanges();
    await showScreen(verdict, { terminating: true, seconds: readConfig().countdownSeconds, takeOverLayout: true });
    const action = effectiveAction(readConfig());
    await vscode.commands.executeCommand(action === "closeWindow" ? "workbench.action.closeWindow" : "workbench.action.quit");
  } finally {
    terminating = false;
  }
}

/**
 * Opens the full-screen verdict page in a webview.
 *
 * With `takeOverLayout`, all other editors, the sidebars and the panel are closed so the page fills the window.
 * Only use that after all changes were discarded, otherwise closing editors asks to save.
 * Resolves after the countdown, or early if the page is closed.
 */
async function showScreen(
  verdict: Verdict,
  options: { terminating: boolean; seconds: number; takeOverLayout: boolean },
): Promise<vscode.WebviewPanel> {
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
  if (options.takeOverLayout) {
    for (const command of [
      "workbench.action.closeEditorsInOtherGroups",
      "workbench.action.closeOtherEditors",
      "workbench.action.closeSidebar",
      "workbench.action.closeAuxiliaryBar",
      "workbench.action.closePanel",
    ]) {
      try {
        await vscode.commands.executeCommand(command);
      } catch {
        // Older VS Code versions may not know every layout command.
      }
    }
  }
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

async function showVerdictOnly(verdict: Verdict): Promise<void> {
  await showScreen(verdict, { terminating: false, seconds: 0, takeOverLayout: false });
}

async function contentsOnDisk(uri: vscode.Uri): Promise<string> {
  try {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return "";
  }
}

function onWillSave(e: vscode.TextDocumentWillSaveEvent): void {
  if (terminating) return;
  const cfg = readConfig();
  if (!cfg.judgeOnSave || e.reason !== vscode.TextDocumentSaveReason.Manual) return;
  const doc = e.document;
  const verdict = evaluate(doc);
  log(`will save ${vscode.workspace.asRelativePath(doc.uri)} (reason ${e.reason}): ${verdict ? `${verdict.score}/${verdict.maxScore}${verdict.isAss ? " ASS" : ""}` : "unsupported language"}`);
  if (!verdict?.isAss) return;
  if (effectiveAction(cfg) === "messageOnly") {
    void showVerdictOnly(verdict);
    return;
  }
  // Replace the buffer with what is on disk, so the save writes nothing new.
  pendingTermination.set(doc.uri.toString(), verdict);
  const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
  e.waitUntil(contentsOnDisk(doc.uri).then((disk) => [vscode.TextEdit.replace(fullRange, disk)]));
}

function onDidSave(doc: vscode.TextDocument): void {
  const key = doc.uri.toString();
  const verdict = pendingTermination.get(key);
  log(`did save ${vscode.workspace.asRelativePath(doc.uri)} (pending termination: ${!!verdict})`);
  if (!verdict) return;
  pendingTermination.delete(key);
  void terminate(verdict);
}

/** Ends the session as soon as a 67 shows up, without waiting for a save. */
function onDidChange(e: vscode.TextDocumentChangeEvent): void {
  const doc = e.document;
  if (doc === vscode.window.activeTextEditor?.document) scheduleStatusUpdate();
  const cfg = readConfig();
  if (terminating || e.contentChanges.length === 0 || !cfg.instantSixtySeven || !isSupported(doc.languageId)) return;
  if (effectiveAction(cfg) === "messageOnly") return;
  const key = doc.uri.toString();
  clearTimeout(typingTimers.get(key));
  typingTimers.set(
    key,
    setTimeout(() => {
      typingTimers.delete(key);
      // Only react to typing. Reloads from disk (git checkout, npm install) leave the document clean.
      // Checked here and not in the event: on the first edit of a clean file the event fires before isDirty is set.
      if (!doc.isDirty || terminating) return;
      const verdict = evaluate(doc);
      log(`typing check ${vscode.workspace.asRelativePath(doc.uri)} (${doc.languageId}): ${verdict ? `${verdict.score}/${verdict.maxScore}${verdict.fatal ? " 67" : ""}` : "not judged"}`);
      if (!verdict?.fatal) return;
      log(`67 typed in ${vscode.workspace.asRelativePath(doc.uri)}`);
      void terminate(verdict);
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
  if (effectiveAction(readConfig()) === "messageOnly") await showVerdictOnly(verdict);
  else await terminate(verdict);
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
  statusItem.tooltip = `Code Judge\n${summary(verdict, 5)}\n\nClick for the full report.`;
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
    vscode.workspace.onDidSaveTextDocument(onDidSave),
    vscode.window.onDidChangeActiveTextEditor(scheduleStatusUpdate),
    vscode.workspace.onDidChangeTextDocument(onDidChange),
    vscode.languages.onDidChangeDiagnostics(scheduleStatusUpdate),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("codeJudge")) scheduleStatusUpdate();
    }),
  );
  updateStatus();
}

/** Deactivates the extension. */
export function deactivate(): void {
  if (statusTimer) clearTimeout(statusTimer);
  for (const timer of typingTimers.values()) clearTimeout(timer);
}
