import { ControlFlow, LanguageSpec, getSpec } from "./languages";
import { Comment, lexWithSpec } from "./lexer";

export type RuleId =
  | "sixty-seven"
  | "diagnostic-error"
  | "diagnostic-warning"
  | "long-line"
  | "deep-nesting"
  | "nested-control-flow"
  | "mixed-indentation"
  | "long-file"
  | "todo-comment"
  | "desperate-comment"
  | "commented-out-code"
  | "no-comments";

interface RuleSpec {
  /** Penalty points per finding. */
  points: number;
  /** Maximum penalty this rule can contribute. */
  cap: number;
  /** A single finding makes the code ass, regardless of the score. */
  fatal?: boolean;
}

export const RULES: Record<RuleId, RuleSpec> = {
  "sixty-seven": { points: 0, cap: 0, fatal: true },
  "diagnostic-error": { points: 3, cap: Infinity },
  "diagnostic-warning": { points: 1, cap: Infinity },
  "long-line": { points: 1, cap: 5 },
  "deep-nesting": { points: 1, cap: 5 },
  /** Per level over `maxNesting`: the 6th nested `if` costs 1, the 7th 2, ... Deep enough alone makes code ass. */
  "nested-control-flow": { points: 1, cap: 10 },
  "mixed-indentation": { points: 2, cap: 2 },
  "long-file": { points: 3, cap: 3 },
  "todo-comment": { points: 1, cap: 5 },
  "desperate-comment": { points: 2, cap: 6 },
  "commented-out-code": { points: 1, cap: 6 },
  "no-comments": { points: 3, cap: 3 },
};

/** A single problem found in a file. */
export interface Finding {
  rule: RuleId;
  /** Zero-based line number. */
  line: number;
  message: string;
  /** Zero-based column of the match, for findings that point at a specific text (the 67 rule). */
  column?: number;
  /** Length of the match. */
  length?: number;
  /** How many times the rule's points this finding costs (default 1). */
  weight?: number;
}

/**
 * Every way to write 67: the digits anywhere (also in 1967 or 0x67), hexadecimal 0x43, "6 7", and "six seven" or
 * "sechs sieben" with any or no separator (SixSeven, SIX_SEVEN, six-seven).
 *
 * The variants have boundaries so that ordinary code does not match: 0x431, [5, 6, 7], 16 7, 1.6 7 and
 * "sixteen seven" are not 67.
 */
const SIXTY_SEVEN_SOURCE = String.raw`67|(?<![\w])0x43(?![0-9a-f])|(?<![\w.])6[ \t]+7(?![\w.])|(?<![a-z])(?:six|sechs)[ \t_-]*(?:seven|sieben)(?![a-z])`;

/** An error or warning reported by a language extension, decoupled from the VS Code API. */
export interface DiagnosticInfo {
  severity: "error" | "warning";
  /** Zero-based line number. */
  line: number;
  message: string;
  source?: string;
}

/** Files longer than this (in characters) are not judged: they are generated code and judging them would freeze the editor. */
export const MAX_SOURCE_LENGTH = 500_000;

/**
 * Checks whether a source is small enough to be judged.
 *
 * @param text - The full source text.
 * @returns True if the source is at most `MAX_SOURCE_LENGTH` characters long.
 */
export function isJudgeable(text: string): boolean {
  return text.length <= MAX_SOURCE_LENGTH;
}

/**
 * Normalizes user settings so that broken values cannot make every file ass or break the extension.
 *
 * @param raw - Settings as read from the editor, possibly with wrong types.
 * @returns Safe values for the judge options.
 */
export function sanitizeOptions(raw: {
  maxScore?: unknown;
  maxLineLength?: unknown;
  maxNesting?: unknown;
  checkComments?: unknown;
}): Omit<JudgeOptions, "diagnostics"> {
  const num = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  return {
    maxScore: num(raw.maxScore, DEFAULT_OPTIONS.maxScore, 1, 1000),
    maxLineLength: num(raw.maxLineLength, DEFAULT_OPTIONS.maxLineLength, 20, 10000),
    maxNesting: Math.round(num(raw.maxNesting, DEFAULT_OPTIONS.maxNesting, 1, 50)),
    checkComments: typeof raw.checkComments === "boolean" ? raw.checkComments : DEFAULT_OPTIONS.checkComments,
  };
}

