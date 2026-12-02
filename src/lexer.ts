/** A comment found in the source. */
export interface Comment {
  /** Comment content without delimiters. Multi-line comments keep their line breaks. */
  text: string;
  /** Zero-based line where the comment starts. */
  line: number;
  /** True for documentation comments (`///`, `/** *\/`, `-- |`, Python docstrings). */
  doc: boolean;
}

/** Result of lexing a file. */
export interface LexResult {
  comments: Comment[];
  /** The source with comments and string/char literals replaced by spaces. Line breaks are kept. */
  code: string;
}

/** A string literal syntax. */
export interface StringSpec {
  open: string;
  close: string;
  /** Escape character, usually a backslash. Without one, the literal ends at the first `close`. */
  escape?: string;
  /** Whether the literal may span lines. Single-line literals end at a line break to recover from lexing errors. */
  multiline?: boolean;
}

/** A block comment syntax. */
export interface BlockSpec {
  open: string;
  close: string;
  /** Block comments of this kind can be nested (Rust, Swift, Haskell, OCaml, ...). */
  nested?: boolean;
  /** The block only starts at the beginning of a line (Ruby `=begin`, MATLAB `%{`). */
  atLineStart?: boolean;
}

/**
 * Hook for syntax the table cannot describe (raw strings, regex literals, ...).
 *
 * @returns The index after the consumed token, or `undefined` if nothing was consumed.
 */
export type SpecialScanner = (src: string, i: number, out: Collector) => number | undefined;

/** Describes how to find comments and literals in a language. */
export interface LexSpec {
  /** `generic` is table driven; `python` and `haskell` use dedicated scanners. */
  lexer: "generic" | "python" | "haskell";
  /** Line comment markers. */
  line?: string[];
  /** Line comment markers that only count at the start of a line, matched case-insensitively (batch `REM`). */
  lineAtLineStart?: string[];
  /** A line comment marker must follow whitespace, a line start or `;` (shell `$#` is not a comment). */
  lineNeedsBoundary?: boolean;
  /** A line comment marker preceded by a backslash is escaped (LaTeX `\%`). */
  lineEscapable?: boolean;
  block?: BlockSpec[];
  strings?: StringSpec[];
  /** Sticky regex for char literals, tried at `'`. If it does not match, the quote is skipped. */
  charLiteral?: RegExp;
  /** A `'` after an identifier or a closing bracket is an operator (MATLAB and Julia transpose). */
  transposeQuote?: boolean;
  /** Comment openers that mark documentation, such as `///` or `/**`. */
  docPrefixes?: string[];
  special?: SpecialScanner;
}

