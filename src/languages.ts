import {
  BlockSpec,
  LexResult,
  LexSpec,
  StringSpec,
  csharpVerbatimString,
  jsRegexLiteral,
  lexWithSpec,
  luaLongBrackets,
  rustRawString,
} from "./lexer";

/** How nesting depth is measured. */
export type Nesting =
  /** Depth of `{ }` blocks. */
  | { kind: "braces"; max: number }
  /** Indentation, `columns` per level. Lines inside open brackets are continuations and are skipped. */
  | { kind: "indent"; columns: number; max: number };

/**
 * How control flow blocks (`if`, `for`, `while`, ...) are recognized, for the nested control flow rule.
 *
 * A block counts if its header (the text before `{`, or the line that opens an indented block) starts with one of
 * the keywords, or has one right after `=`, `=>` or `return` (`let x = match y {`), or matches `opener`.
 */
export interface ControlFlow {
  keywords: string[];
  /** Keywords in any case (Visual Basic, Fortran, Ada, PowerShell). */
  ignoreCase?: boolean;
  /** Other headers that open a control block, e.g. Scala's `x match {` or Ruby's `list.each do |x|`. */
  opener?: RegExp;
  /** Keywords that continue a structure instead of starting one, like `else` (Ruby's `when`, Nim's `of`). */
  branches?: string[];
  /**
   * Indentation languages: a line that starts a function (`def f():`), with the name in the group `name`. Brace
   * languages recognize functions by their header (`fn f()`, `int main(void)`, `(x) =>`) and need no pattern.
   */
  functions?: RegExp;
  /** Indentation languages: `{ }` are blocks (shell functions), not brackets that continue a line. */
  bracesAreBlocks?: boolean;
}

/** A check that tells whether a comment line looks like commented-out code. */
export type CodeCheck = RegExp | ((content: string) => boolean);

/** Everything Code Judge needs to know about a language. */
export interface LanguageSpec extends LexSpec {
  name: string;
  /** `null` disables the nesting rules (markup, data, SQL, Lisp). */
  nesting: Nesting | null;
  /**
   * Control flow keywords. With them, only nested control flow is penalized (`maxNesting`); without them, the plain
   * block depth from `nesting` is (Haskell-like languages, CSS).
   */
  control?: ControlFlow;
  /** Patterns (with the `g` flag) for caught and ignored errors, matched against the code without comments and strings. */
  swallow?: RegExp[];
  /** Patterns for commented-out code. */
  codeLike: CodeCheck[];
  /** Penalize longer files without any comment. Off for markup and config files. */
  requireComments?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Building blocks

const DQ: StringSpec = { open: '"', close: '"', escape: "\\" };
const DQ_ML: StringSpec = { ...DQ, multiline: true };
const SQ: StringSpec = { open: "'", close: "'", escape: "\\" };
const SQ_ML: StringSpec = { ...SQ, multiline: true };
const DQ_RAW: StringSpec = { open: '"', close: '"' };
const SQ_RAW: StringSpec = { open: "'", close: "'" };
const SQ_RAW_ML: StringSpec = { ...SQ_RAW, multiline: true };
const BACKTICK: StringSpec = { open: "`", close: "`", escape: "\\", multiline: true };
const BACKTICK_RAW: StringSpec = { open: "`", close: "`", multiline: true };
const TRIPLE_DQ: StringSpec = { open: '"""', close: '"""', escape: "\\", multiline: true };
const TRIPLE_SQ: StringSpec = { open: "'''", close: "'''", escape: "\\", multiline: true };
const TRIPLE_DQ_RAW: StringSpec = { open: '"""', close: '"""', multiline: true };

const C_BLOCK: BlockSpec = { open: "/*", close: "*/" };
const C_BLOCK_NESTED: BlockSpec = { ...C_BLOCK, nested: true };
const C_DOC = ["///", "//!", "/**", "/*!"];
const C_CHAR = /'(?:\\[^\n]|[^\\'\n])*'/y;
const SINGLE_CHAR = /'(?:\\[^'\n]+|[^\\'\n])'/y;
const RUST_CHAR = /'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}|.)|[^\\'\n])'/uy;

const braces = (max: number): Nesting => ({ kind: "braces", max });

// Swallowed errors. `\s` spans lines, so `catch (e) {\n}` counts too.
const SWALLOW_CATCH = /\bcatch\s*(?:\([^()]*\)|\|[^|]*\|)?\s*\{\s*\}/g;
const SWALLOW_JS = [SWALLOW_CATCH, /\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*(?:\{\s*\}|null|undefined)\s*\)/g];
const SWALLOW_PYTHON = [
  // A catch-all (`except:`, `except Exception as e:`) whose block is only `pass` or `...`. Ignoring one specific error
  // (`except ImportError: pass` for an optional module) is a decision, not swallowing.
  /^[ \t]*except(?:[ \t]+\(?(?:Base)?Exception\)?(?:[ \t]+as[ \t]+\w+)?)?[ \t]*:[ \t]*(?:(?:pass|\.\.\.)[ \t]*$|\n(?:[ \t]*\n)*([ \t]+)(?:pass|\.\.\.)[ \t]*$(?!\n(?:[ \t]*\n)*\1\S))/gm,
];
const SWALLOW_RUBY = [/\brescue\s+nil\b/g, /^[ \t]*rescue\b[^\n]*\n(?:[ \t]*\n)*[ \t]*end\b/gm];