export interface JudgeOptions {
  /** Penalty score from which a file counts as ass. */
  maxScore: number;
  /** Whether comment rules run. */
  checkComments: boolean;
  /** Lines longer than this are penalized. */
  maxLineLength: number;
  /** Control flow (`if`, `for`, `while`, ...) nested deeper than this is penalized. */
  maxNesting: number;
  /** Diagnostics from language extensions. */
  diagnostics: DiagnosticInfo[];
}

export const DEFAULT_OPTIONS: JudgeOptions = {
  maxScore: 10,
  checkComments: true,
  maxLineLength: 120,
  maxNesting: 5,
  diagnostics: [],
};

/** Penalty points of one rule after applying its cap. */
export interface RuleTotal {
  rule: RuleId;
  count: number;
  points: number;
}

/** The outcome of judging a file. */
export interface Verdict {
  isAss: boolean;
  /** True if a fatal rule (such as the 67 rule) fired. */
  fatal: boolean;
  score: number;
  maxScore: number;
  /** Findings sorted with fatal ones first, then by line. */
  findings: Finding[];
  totals: RuleTotal[];
}

const MAX_FILE_LINES = 1000;
const MIN_LINES_WITHOUT_COMMENTS = 60;

const TODO_RE = /\b(TODO|FIXME|HACK|XXX|KLUDGE)\b/;
const DESPERATE_RE =
  /\b(idk|wtf|wth|no idea|don'?t touch|do not touch|magic|somehow works|works somehow|why does this work|not sure (?:why|if|how)|keine ahnung|nicht anfassen|funktioniert irgendwie|warum geht das|pfusch|quick ?fix|dirty fix|temp(?:orary)? fix|i hate|ich hasse)\b/i;

/** Longer comment lines are prose or ASCII art, never checked: keeps every pattern fast. */
const MAX_CODE_LIKE_LENGTH = 300;

function looksLikeCode(content: string, spec: LanguageSpec): boolean {
  if (content.length > MAX_CODE_LIKE_LENGTH) return false;
  return spec.codeLike.some((check) => (typeof check === "function" ? check(content) : check.test(content)));
}

function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)![0];
}

/** True if the line starts with real code (not inside a comment or a multi-line literal). */
function startsWithCode(raw: string, code: string): boolean {
  const trimmed = code.trim();
  return trimmed.length > 0 && leadingWhitespace(raw).length === leadingWhitespace(code).length && raw.trim()[0] === trimmed[0];
}

function indentColumns(ws: string): number {
  let cols = 0;
  for (const ch of ws) cols += ch === "\t" ? 4 : 1;
  return cols;
}

function checkSixtySeven(rawLines: string[], findings: Finding[]): void {
  const re = new RegExp(SIXTY_SEVEN_SOURCE, "i");
  rawLines.forEach((line, i) => {
    const m = re.exec(line);
    if (!m) return;
    const what = m[0] === "67" ? '"67" found' : `"${m[0]}" found, which is 67`;
    findings.push({ rule: "sixty-seven", line: i, column: m.index, length: m[0].length, message: `${what}. Instant ass.` });
  });
}

function checkLongLines(rawLines: string[], max: number, findings: Finding[]): void {
  rawLines.forEach((line, i) => {
    if (line.length > max) {
      findings.push({ rule: "long-line", line: i, message: `line is ${line.length} characters long (max ${max})` });
    }
  });
}

function countBrackets(code: string, open: string, close: string): number {
  let delta = 0;
  for (const ch of code) {
    if (open.includes(ch)) delta++;
    else if (close.includes(ch)) delta--;
  }
  return delta;
}

/** Plain block depth, for languages without control flow keywords (Haskell-like, CSS). */
function checkBlockDepth(rawLines: string[], codeLines: string[], spec: LanguageSpec, findings: Finding[]): void {
  const nesting = spec.nesting;
  if (!nesting) return;
  const max = nesting.max;
  if (nesting.kind === "braces") {
    let depth = 0;
    codeLines.forEach((code, i) => {
      const trimmed = code.trim();
      const lineDepth = depth - (trimmed.startsWith("}") ? 1 : 0);
      if (startsWithCode(rawLines[i], code) && lineDepth > max) {
        findings.push({ rule: "deep-nesting", line: i, message: `nesting depth ${lineDepth} (max ${max})` });
      }
      depth = Math.max(0, depth + countBrackets(code, "{", "}"));
    });
    return;
  }
  // Indentation based. Lines inside open brackets are continuations and are skipped.
  const columnsPerLevel = nesting.columns;
  let bracketDepth = 0;
  codeLines.forEach((code, i) => {
    if (bracketDepth === 0 && startsWithCode(rawLines[i], code)) {
      const level = Math.floor(indentColumns(leadingWhitespace(code)) / columnsPerLevel);
      if (level > max) {
        findings.push({ rule: "deep-nesting", line: i, message: `nesting depth ${level} (max ${max})` });
      }
    }
    bracketDepth = Math.max(0, bracketDepth + countBrackets(code, "([{", ")]}"));
  });
}

