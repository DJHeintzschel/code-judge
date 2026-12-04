import type { Finding } from "./judge";
import type { LanguageSpec } from "./languages";
import type { Comment } from "./lexer";

/** Zero-based line of a character offset. */
function lineAt(text: string, offset: number): number {
  let line = 0;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

/**
 * Finds errors that are caught and thrown away: `catch (e) {}`, `except: pass`, `rescue nil`, `.catch(() => {})`.
 *
 * Like ESLint's `no-empty`, a block with a comment (`catch { // already gone }`) is a decision, not swallowing.
 *
 * @param text - The source.
 * @param code - The source with comments and literals blanked out (same length, same line breaks).
 * @param spec - The language, whose `swallow` patterns are used.
 */
export function checkSwallowedErrors(text: string, code: string, spec: LanguageSpec, findings: Finding[]): void {
  for (const pattern of spec.swallow ?? []) {
    for (const m of code.matchAll(pattern)) {
      if (text.slice(m.index, m.index + m[0].length) !== m[0]) continue;
      const line = lineAt(code, m.index + (m[0].length - m[0].trimStart().length));
      findings.push({ rule: "swallowed-error", line, message: `error swallowed: "${m[0].trim().replace(/\s+/g, " ")}"` });
    }
  }
}

/** Comments that switch off a linter, type checker or coverage tool. Matched at the start of the comment. */
const SUPPRESSING_COMMENT = new RegExp(
  "^(?:" +
    [
      String.raw`@ts-(?:ignore|nocheck)\b`,
      String.raw`eslint-disable`,
      String.raw`tslint:disable`,
      String.raw`biome-ignore\b`,
      String.raw`deno-lint-ignore`,
      String.raw`noqa\b`,
      String.raw`type:\s*ignore\b`,
      String.raw`(?:pylint|pyright|mypy):\s*(?:disable|ignore)`,
      String.raw`NOLINT`,
      String.raw`nolint\b`,
      String.raw`rubocop:disable`,
      String.raw`phpcs:(?:ignore|disable)`,
      String.raw`@phpstan-ignore`,
      String.raw`@psalm-suppress`,
      String.raw`swiftlint:disable`,
      String.raw`ktlint-disable`,
      String.raw`shellcheck\s+disable`,
      String.raw`(?:istanbul|c8|v8)\s+ignore\b`,
      String.raw`pragma:\s*no\s*cover\b`,
      String.raw`NOSONAR\b`,
    ].join("|") +
    ")",
);

/** The same in code: Rust attributes, Java/Kotlin annotations, C/C++/C# pragmas. Strings are blanked out already. */
const SUPPRESSING_CODE =
  /#!?\[\s*allow\s*\(|@SuppressWarnings\b|@Suppress\s*\(|#\s*pragma\s+warning\s*\(?\s*disable|#\s*pragma\s+(?:GCC|clang)\s+diagnostic\s+ignored/;

/** Finds switched off linters and type checks: `// @ts-ignore`, `# noqa`, `#[allow(...)]`, `@SuppressWarnings`. */
export function checkSuppressions(comments: Comment[], codeLines: string[], findings: Finding[]): void {
  for (const comment of comments) {
    if (comment.doc) continue;
    comment.text.split("\n").forEach((part, k) => {
      const content = part.replace(/^[\s*/#!;%-]+/, "").trim();
      const m = SUPPRESSING_COMMENT.exec(content);
      if (m) findings.push({ rule: "linter-suppression", line: comment.line + k, message: `cheating: "${content.slice(0, 80)}"` });
    });
  }
  codeLines.forEach((code, line) => {
    const m = SUPPRESSING_CODE.exec(code);
    if (m) findings.push({ rule: "linter-suppression", line, message: `cheating: "${code.trim().slice(0, 80)}"` });
  });
}

/** Copied blocks need this many lines that are not trivial. */
const MIN_COPIED_LINES = 6;
/** ... and this many characters, so that six short lines like `x++;` are not a copy. */
const MIN_COPIED_CHARS = 120;
/** Lines that look the same everywhere: braces, `end`, `else`, `return;`, `break`, and `case` labels. */
const TRIVIAL_LINE = /^(?:[\s{}()[\];,]*|(?:end|else|pass|break|continue|return|fi|done|esac|try|finally|default)\b\W*|\}\s*else\s*\{|case\b[^;{}]*:)$/;

/**
 * Finds copy-pasted code: a block of at least `MIN_COPIED_LINES` lines that already appeared earlier in the file.
 *
 * Lines are compared with whitespace collapsed; blank lines, comment lines and trivial lines (`}`, `end`) are skipped,
 * so the same code with different indentation or comments in between still counts as a copy.
 */
export function checkDuplicates(rawLines: string[], codeLines: string[], findings: Finding[]): void {
  const lines: Array<{ text: string; line: number }> = [];
  codeLines.forEach((code, i) => {
    if (!code.trim()) return;
    const text = rawLines[i].trim().replace(/\s+/g, " ");
    if (!TRIVIAL_LINE.test(text)) lines.push({ text, line: i });
  });
  const firstSeen = new Map<string, number>();
  for (let p = 0; p + MIN_COPIED_LINES <= lines.length; ) {
    const window = lines.slice(p, p + MIN_COPIED_LINES).map((l) => l.text);
    const key = window.join("\n");
    const q = firstSeen.get(key);
    if (q !== undefined && q + MIN_COPIED_LINES <= p && key.length >= MIN_COPIED_CHARS) {
      let length = MIN_COPIED_LINES;
      while (p + length < lines.length && q + length < p && lines[q + length].text === lines[p + length].text) length++;
      findings.push({
        rule: "duplicate-code",
        line: lines[p].line,
        message: `copy-paste: ${length} lines are the same as from line ${lines[q].line + 1}`,
      });
      p += length;
      continue;
    }
    if (q === undefined) firstSeen.set(key, p);
    p++;
  }
}