// Control flow keywords
const C_CONTROL = ["if", "else", "for", "while", "do", "switch", "try", "catch", "finally"];
const ctl = (keywords: string[], extra: Omit<ControlFlow, "keywords"> = {}): ControlFlow => ({ keywords, ...extra });
const CONTROL_C = ctl(C_CONTROL);
const CONTROL_PYTHON = ctl(["if", "elif", "else", "for", "while", "try", "except", "finally", "match"], {
  functions: /^(?:async\s+)?(?:def|func)\s+(?<name>\w+)/,
});
// `when` is written at the indentation of its `case`, so it counts like `elsif`. Blocks only count for calls on a
// receiver (`items.each do |x|`, `3.times do`), not for DSLs like `describe "x" do`.
const CONTROL_RUBY = ctl(["if", "elsif", "else", "unless", "case", "when", "while", "until", "for", "loop", "begin", "rescue", "ensure"], {
  branches: ["when"],
  functions: /^(?:(?:private|protected|public)\s+)?def\s+(?<name>[\w.!?=]+)/,
  opener: /\.\w+[!?]?(\(.*\))?\s+do\s*(\|[^|]*\|)?$/,
});
const indent = (columns: number, max: number): Nesting => ({ kind: "indent", columns, max });

/** True for `name = expr` where expr has no prose (two words in a row) and no non-ASCII math symbols. */
export function isCodeAssignment(content: string): boolean {
  const m = /^[\w.$]+(\[[^\]]*\])?\s*[-+*/]?=\s*(\S.*)$/.exec(content);
  if (!m || /[^\x00-\x7F]/.test(content)) return false;
  return !/\b[A-Za-z_]\w*\s+[A-Za-z_]\w*\b/.test(m[2].replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""'));
}

// ---------------------------------------------------------------------------------------------------------------
// Patterns for commented-out code (matched against a trimmed comment line)