const keywordCache = new WeakMap<ControlFlow, RegExp>();

/**
 * Tells whether a block header opens a control flow block.
 *
 * @param header - One statement, trimmed: `if (x)`, `else`, `for x in xs:`, `let y = match x`.
 * @param control - The language's control flow keywords.
 * @returns The keyword (or the opener text) if it does, otherwise undefined.
 */
function controlKeyword(header: string, control: ControlFlow): string | undefined {
  let re = keywordCache.get(control);
  if (!re) {
    const words = control.keywords.join("|");
    // At the start (also `async for`), or as an expression: `let y = match x`, `return if a`, `1 -> if (c)`.
    re = new RegExp(String.raw`^(?:async\s+)?(${words})(?![\w$])|(?:[^=!<>]=>?|->|\breturn)\s*(${words})(?![\w$])`, control.ignoreCase ? "i" : "");
    keywordCache.set(control, re);
  }
  const m = re.exec(header);
  if (m) return (m[1] ?? m[2]).toLowerCase();
  const opener = control.opener?.exec(header);
  return opener ? opener[0].trim().split(/\s+/)[0].replace(/^\./, "") : undefined;
}

const CONTINUES_LINE = /^(?:&&|\|\||[.?:+\-*/%|&^]|and\b|or\b)/;
const LINE_CONTINUES = /(?:&&|\|\||[=+\-*/%|&^?:,]|\band|\bor)$/;

/**
 * Finds the control flow header in the code before a `{`.
 *
 * `text` is everything since the previous `{` or `}`, so it can hold earlier statements too. The header is the last
 * statement, joined with the lines it continues (`if a\n && b`) and with Go's init statements (`if x := f(); x {`).
 *
 * @returns The keyword and the line of the header, or undefined if the block is not control flow.
 */
function controlHeader(text: string, firstLine: number, control: ControlFlow): { keyword: string; line: number } | undefined {
  // Split into statements at `;` and line breaks outside of brackets. A `{` inside open brackets is a lambda or an
  // object argument, not the block of the statement.
  const parts: Array<{ text: string; line: number; afterNewline: boolean }> = [];
  let depth = 0;
  let line = firstLine;
  let current = "";
  let currentLine = line;
  let afterNewline = true;
  const flush = () => {
    if (current.trim()) {
      parts.push({ text: current.trim(), line: currentLine, afterNewline });
      afterNewline = false;
    }
    current = "";
  };
  for (const ch of text) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "\n") line++;
    if (depth === 0 && (ch === ";" || ch === "\n")) {
      flush();
      if (ch === "\n") afterNewline = true;
      continue;
    }
    if (!current.trim() && ch.trim()) currentLine = line;
    current += ch;
  }
  if (depth > 0) return undefined;
  flush();

  for (let k = parts.length - 1; k >= 0; k--) {
    const keyword = controlKeyword(parts[k].text, control);
    if (keyword) return { keyword, line: parts[k].line };
    if (k === 0) break;
    const joined = !parts[k].afterNewline || CONTINUES_LINE.test(parts[k].text) || LINE_CONTINUES.test(parts[k - 1].text);
    if (!joined) break;
  }
  return undefined;
}

/** Further branches of a structure that is already counted: an `if` with an `else` costs once. */
const BRANCHES = new Set(["else", "elif", "elsif", "elseif", "catch", "except", "finally", "rescue", "ensure", "after"]);

function pushControlFinding(findings: Finding[], control: ControlFlow, keyword: string, line: number, depth: number, max: number): void {
  if (depth <= max || BRANCHES.has(keyword) || control.branches?.includes(keyword)) return;
  findings.push({
    rule: "nested-control-flow",
    line,
    weight: depth - max,
    message: `"${keyword}" nested ${depth} levels deep (max ${max})`,
  });
}