const IDENT_CHAR = /[\p{L}\p{N}_]/u;
const RUST_RAW_STRING = /b?r(#*)"/y;
const HASKELL_CHAR = /'(?:\\(?:'|[^'\n]+)|[^\\'\n])'/y;
const HASKELL_SYMBOL = /[!#$%&*+./<=>?@\\^|~:-]/;
const HASKELL_SYMBOL_NO_DASH = /[!#$%&*+./<=>?@\\^|~:]/;

/** Collects comments and the ranges to blank out. Passed to special scanners. */
export class Collector {
  readonly comments: Comment[] = [];
  private readonly blanked: Array<[number, number]> = [];
  private readonly lineStarts: number[] = [0];

  constructor(private readonly src: string) {
    for (let i = 0; i < src.length; i++) {
      if (src[i] === "\n") this.lineStarts.push(i + 1);
    }
  }

  comment(start: number, end: number, text: string, doc: boolean): void {
    this.comments.push({ text: text.replace(/\r$/, ""), line: this.lineOf(start), doc });
    this.blanked.push([start, end]);
  }

  literal(start: number, end: number): void {
    this.blanked.push([start, end]);
  }

  result(): LexResult {
    const chars = this.src.split("");
    for (const [start, end] of this.blanked) {
      for (let i = start; i < end; i++) {
        if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
      }
    }
    return { comments: this.comments, code: chars.join("") };
  }

  private lineOf(index: number): number {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

function lineEnd(src: string, i: number): number {
  const idx = src.indexOf("\n", i);
  return idx < 0 ? src.length : idx;
}

function isIdent(ch: string | undefined): boolean {
  return ch !== undefined && IDENT_CHAR.test(ch);
}

function matchAt(re: RegExp, src: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(src);
}

/** Scans a quoted literal with backslash escapes and returns the index after it. */
function scanQuoted(src: string, start: number, quote: string, allowNewline: boolean): number {
  return scanString(src, start, { open: quote, close: quote, escape: "\\", multiline: allowNewline });
}

function scanString(src: string, start: number, spec: StringSpec): number {
  let j = start + spec.open.length;
  while (j < src.length) {
    if (spec.escape && src.startsWith(spec.escape, j)) j += spec.escape.length + 1;
    else if (src.startsWith(spec.close, j)) return j + spec.close.length;
    else if (src[j] === "\n" && !spec.multiline) return j;
    else j++;
  }
  return src.length;
}

/** Removes the leading `*` decoration of block comment lines. */
function cleanBlock(inner: string): string {
  return inner
    .split("\n")
    .map((l) => l.replace(/^\s*\*(?!\/)/, "").trim())
    .join("\n");
}

const byLengthDesc = <T>(items: T[] | undefined, key: (t: T) => string): T[] =>
  [...(items ?? [])].sort((a, b) => key(b).length - key(a).length);

function docPrefixOf(token: string, prefixes: string[] | undefined): string | undefined {
  return prefixes?.find((p) => token.startsWith(p) && token[p.length] !== p[p.length - 1]);
}

function scanGeneric(src: string, spec: LexSpec, out: Collector): void {
  const lines = byLengthDesc(spec.line, (s) => s);
  const blocks = byLengthDesc(spec.block, (b) => b.open);
  const strings = byLengthDesc(spec.strings, (s) => s.open);
  const atStartMarkers = byLengthDesc(spec.lineAtLineStart, (s) => s);
  const n = src.length;
  let i = 0;
  let atLineStart = true;

  const lineComment = (start: number, markerLength: number): number => {
    const end = lineEnd(src, start);
    const token = src.slice(start, end);
    const doc = docPrefixOf(token, spec.docPrefixes);
    out.comment(start, end, token.slice(doc ? doc.length : markerLength), doc !== undefined);
    return end;
  };

  outer: while (i < n) {
    const c = src[i];
    if (c === "\n") {
      atLineStart = true;
      i++;
      continue;
    }
    if (spec.special) {
      const end = spec.special(src, i, out);
      if (end !== undefined) {
        i = end;
        atLineStart = false;
        continue;
      }
    }
    if (atLineStart) {
      for (const marker of atStartMarkers) {
        const fits = src.slice(i, i + marker.length).toLowerCase() === marker.toLowerCase();
        const wordEnds = !/[a-z]$/i.test(marker) || !isIdent(src[i + marker.length]);
        if (fits && wordEnds) {
          i = lineComment(i, marker.length);
          continue outer;
        }
      }
    }
    for (const block of blocks) {
      if ((block.atLineStart && !atLineStart) || !src.startsWith(block.open, i)) continue;
      let depth = 1;
      let j = i + block.open.length;
      while (j < n && depth > 0) {
        if (src.startsWith(block.close, j)) {
          depth--;
          j += block.close.length;
        } else if (block.nested && src.startsWith(block.open, j)) {
          depth++;
          j += block.open.length;
        } else {
          j++;
        }
      }
      const token = src.slice(i, j);
      const doc = docPrefixOf(token, spec.docPrefixes);
      const inner = token.slice(doc ? doc.length : block.open.length, depth === 0 ? token.length - block.close.length : token.length);
      out.comment(i, j, cleanBlock(inner), doc !== undefined);
      i = j;
      atLineStart = false;
      continue outer;
    }
    for (const marker of lines) {
      if (!src.startsWith(marker, i)) continue;
      if (spec.lineNeedsBoundary && i > 0 && !/[\s;]/.test(src[i - 1])) continue;
      if (spec.lineEscapable && src[i - 1] === "\\") continue;
      i = lineComment(i, marker.length);
      continue outer;
    }
    for (const str of strings) {
      if (!src.startsWith(str.open, i)) continue;
      if (str.open === "'" && spec.transposeQuote && i > 0 && /[\p{L}\p{N}_)\]}.']/u.test(src[i - 1])) continue;
      const end = scanString(src, i, str);
      out.literal(i, end);
      i = end;
      atLineStart = false;
      continue outer;
    }
    if (c === "'" && spec.charLiteral) {
      const transposed = spec.transposeQuote && i > 0 && /[\p{L}\p{N}_)\]}.']/u.test(src[i - 1]);
      const m = transposed ? null : matchAt(spec.charLiteral, src, i);
      if (m) {
        out.literal(i, i + m[0].length);
        i += m[0].length;
        atLineStart = false;
        continue;
      }
    }
    if (c !== " " && c !== "\t" && c !== "\r") atLineStart = false;
    i++;
  }
}

/** Rust raw strings: `r"..."`, `r#"..."#`, `br##"..."##`. */
export const rustRawString: SpecialScanner = (src, i, out) => {
  if ((src[i] !== "r" && src[i] !== "b") || isIdent(src[i - 1])) return undefined;
  const m = matchAt(RUST_RAW_STRING, src, i);
  if (!m) return undefined;
  const closing = '"' + m[1];
  const idx = src.indexOf(closing, i + m[0].length);
  const end = idx < 0 ? src.length : idx + closing.length;
  out.literal(i, end);
  return end;
};

const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await"]);

/** JavaScript/TypeScript regex literals such as `/\/\//g`, which would otherwise look like comments. */
export const jsRegexLiteral: SpecialScanner = (src, i, out) => {
  if (src[i] !== "/" || src[i + 1] === "/" || src[i + 1] === "*") return undefined;
  let k = i - 1;
  while (k >= 0 && (src[k] === " " || src[k] === "\t")) k--;
  const prev = k >= 0 ? src[k] : "\n";
  let allowed = /[\n(,=:[!&|?{};+\-*%<>~^]/.test(prev);
  if (!allowed && isIdent(prev)) {
    let w = k;
    while (w >= 0 && isIdent(src[w])) w--;
    allowed = REGEX_KEYWORDS.has(src.slice(w + 1, k + 1));
  }
  if (!allowed) return undefined;
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\n") return undefined;
    if (ch === "\\") j += 2;
    else if (ch === "[") (inClass = true), j++;
    else if (ch === "]") (inClass = false), j++;
    else if (ch === "/" && !inClass) {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      out.literal(i, j);
      return j;
    } else j++;
  }
  return undefined;
};

/** C# verbatim strings `@"..."`, `$@"..."` and `@$"..."`, where `""` is an escaped quote. */
export const csharpVerbatimString: SpecialScanner = (src, i, out) => {
  const m = /(?:@\$?|\$@)"/y;
  const match = matchAt(m, src, i);
  if (!match) return undefined;
  let j = i + match[0].length;
  while (j < src.length) {
    if (src[j] === '"' && src[j + 1] === '"') j += 2;
    else if (src[j] === '"') {
      j++;
      break;
    } else j++;
  }
  out.literal(i, j);
  return j;
};

/** Lua long comments `--[[ ]]` / `--[==[ ]==]` and long strings `[[ ]]`. */
export const luaLongBrackets: SpecialScanner = (src, i, out) => {
  const comment = matchAt(/--\[(=*)\[/y, src, i);
  const literal = comment ? null : matchAt(/\[(=*)\[/y, src, i);
  const m = comment ?? literal;
  if (!m) return undefined;
  const close = "]" + m[1] + "]";
  const idx = src.indexOf(close, i + m[0].length);
  const end = idx < 0 ? src.length : idx + close.length;
  if (comment) out.comment(i, end, src.slice(i + m[0].length, idx < 0 ? end : idx), false);
  else out.literal(i, end);
  return end;
};

/** Scans Python-like languages: `#` comments, all string prefixes, triple quotes and docstrings. */
function scanPython(src: string, out: Collector): void {
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === "#") {
      const end = lineEnd(src, i);
      out.comment(i, end, src.slice(i + 1, end), false);
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      if (src.startsWith(triple, i)) {
        const end = scanQuoted(src, i, triple, true);
        const lineStart = src.lastIndexOf("\n", i - 1) + 1;
        const isDocstring = /^[ \t]*[rRuU]?$/.test(src.slice(lineStart, i));
        if (isDocstring) {
          const inner = src.slice(i + 3, Math.max(i + 3, end - 3));
          out.comment(i, end, inner, true);
        } else {
          out.literal(i, end);
        }
        i = end;
        continue;
      }
      const end = scanQuoted(src, i, c, false);
      out.literal(i, end);
      i = end;
      continue;
    }
    i++;
  }
}

/** Scans Haskell-like languages: `--` comments (but not operators like `-->`), nested `{- -}`, pragmas, primes. */
function scanHaskell(src: string, out: Collector): void {
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (src.startsWith("{-#", i)) {
      const idx = src.indexOf("#-}", i + 3);
      const end = idx < 0 ? n : idx + 3;
      out.literal(i, end);
      i = end;
      continue;
    }
    if (src.startsWith("{-", i)) {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (src.startsWith("-}", j)) {
          depth--;
          j += 2;
        } else if (src.startsWith("{-", j)) {
          depth++;
          j += 2;
        } else {
          j++;
        }
      }
      const inner = src.slice(i + 2, depth === 0 ? j - 2 : j);
      out.comment(i, j, inner, /^\s*[|^$]/.test(inner));
      i = j;
      continue;
    }
    if (c === "-" && src[i + 1] === "-") {
      let j = i;
      while (src[j] === "-") j++;
      const partOfOperator =
        (i > 0 && HASKELL_SYMBOL.test(src[i - 1])) || (j < n && HASKELL_SYMBOL_NO_DASH.test(src[j]));
      if (partOfOperator) {
        i = j;
        continue;
      }
      const end = lineEnd(src, i);
      const raw = src.slice(j, end);
      out.comment(i, end, raw, /^\s*[|^$*]/.test(raw));
      i = end;
      continue;
    }
    if (c === '"') {
      const end = scanQuoted(src, i, '"', false);
      out.literal(i, end);
      i = end;
      continue;
    }
    if (c === "'") {
      // A quote after an identifier is a prime (x', foldl').
      if (i > 0 && /[\p{L}\p{N}_']/u.test(src[i - 1])) {
        i++;
        continue;
      }
      const m = matchAt(HASKELL_CHAR, src, i);
      if (m) {
        out.literal(i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
}

/**
 * Splits a source file into comments and code.
 *
 * String and char literals are recognized so that comment markers inside them are ignored.
 *
 * @param src - The full source text.
 * @param spec - The comment and literal syntax of the language.
 * @returns The comments and the source with comments and literals blanked out.
 */
export function lexWithSpec(src: string, spec: LexSpec): LexResult {
  const out = new Collector(src);
  if (spec.lexer === "python") scanPython(src, out);
  else if (spec.lexer === "haskell") scanHaskell(src, out);
  else scanGeneric(src, spec, out);
  return out.result();
}