const CODE_C: CodeCheck[] = [
  /^#\s*(include|define|if|ifdef|ifndef|endif)\b/,
  /^(int|void|char|float|double|long|unsigned|static|struct|const|size_t)\s+\**\w+.*[;({=]\s*$/,
  /^\w+(->|\.)?\w*\s*\(.*\)\s*;\s*$/,
  /;\s*$/,
  /^[{}]\s*$/,
];
const CODE_JAVA: CodeCheck[] = [
  /^(public|private|protected|static|final|import|package)\s+\w/,
  /System\.\w+\.\w+\(/,
  /;\s*$/,
  /^[{}]\s*$/,
];
const CODE_RUST: CodeCheck[] = [
  /^(pub\s+)?fn\s+\w+\s*[(<]/,
  /^let\s+(mut\s+)?\w+\s*[:=]/,
  /^use\s+[\w:]+(::|;)/,
  /^(pub\s+)?(struct|enum|trait)\s+[A-Z]\w*/,
  /^impl\b.*\{\s*$/,
  /^match\s+.*\{\s*$/,
  /^(println|print|dbg|assert|assert_eq)!\(/,
  /;\s*$/,
  /^[{}]\s*$/,
];
const CODE_PYTHON: CodeCheck[] = [
  /^def\s+\w+\s*\(/,
  /^class\s+\w+\s*[(:]/,
  /^import\s+[\w.]+(\s+as\s+\w+)?\s*$/,
  /^from\s+[\w.]+\s+import\s+\S/,
  /^print\(/,
  /^(if|elif|for|while|with|try|except)\b.*:\s*$/,
  /^else:\s*$/,
  isCodeAssignment,
  /^return\s+[\w.]+(\(.*\))?\s*$/,
];
const CODE_HASKELL: CodeCheck[] = [
  /^import\s+(qualified\s+)?[A-Z][\w.]*/,
  /^module\s+[A-Z]/,
  /^(data|newtype|type)\s+[A-Z]\w*.*=/,
  /^instance\s+[A-Z]/,
  /^[a-z_][\w']*\s*::\s*\S/,
  /^[a-z_][\w']*(\s+[a-z_][\w']*)*\s*=\s*\S/,
];
/** Generic patterns for curly-brace languages. */
const CODE_CLIKE: CodeCheck[] = [
  /;\s*$/,
  /^[{}]\s*$/,
  /^[\w.$]+(->[\w$]+)*\s*\(.*\)\s*;?\s*$/,
  /^(if|for|while|switch)\s*\(.*\)\s*\{?\s*$/,
  /^(import|package|using|namespace|include)\s+[\w.:"<]+[\w.;">*]*\s*$/,
];
const CODE_JS: CodeCheck[] = [
  /^(const|let|var)\s+[\w${}[\],\s]+=/,
  /^import\s.+\sfrom\s|^import\s+['"]/,
  /^export\s+(default\s+)?(async\s+)?(function|class|const|let|interface|type|enum)\b/,
  /^(async\s+)?function\s*\*?\s*\w*\s*\(/,
  /^console\.\w+\(/,
  /^return\b.*;\s*$/,
  /=>\s*\{?\s*$/,
  /^<\/?[A-Za-z][\w.]*(\s[^>]*)?\/?>/,
  isCodeAssignment,
  ...CODE_CLIKE,
];
const CODE_GO: CodeCheck[] = [
  /^func\s/,
  /^(var|const)\s+\w+\s/,
  /^\w+(,\s*\w+)*\s*:=/,
  /^fmt\.\w+\(/,
  /^(if|for|switch|select)\s.*\{\s*$/,
  /^package\s+\w+\s*$/,
  /^import\s+(\(|")/,
  ...CODE_CLIKE,
];
const CODE_JVM: CodeCheck[] = [
  /^(fun|val|var|def|object|class|data class|case class|trait|override)\s+\w+/,
  /^(println|print)\(/,
  ...CODE_JAVA,
  ...CODE_CLIKE,
];
const CODE_SWIFT: CodeCheck[] = [/^(func|let|var|guard|import|struct|class|enum|protocol)\s+\w+/, /^print\(/, ...CODE_CLIKE];
const CODE_CSHARP: CodeCheck[] = [/^(public|private|protected|internal|static|var|using|namespace)\s+\w/, /^Console\.\w+\(/, ...CODE_CLIKE];
const CODE_PHP: CodeCheck[] = [/^\$\w+\s*(\[[^\]]*\])?\s*=/, /^(echo|print|function|use|namespace|require|include)(_once)?\s*[\w($'"\\]/, ...CODE_CLIKE];
/** Generic patterns for `#`-comment scripting languages. */
const CODE_SCRIPT: CodeCheck[] = [
  isCodeAssignment,
  /^[\w.$:]+\(.*\)\s*$/,
  /^(echo|puts|require|require_relative|import|export|local|alias|cd|source)\s+[\w"'$./-]/,
  /^(def|function|fn|func|proc|sub|defp|defmodule)\s+[\w.?!]+(\s*[({:]|\s*$|\s+do\s*$)/,
  /^(end|fi|done|esac|\}|\);?)\s*$/,
  /^(if|while|for|until|elif)\s.*(;\s*(then|do)|\bthen|\bdo|:)\s*$/,
];
const CODE_SHELL: CodeCheck[] = [/^\w+=\S/, /^(sudo|cd|rm|cp|mv|mkdir|ls|cat|grep|curl|git|npm|pip|apt|brew|docker|make)\s/, ...CODE_SCRIPT];
const CODE_POWERSHELL: CodeCheck[] = [/^\$\w+\s*=/, /^[A-Z][a-z]+-[A-Z]\w+(\s|$)/, ...CODE_CLIKE];
const CODE_LUA: CodeCheck[] = [/^local\s+\w+\s*=/, /^(local\s+)?function\s+[\w.:]+\s*\(/, /^print\(/, ...CODE_SCRIPT];
const CODE_SQL: CodeCheck[] = [/^(SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|WITH|FROM|WHERE|JOIN|GROUP BY|ORDER BY)\b/, /;\s*$/];
const CODE_LISP: CodeCheck[] = [/^\((def\w*|let\*?|if|when|unless|cond|lambda|setq|setf|require|ns|println|print|format|loop|progn)\b/];
const CODE_ML: CodeCheck[] = [
  /^let\s+(rec\s+)?[\w']+.*=/,
  /^(open|module|type|exception)\s+[A-Z]\w*/,
  /^\|\s*[\w'_]+.*->/,
  /^(printf|printfn|print_endline|Printf\.\w+)\b/,
];
const CODE_PASCAL: CodeCheck[] = [/;\s*$/, /^(begin|end\.?|var|procedure|function|program|uses)\b/i, /^\w+\s*:=/];
const CODE_HTML: CodeCheck[] = [/^<\/?[a-zA-Z][\w-]*(\s[^>]*)?\/?>/];
// Separators and names use disjoint characters, so the repetition cannot backtrack exponentially.
const CODE_CSS: CodeCheck[] = [/^[.#]?[\w-]+(?:[\s,>+~:]+[.#]?[\w-]+)*\s*\{/, /^[\w-]+\s*:\s*[^;]+;\s*$/, /^\}\s*$/];
const CODE_VB: CodeCheck[] = [/^(Dim|Sub|Function|End|If|For|Next|Return|Set|Private|Public|Call)\b/, isCodeAssignment];
const CODE_BAT: CodeCheck[] = [/^set\s+\w+=/i, /^(echo|call|goto|start|cd|del|copy)\s+\S/i];
const CODE_FORTRAN: CodeCheck[] = [
  /^call\s+\w+\s*\(/i,
  /^(integer|real|logical|character|double precision)\b.*::/i,
  /^end\s+(do|if|subroutine|program|function|module)\b/i,
  isCodeAssignment,
];
const CODE_MATLAB: CodeCheck[] = [/;\s*$/, isCodeAssignment, /^(function|end|for|while|if)\b.*$/, /^(disp|plot|fprintf)\(/];
const CODE_ERLANG: CodeCheck[] = [/^-(module|export|import|define|record)\(/, /^\w+\(.*\)\s*->/, /^io:format\(/];
const CODE_LATEX: CodeCheck[] = [/^\\[a-zA-Z]+\*?(\{|\[)/];
const CODE_ADA: CodeCheck[] = [/;\s*$/, /^(procedure|function|begin|end|with|use|package)\b/i];
const CODE_DOCKER: CodeCheck[] = [/^(RUN|FROM|COPY|ADD|ENV|CMD|ENTRYPOINT|EXPOSE|WORKDIR|ARG|USER|LABEL|VOLUME)\s/];
const CODE_PROLOG: CodeCheck[] = [/:-.*\.\s*$/, /^\w+\(.*\)\s*\.\s*$/];
const CODE_R: CodeCheck[] = [/^[\w.]+\s*(<-|=)\s*\S/, /^(library|require|print|cat)\(/, /^[\w.]+\(.*\)\s*$/];
const CODE_JULIA: CodeCheck[] = [/^(function|using|import|struct|module)\s+\w+/, /^(println|print|@show)\b/, ...CODE_SCRIPT];
const CODE_ELIXIR: CodeCheck[] = [/^(def|defp|defmodule|import|alias|use)\s+\w/, /^IO\.\w+\(/, /\|>\s*\w/, ...CODE_SCRIPT];
const CODE_NIM: CodeCheck[] = [/^(proc|let|var|const|import|type)\s+\w+/, /^echo\s/, ...CODE_SCRIPT];
const CODE_ASM: CodeCheck[] = [/^(mov|add|sub|jmp|call|ret|push|pop|cmp|je|jne|lea|xor|and|or|inc|dec|int|syscall)\b/i, /^\w+:\s*$/];
const CODE_PROTO: CodeCheck[] = [/^(message|service|rpc|enum|option|import|syntax)\b.*[{;]\s*$/, /^\w+\s+\w+\s*=\s*\d+;\s*$/];
const CODE_GRAPHQL: CodeCheck[] = [/^(query|mutation|subscription|type|input|fragment)\s+\w+.*\{\s*$/, /^\w+(\(.*\))?\s*\{\s*$/];
const CODE_HCL: CodeCheck[] = [/^(resource|variable|module|provider|data|output|locals)\s+"/, /^\w+\s*=\s*\S/];

// ---------------------------------------------------------------------------------------------------------------
// Lexer presets

const C_STYLE: Pick<LanguageSpec, "lexer" | "line" | "block" | "docPrefixes"> = {
  lexer: "generic",
  line: ["//"],
  block: [C_BLOCK],
  docPrefixes: C_DOC,
};
const C_STYLE_NESTED: typeof C_STYLE = { ...C_STYLE, block: [C_BLOCK_NESTED] };

// ---------------------------------------------------------------------------------------------------------------
// The language table. Keys are VS Code language ids.

const SPECS = new Map<string, LanguageSpec>();

function define(ids: string[], spec: LanguageSpec): void {
  for (const id of ids) SPECS.set(id, spec);
}

// Original five (plus C++) keep their tuned behavior.
define(["rust"], {
  name: "Rust",
  ...C_STYLE_NESTED,
  strings: [DQ_ML],
  charLiteral: RUST_CHAR,
  special: rustRawString,
  nesting: braces(6), control: ctl(["if", "else", "for", "while", "loop", "match"]),
  swallow: [/\bErr\(\s*_\w*\s*\)\s*=>\s*(?:\{\s*\}|\(\))/g], codeLike: CODE_RUST,
});
define(["python"], {
  name: "Python",
  lexer: "python",
  nesting: indent(4, 6),
  control: CONTROL_PYTHON,
  swallow: SWALLOW_PYTHON,
  codeLike: CODE_PYTHON,
});
define(["haskell"], { name: "Haskell", lexer: "haskell", nesting: indent(2, 15), codeLike: CODE_HASKELL });
define(["java"], {
  name: "Java",
  ...C_STYLE,
  strings: [TRIPLE_DQ, DQ],
  charLiteral: C_CHAR,
  nesting: braces(6),
  control: CONTROL_C,
  swallow: [SWALLOW_CATCH],
  codeLike: CODE_JAVA,
});
define(["c"], {
  name: "C",
  ...C_STYLE,
  strings: [DQ],
  charLiteral: C_CHAR,
  nesting: braces(5),
  control: CONTROL_C,
  codeLike: CODE_C,
});
define(["cpp", "cuda-cpp", "objective-c", "objective-cpp", "hlsl", "glsl", "shaderlab"], {
  name: "C++ / Objective-C / CUDA / Shader",
  ...C_STYLE,
  strings: [DQ],
  charLiteral: C_CHAR,
  nesting: braces(6), control: CONTROL_C,
  swallow: [SWALLOW_CATCH], codeLike: CODE_C,
});

// Web
define(["javascript", "javascriptreact", "typescript", "typescriptreact"], {
  name: "JavaScript / TypeScript",
  ...C_STYLE,
  strings: [DQ, SQ, BACKTICK],
  special: jsRegexLiteral,
  nesting: braces(6), control: CONTROL_C,
  swallow: SWALLOW_JS, codeLike: CODE_JS,
});
define(["vue", "svelte", "astro"], {
  name: "Vue / Svelte / Astro",
  lexer: "generic",
  line: ["//"],
  lineNeedsBoundary: true,
  block: [{ open: "<!--", close: "-->" }, C_BLOCK],
  docPrefixes: C_DOC,
  strings: [DQ, BACKTICK],
  nesting: null,
  codeLike: [...CODE_HTML, ...CODE_JS],
});
define(["html", "xml", "xsl", "svg"], {
  name: "HTML / XML",
  lexer: "generic",
  block: [{ open: "<!--", close: "-->" }],
  strings: [DQ_RAW],
  nesting: null,
  codeLike: CODE_HTML,
  requireComments: false,
});
define(["css"], {
  name: "CSS",
  lexer: "generic",
  block: [C_BLOCK],
  strings: [DQ, SQ],
  nesting: braces(4),
  codeLike: CODE_CSS,
  requireComments: false,
});
define(["scss", "less", "stylus"], {
  name: "SCSS / Less",
  lexer: "generic",
  line: ["//"],
  lineNeedsBoundary: true,
  block: [C_BLOCK],
  strings: [DQ, SQ],
  nesting: braces(5),
  codeLike: CODE_CSS,
  requireComments: false,
});
define(["php"], {
  name: "PHP",
  ...C_STYLE,
  line: ["//", "#"],
  strings: [DQ_ML, SQ_ML],
  nesting: braces(6), control: ctl([...C_CONTROL, "foreach", "elseif"]),
  swallow: [SWALLOW_CATCH], codeLike: CODE_PHP,
});

// C-family and JVM
define(["go"], {
  name: "Go",
  ...C_STYLE,
  strings: [DQ, BACKTICK_RAW],
  charLiteral: C_CHAR,
  nesting: braces(5),
  control: ctl(["if", "else", "for", "switch", "select"]),
  swallow: [/\bif\s+err\s*!=\s*nil\s*\{\s*\}/g],
  codeLike: CODE_GO,
});
define(["csharp"], {
  name: "C#",
  ...C_STYLE,
  strings: [TRIPLE_DQ_RAW, DQ],
  charLiteral: C_CHAR,
  special: csharpVerbatimString,
  nesting: braces(6), control: ctl([...C_CONTROL, "foreach"]),
  swallow: [SWALLOW_CATCH], codeLike: CODE_CSHARP,
});
define(["kotlin"], {
  name: "Kotlin",
  ...C_STYLE_NESTED,
  strings: [TRIPLE_DQ_RAW, DQ],
  charLiteral: C_CHAR,
  nesting: braces(6),
  control: ctl([...C_CONTROL, "when"]),
  swallow: [SWALLOW_CATCH],
  codeLike: CODE_JVM,
});
define(["scala"], {
  name: "Scala",
  ...C_STYLE_NESTED,
  strings: [TRIPLE_DQ_RAW, DQ],
  charLiteral: SINGLE_CHAR,
  nesting: braces(6),
  control: ctl(C_CONTROL, { opener: /\bmatch$/ }),
  swallow: [SWALLOW_CATCH, /\bcatch\s*\{\s*case\s+_\s*(?::\s*[\w.]+\s*)?=>\s*(?:\(\)\s*)?\}/g],
  codeLike: CODE_JVM,
});
define(["groovy"], {
  name: "Groovy",
  ...C_STYLE,
  strings: [TRIPLE_DQ, TRIPLE_SQ, DQ, SQ],
  nesting: braces(6),
  control: CONTROL_C,
  swallow: [SWALLOW_CATCH],
  codeLike: CODE_JVM,
});
define(["swift"], {
  name: "Swift",
  ...C_STYLE_NESTED,
  strings: [TRIPLE_DQ, DQ],
  nesting: braces(6),
  control: ctl([...C_CONTROL, "guard", "repeat"]),
  swallow: [SWALLOW_CATCH],
  codeLike: CODE_SWIFT,
});
define(["dart"], {
  name: "Dart",
  ...C_STYLE_NESTED,
  strings: [TRIPLE_DQ, TRIPLE_SQ, DQ, SQ],
  nesting: braces(6),
  control: CONTROL_C,
  swallow: [SWALLOW_CATCH],
  codeLike: [...CODE_JS],
});
define(["zig", "odin", "v", "gleam", "haxe", "solidity", "verilog", "systemverilog", "d", "apex"], {
  name: "Zig / Odin / V / Gleam / Haxe / Solidity / Verilog / D",
  ...C_STYLE,
  strings: [DQ, SQ],
  nesting: braces(6), control: ctl([...C_CONTROL, "case"]),
  swallow: [SWALLOW_CATCH], codeLike: CODE_CLIKE,
});
define(["proto", "proto3"], { name: "Protocol Buffers", ...C_STYLE, strings: [DQ, SQ], nesting: braces(4), codeLike: CODE_PROTO });

// Python-like
define(["cython", "mojo", "starlark", "bazel", "gdscript"], {
  name: "Cython / Mojo / Starlark / GDScript",
  lexer: "python",
  nesting: indent(4, 6), control: CONTROL_PYTHON,
  swallow: SWALLOW_PYTHON, codeLike: CODE_PYTHON,
});

// Haskell-like
define(["elm", "purescript", "idris", "agda"], { name: "Elm / PureScript / Idris / Agda", lexer: "haskell", nesting: indent(2, 15), codeLike: CODE_HASKELL });

// Hash-comment scripting languages
define(["shellscript", "zsh", "bash", "fish"], {
  name: "Shell",
  lexer: "generic",
  line: ["#"],
  lineNeedsBoundary: true,
  strings: [DQ_ML, SQ_RAW_ML],
  nesting: indent(2, 10), control: ctl(["if", "elif", "else", "for", "while", "until", "case", "select"], {
    bracesAreBlocks: true,
    functions: /^(?:function\s+(?<name>[\w-]+)|(?<name2>[\w-]+)\s*\(\s*\))/,
  }),
  codeLike: CODE_SHELL,
});
define(["ruby"], {
  name: "Ruby",
  lexer: "generic",
  line: ["#"],
  block: [{ open: "=begin", close: "\n=end", atLineStart: true }],
  strings: [DQ_ML, SQ_ML],
  nesting: indent(2, 8), control: CONTROL_RUBY,
  swallow: SWALLOW_RUBY, codeLike: CODE_SCRIPT,
});
define(["crystal"], {
  name: "Crystal",
  lexer: "generic",
  line: ["#"],
  strings: [DQ_ML],
  charLiteral: SINGLE_CHAR,
  nesting: indent(2, 8),
  control: CONTROL_RUBY,
  swallow: SWALLOW_RUBY,
  codeLike: CODE_SCRIPT,
});
define(["perl", "perl6", "raku"], {
  name: "Perl",
  lexer: "generic",
  line: ["#"],
  lineNeedsBoundary: true,
  block: ["=pod", "=head1", "=head2", "=begin", "=over", "=item", "=for", "=encoding"].map((open) => ({
    open,
    close: "\n=cut",
    atLineStart: true,
  })),
  strings: [DQ_ML, SQ_ML],
  nesting: braces(6), control: ctl([...C_CONTROL, "elsif", "unless", "until", "foreach"]),
  codeLike: CODE_SCRIPT,
});
define(["r"], {
  name: "R",
  lexer: "generic",
  line: ["#"],
  strings: [DQ_ML, SQ_ML, BACKTICK_RAW],
  nesting: braces(6),
  control: ctl(["if", "else", "for", "while", "repeat"]),
  codeLike: CODE_R,
});
define(["julia"], {
  name: "Julia",
  lexer: "generic",
  line: ["#"],
  block: [{ open: "#=", close: "=#", nested: true }],
  strings: [TRIPLE_DQ, DQ_ML],
  charLiteral: SINGLE_CHAR,
  transposeQuote: true,
  nesting: indent(4, 6), control: ctl(["if", "elseif", "else", "for", "while", "try", "catch", "finally"], { functions: /^function\s+(?<name>[\w.!]+)/ }),
  codeLike: CODE_JULIA,
});
define(["elixir"], {
  name: "Elixir",
  lexer: "generic",
  line: ["#"],
  strings: [TRIPLE_DQ, TRIPLE_SQ, DQ_ML, SQ_ML],
  nesting: indent(2, 10), control: ctl(["if", "unless", "else", "cond", "case", "with", "for", "try", "rescue", "catch", "after", "receive"], {
    functions: /^defp?\s+(?<name>[\w!?]+)/,
  }),
  swallow: [/\brescue\s+_\w*\s*->\s*(?:nil|:ok)\b/g], codeLike: CODE_ELIXIR,
});
define(["nim"], {
  name: "Nim",
  lexer: "generic",
  line: ["#"],
  block: [{ open: "#[", close: "]#", nested: true }],
  docPrefixes: ["##"],
  strings: [TRIPLE_DQ, DQ],
  charLiteral: SINGLE_CHAR,
  nesting: indent(2, 12), control: ctl(["if", "elif", "else", "when", "case", "of", "for", "while", "try", "except", "finally", "block"], {
    branches: ["of"],
    functions: /^(?:proc|func|method|iterator)\s+(?<name>`?[\w=]+)/,
  }),
  codeLike: CODE_NIM,
});
define(["coffeescript"], {
  name: "CoffeeScript",
  lexer: "generic",
  line: ["#"],
  block: [{ open: "###", close: "###" }],
  strings: [TRIPLE_DQ, TRIPLE_SQ, DQ, SQ, BACKTICK],
  nesting: indent(2, 12), control: ctl(["if", "else", "unless", "for", "while", "until", "loop", "switch", "try", "catch", "finally"], {
    functions: /^(?:(?<name>[\w.@]+)\s*[:=]\s*)?(?:\([^)]*\)\s*)?[-=]>\s*$/,
  }),
  codeLike: CODE_SCRIPT,
});
define(["powershell"], {
  name: "PowerShell",
  lexer: "generic",
  line: ["#"],
  lineNeedsBoundary: true,
  block: [{ open: "<#", close: "#>" }],
  strings: [{ open: '"', close: '"', escape: "`", multiline: true }, SQ_RAW_ML],
  nesting: braces(6), control: ctl([...C_CONTROL, "elseif", "foreach", "until"], { ignoreCase: true }),
  swallow: [SWALLOW_CATCH], codeLike: CODE_POWERSHELL,
});
define(["makefile", "cmake"], {
  name: "Makefile / CMake",
  lexer: "generic",
  line: ["#"],
  block: [{ open: "#[[", close: "]]" }],
  strings: [],
  nesting: null,
  codeLike: [],
  requireComments: false,
});
define(["dockerfile"], {
  name: "Dockerfile",
  lexer: "generic",
  lineAtLineStart: ["#"],
  strings: [],
  nesting: null,
  codeLike: CODE_DOCKER,
  requireComments: false,
});
define(["yaml", "toml", "ini", "properties", "dotenv"], {
  name: "YAML / TOML / INI",
  lexer: "generic",
  line: ["#"],
  lineAtLineStart: [";"],
  lineNeedsBoundary: true,
  strings: [TRIPLE_DQ, TRIPLE_SQ, DQ, SQ_RAW],
  nesting: null,
  codeLike: [],
  requireComments: false,
});
define(["graphql"], { name: "GraphQL", lexer: "generic", line: ["#"], strings: [TRIPLE_DQ, DQ], nesting: null, codeLike: CODE_GRAPHQL, requireComments: false });
define(["nix"], { name: "Nix", lexer: "generic", line: ["#"], block: [C_BLOCK], strings: [DQ_ML, { open: "''", close: "''", multiline: true }], nesting: null, codeLike: CODE_SCRIPT });
define(["terraform", "hcl"], { name: "Terraform / HCL", lexer: "generic", line: ["#", "//"], block: [C_BLOCK], strings: [DQ], nesting: null, codeLike: CODE_HCL, requireComments: false });

// Double-dash languages
define(["sql", "plsql", "mysql", "postgres", "pgsql"], {
  name: "SQL",
  lexer: "generic",
  line: ["--"],
  block: [C_BLOCK],
  strings: [SQ_RAW_ML, DQ_RAW],
  nesting: null,
  codeLike: CODE_SQL,
});
define(["lua"], {
  name: "Lua",
  lexer: "generic",
  line: ["--"],
  strings: [DQ, SQ],
  special: luaLongBrackets,
  nesting: indent(2, 10),
  control: ctl(["if", "elseif", "else", "for", "while", "repeat"], { functions: /^(?:local\s+)?function\s+(?<name>[\w.:]+)|^(?:local\s+)?(?<name2>[\w.]+)\s*=\s*function\b/ }),
  codeLike: CODE_LUA,
});
define(["ada", "vhdl"], { name: "Ada / VHDL", lexer: "generic", line: ["--"], strings: [DQ_RAW], nesting: indent(3, 8), control: ctl(["if", "elsif", "else", "for", "while", "loop", "case", "select", "process"], {
    ignoreCase: true,
    functions: /^(?:overriding\s+)?(?:procedure|function)\s+(?<name>\w+)/i,
  }), codeLike: CODE_ADA });

// Lisp family
define(["clojure", "lisp", "commonlisp", "scheme", "racket", "fennel", "emacs-lisp"], {
  name: "Lisp / Clojure / Scheme / Racket",
  lexer: "generic",
  line: [";"],
  block: [{ open: "#|", close: "|#", nested: true }],
  strings: [DQ_ML],
  nesting: null,
  codeLike: CODE_LISP,
});

// ML family and Pascal
define(["ocaml", "sml", "reason"], {
  name: "OCaml / SML",
  lexer: "generic",
  block: [{ open: "(*", close: "*)", nested: true }],
  docPrefixes: ["(**"],
  strings: [DQ_ML],
  charLiteral: SINGLE_CHAR,
  nesting: indent(2, 12),
  codeLike: CODE_ML,
});
define(["fsharp"], {
  name: "F#",
  lexer: "generic",
  line: ["//"],
  block: [{ open: "(*", close: "*)", nested: true }],
  docPrefixes: ["///"],
  strings: [TRIPLE_DQ_RAW, DQ_ML],
  charLiteral: SINGLE_CHAR,
  nesting: indent(4, 8),
  codeLike: CODE_ML,
});
define(["pascal", "objectpascal", "delphi"], {
  name: "Pascal / Delphi",
  lexer: "generic",
  line: ["//"],
  block: [{ open: "(*", close: "*)" }, { open: "{", close: "}" }],
  strings: [SQ_RAW],
  nesting: indent(2, 10),
  codeLike: CODE_PASCAL,
});

// Percent-comment languages
define(["erlang"], { name: "Erlang", lexer: "generic", line: ["%"], strings: [DQ_ML], nesting: indent(4, 8), codeLike: CODE_ERLANG });
define(["matlab", "octave"], {
  name: "MATLAB / Octave",
  lexer: "generic",
  line: ["%", "#"],
  block: [{ open: "%{", close: "%}", atLineStart: true }],
  strings: [DQ, SQ_RAW],
  transposeQuote: true,
  nesting: indent(4, 6), control: ctl(["if", "elseif", "else", "for", "parfor", "while", "switch", "try", "catch"], {
    functions: /^function\s+(?:\[?[\w,\s]*\]?\s*=\s*)?(?<name>\w+)/,
  }),
  codeLike: CODE_MATLAB,
});
define(["prolog"], { name: "Prolog", lexer: "generic", line: ["%"], block: [C_BLOCK], strings: [DQ, SQ], nesting: null, codeLike: CODE_PROLOG });
define(["latex", "tex", "bibtex"], {
  name: "LaTeX",
  lexer: "generic",
  line: ["%"],
  lineEscapable: true,
  strings: [],
  nesting: null,
  codeLike: CODE_LATEX,
  requireComments: false,
});

// Other line-comment styles
define(["vb", "vba"], { name: "Visual Basic", lexer: "generic", line: ["'"], lineAtLineStart: ["REM"], strings: [DQ_RAW], nesting: indent(4, 6), control: ctl(["if", "elseif", "else", "for", "while", "do", "select", "try", "catch", "finally"], {
    ignoreCase: true,
    functions: /^(?:(?:public|private|friend|protected|shared|overrides|overridable|static|async)\s+)*(?:sub|function)\s+(?<name>\w+)/i,
  }), codeLike: CODE_VB });
define(["bat"], { name: "Batch", lexer: "generic", lineAtLineStart: ["::", "REM", "@REM"], strings: [], nesting: null, codeLike: CODE_BAT, requireComments: false });
define(["fortran", "fortran-modern", "FortranFreeForm", "fortran_free-form"], {
  name: "Fortran",
  lexer: "generic",
  line: ["!"],
  strings: [DQ_RAW, SQ_RAW],
  nesting: indent(2, 10), control: ctl(["if", "else", "elseif", "do", "select", "where", "forall"], {
    ignoreCase: true,
    functions: /^(?!end\b)(?:[\w(),*=\s]*\s)?(?:subroutine|function)\s+(?<name>\w+)/i,
  }),
  codeLike: CODE_FORTRAN,
});
define(["asm", "nasm", "arm", "riscv", "mips"], { name: "Assembly", lexer: "generic", line: [";", "#"], strings: [DQ], nesting: null, codeLike: CODE_ASM });

// ---------------------------------------------------------------------------------------------------------------

/**
 * Returns the spec of a VS Code language id.
 *
 * @param id - A VS Code language id such as `"rust"`.
 * @returns The spec, or `undefined` if the language is not supported.
 */
export function getSpec(id: string): LanguageSpec | undefined {
  return SPECS.get(id);
}

/**
 * Checks whether Code Judge can judge a language.
 *
 * @param id - A VS Code language id such as `"rust"`.
 * @returns True if the language is supported.
 */
export function isSupported(id: string): boolean {
  return SPECS.has(id);
}

/** All supported VS Code language ids. */
export function supportedLanguageIds(): string[] {
  return [...SPECS.keys()];
}

/** All language groups with their display names and ids, for documentation. */
export function languageGroups(): Array<{ name: string; ids: string[] }> {
  const groups = new Map<LanguageSpec, string[]>();
  for (const [id, spec] of SPECS) groups.set(spec, [...(groups.get(spec) ?? []), id]);
  return [...groups].map(([spec, ids]) => ({ name: spec.name, ids }));
}

/**
 * Splits a source file into comments and code.
 *
 * @param src - The full source text.
 * @param id - A supported VS Code language id.
 * @returns The comments and the source with comments and literals blanked out.
 */
export function lex(src: string, id: string): LexResult {
  const spec = getSpec(id);
  if (!spec) throw new Error(`Unsupported language: ${id}`);
  return lexWithSpec(src, spec);
}