/** Control flow in brace languages: every `{` whose header is `if`, `for`, `while`, ... opens a level. */
function checkControlBraces(codeLines: string[], control: ControlFlow, max: number, findings: Finding[]): void {
  const stack: boolean[] = [];
  let depth = 0;
  let header = "";
  let headerLine = 0;
  codeLines.forEach((code, i) => {
    for (const ch of code) {
      if (ch === "{") {
        const found = controlHeader(header, headerLine, control);
        stack.push(found !== undefined);
        if (found) pushControlFinding(findings, control, found.keyword, found.line, ++depth, max);
      } else if (ch === "}") {
        if (stack.pop()) depth--;
      } else {
        header += ch;
        continue;
      }
      header = "";
      headerLine = i;
    }
    header += "\n";
  });
}

/** Control flow in indentation languages: a line starting with `if`, `for`, ... opens a level for the lines below it. */
function checkControlIndent(rawLines: string[], codeLines: string[], control: ControlFlow, max: number, findings: Finding[]): void {
  const open: Array<{ indent: number; control: boolean }> = [];
  const [opening, closing] = control.bracesAreBlocks ? ["([", ")]"] : ["([{", ")]}"];
  let bracketDepth = 0;
  codeLines.forEach((code, i) => {
    if (bracketDepth === 0 && startsWithCode(rawLines[i], code)) {
      const indent = indentColumns(leadingWhitespace(code));
      while (open.length > 0 && open[open.length - 1].indent >= indent) open.pop();
      const keyword = controlKeyword(code.trim(), control);
      if (keyword) pushControlFinding(findings, control, keyword, i, open.filter((o) => o.control).length + 1, max);
      open.push({ indent, control: keyword !== undefined });
    }
    bracketDepth = Math.max(0, bracketDepth + countBrackets(code, opening, closing));
  });
}

function checkNesting(rawLines: string[], codeLines: string[], spec: LanguageSpec, maxNesting: number, findings: Finding[]): void {
  if (!spec.nesting) return;
  if (!spec.control) return checkBlockDepth(rawLines, codeLines, spec, findings);
  if (spec.nesting.kind === "braces") checkControlBraces(codeLines, spec.control, maxNesting, findings);
  else checkControlIndent(rawLines, codeLines, spec.control, maxNesting, findings);
}

function checkIndentation(rawLines: string[], codeLines: string[], findings: Finding[]): void {
  const tabs: number[] = [];
  const spaces: number[] = [];
  codeLines.forEach((code, i) => {
    if (!startsWithCode(rawLines[i], code)) return;
    if (code.startsWith("\t")) tabs.push(i);
    else if (code.startsWith(" ")) spaces.push(i);
  });
  if (tabs.length > 0 && spaces.length > 0) {
    const minority = tabs.length <= spaces.length ? tabs : spaces;
    findings.push({
      rule: "mixed-indentation",
      line: minority[0],
      message: `mixed tabs (${tabs.length} lines) and spaces (${spaces.length} lines) for indentation`,
    });
  }
}

function checkComments(comments: Comment[], rawLines: string[], codeLines: string[], spec: LanguageSpec, findings: Finding[]): void {
  for (const comment of comments) {
    comment.text.split("\n").forEach((part, k) => {
      const line = comment.line + k;
      const content = part.replace(/\r$/, "").trim();
      if (content.length === 0) return;
      const todo = TODO_RE.exec(content);
      if (todo) findings.push({ rule: "todo-comment", line, message: `${todo[1]} comment: "${content}"` });
      const desperate = DESPERATE_RE.exec(content);
      if (desperate) {
        findings.push({ rule: "desperate-comment", line, message: `desperate comment ("${desperate[1]}"): "${content}"` });
      }
      if (!comment.doc && looksLikeCode(content, spec)) {
        findings.push({ rule: "commented-out-code", line, message: `commented-out code: "${content}"` });
      }
    });
  }
  const codeLineCount = codeLines.filter((code, i) => startsWithCode(rawLines[i], code)).length;
  if (spec.requireComments !== false && comments.length === 0 && codeLineCount > MIN_LINES_WITHOUT_COMMENTS) {
    findings.push({ rule: "no-comments", line: 0, message: `${codeLineCount} lines of code and not a single comment` });
  }
}

/**
 * Judges a source file.
 *
 * @param text - The full source text.
 * @param languageId - The VS Code language id of the source.
 * @param options - Thresholds and diagnostics; missing fields use `DEFAULT_OPTIONS`.
 * @returns The verdict with score and findings.
 * @throws Error if the language is not supported.
 */
export function judgeSource(text: string, languageId: string, options: Partial<JudgeOptions> = {}): Verdict {
  const spec = getSpec(languageId);
  if (!spec) throw new Error(`Unsupported language: ${languageId}`);
  const opts: JudgeOptions = { ...DEFAULT_OPTIONS, ...options };
  const { comments, code } = lexWithSpec(text, spec);
  const rawLines = text.split("\n");
  const codeLines = code.split("\n");
  const findings: Finding[] = [];

  checkSixtySeven(rawLines, findings);
  for (const d of opts.diagnostics) {
    const source = d.source ? `[${d.source}] ` : "";
    findings.push({ rule: d.severity === "error" ? "diagnostic-error" : "diagnostic-warning", line: d.line, message: `${d.severity}: ${source}${d.message}` });
  }
  checkLongLines(rawLines.map((l) => l.replace(/\r$/, "")), opts.maxLineLength, findings);
  checkNesting(rawLines, codeLines, spec, opts.maxNesting, findings);
  checkIndentation(rawLines, codeLines, findings);
  if (rawLines.length > MAX_FILE_LINES) {
    findings.push({ rule: "long-file", line: MAX_FILE_LINES, message: `file has ${rawLines.length} lines (max ${MAX_FILE_LINES})` });
  }
  if (opts.checkComments) checkComments(comments, rawLines, codeLines, spec, findings);

  const counts = new Map<RuleId, { count: number; weight: number }>();
  for (const f of findings) {
    const c = counts.get(f.rule) ?? { count: 0, weight: 0 };
    counts.set(f.rule, { count: c.count + 1, weight: c.weight + (f.weight ?? 1) });
  }
  const totals: RuleTotal[] = [...counts].map(([rule, { count, weight }]) => ({
    rule,
    count,
    points: Math.min(RULES[rule].cap, weight * RULES[rule].points),
  }));
  const score = totals.reduce((sum, t) => sum + t.points, 0);
  const fatal = findings.some((f) => RULES[f.rule].fatal);

  findings.sort((a, b) => Number(!!RULES[b.rule].fatal) - Number(!!RULES[a.rule].fatal) || a.line - b.line);
  return { isAss: fatal || score >= opts.maxScore, fatal, score, maxScore: opts.maxScore, findings, totals };
}

/**
 * Formats a finding for display.
 *
 * @param finding - The finding to format.
 * @returns A one-line description with a one-based line number.
 */
export function formatFinding(finding: Finding): string {
  return `Line ${finding.line + 1}: ${finding.message}`;
}

/**
 * Counts the occurrences of 67 in a text, in all its variants (see `SIXTY_SEVEN_SOURCE`).
 *
 * @param text - Any text.
 * @returns The number of non-overlapping occurrences.
 */
export function countSixtySeven(text: string): number {
  return text.match(new RegExp(SIXTY_SEVEN_SOURCE, "gi"))?.length ?? 0;
}

/** A version of a file and its verdict. */
export interface JudgedText {
  text: string;
  /** Undefined if the version was not judged (unsupported, too large). */
  verdict?: Verdict;
}

/**
 * Decides whether a change made the code worse, which is what Code Judge punishes.
 *
 * A file that was already ass before the change can still be edited and improved: only a new 67, or a score at or
 * above the limit that is higher than before, counts.
 *
 * @param before - The version on disk before the change.
 * @param after - The changed version.
 * @returns True if the change made the code worse.
 */
export function madeWorse(before: JudgedText, after: JudgedText): boolean {
  if (countSixtySeven(after.text) > countSixtySeven(before.text)) return true;
  const verdict = after.verdict;
  if (!verdict || verdict.score < verdict.maxScore) return false;
  return before.verdict === undefined || verdict.score > before.verdict.score;
}

/**
 * Finds the lines a change added or edited.
 *
 * A line of `after` counts as changed if its exact text is not left over in `before` (compared as a multiset, so
 * moved and shifted lines are not changed). Used to tell new errors from errors that were already there.
 *
 * @param before - The previous version, e.g. the file on disk.
 * @param after - The changed version.
 * @returns Zero-based line numbers in `after`.
 */
export function changedLines(before: string, after: string): Set<number> {
  const left = new Map<string, number>();
  for (const line of before.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
  const changed = new Set<number>();
  after.split("\n").forEach((line, i) => {
    const count = left.get(line) ?? 0;
    if (count > 0) left.set(line, count - 1);
    else changed.add(i);
  });
  return changed;
}
