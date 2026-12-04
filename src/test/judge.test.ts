import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_SOURCE_LENGTH, changedLines, isJudgeable, judgeSource, madeWorse, sanitizeOptions } from "../judge";

const SAMPLES: Array<[string, string]> = [
  ["hello.rs", "rust"],
  ["hello.py", "python"],
  ["Hello.hs", "haskell"],
  ["Hello.java", "java"],
  ["hello.c", "c"],
];

const sample = (file: string) => readFileSync(join(__dirname, "..", "..", "samples", file), "utf8");
const rules = (text: string, lang: string, opts = {}) => judgeSource(text, lang, opts).findings.map((f) => f.rule);

for (const [file, lang] of SAMPLES) {
  test(`${file}: clean sample is not ass`, () => {
    const verdict = judgeSource(sample(file), lang);
    assert.equal(verdict.isAss, false, JSON.stringify(verdict.findings, null, 2));
    assert.equal(verdict.score, 0, JSON.stringify(verdict.findings, null, 2));
  });

  test(`${file}: a 67 anywhere makes it ass`, () => {
    const verdict = judgeSource(sample(file) + "\nx67\n", lang);
    assert.equal(verdict.isAss, true);
    assert.equal(verdict.fatal, true);
    assert.equal(verdict.findings[0].rule, "sixty-seven");
  });
}

test("67 inside a comment or string is still fatal, even with comment checks off", () => {
  assert.equal(judgeSource("// version 1.67\nint x;", "c", { checkComments: false }).isAss, true);
  assert.equal(judgeSource('s = "abc67"\n', "python").isAss, true);
  assert.equal(judgeSource("main = print 1067\n", "haskell").isAss, true);
});

test("comment rules: TODO, desperate comments, commented-out code", () => {
  const src = [
    "def f(x):",
    "    # TODO handle negatives",
    "    # idk why this works",
    "    # y = compute(x)",
    "    # print(x)",
    '    """Example: y = compute(x)"""',
    "    return x",
  ].join("\n");
  const found = rules(src, "python");
  assert.equal(found.filter((r) => r === "todo-comment").length, 1);
  assert.equal(found.filter((r) => r === "desperate-comment").length, 1);
  assert.equal(found.filter((r) => r === "commented-out-code").length, 2, "docstrings must not count as commented-out code");
});

test("comment rules per language detect commented-out code", () => {
  assert.ok(rules("// let x = 5;\nfn main() {}", "rust").includes("commented-out-code"));
  assert.ok(rules("// System.out.println(x);\nclass A {}", "java").includes("commented-out-code"));
  assert.ok(rules("/* free(ptr); */\nint x;", "c").includes("commented-out-code"));
  assert.ok(rules("-- import Data.List\nmain = pure ()", "haskell").includes("commented-out-code"));
  assert.ok(!rules("// Explains why we sort first.\nfn main() {}", "rust").includes("commented-out-code"));
  assert.ok(!rules("# v_k = sum_i x_i^2 * exp(2 * d)\nx = 1", "python").includes("commented-out-code"));
  assert.ok(!rules("# alpha = softplus(z) + 1.0 ensures values >= 1\nx = 1", "python").includes("commented-out-code"));
  assert.ok(rules('# name = "two words"\nx = 1', "python").includes("commented-out-code"));
});

test("checkComments: false disables comment rules", () => {
  const found = rules("// TODO wtf\n// x = 1;\nint y;", "c", { checkComments: false });
  assert.deepEqual(found, []);
});

test("a file without any comments is penalized", () => {
  const src = Array.from({ length: 65 }, (_, i) => `x${i} = ${i}`).join("\n");
  assert.ok(rules(src, "python").includes("no-comments"));
});

test("diagnostics add up to an ass verdict", () => {
  const diagnostics = Array.from({ length: 4 }, (_, i) => ({ severity: "error" as const, line: i, message: "boom" }));
  const verdict = judgeSource("int x;", "c", { diagnostics });
  assert.equal(verdict.score, 12);
  assert.equal(verdict.isAss, true);
});

/** `n` nested blocks in a function, each opened by `header(i)`. */
const nestedC = (n: number, header: (i: number) => string = () => "if (a) {") =>
  "void f() {\n" + Array.from({ length: n }, (_, i) => header(i)).join("\n") + "\nx();\n" + "}\n".repeat(n + 1);
const nestedFindings = (text: string, lang: string, opts = {}) =>
  judgeSource(text, lang, { checkComments: false, ...opts }).findings.filter((f) => f.rule === "nested-control-flow");
const nestedPoints = (text: string, lang: string, opts = {}) =>
  judgeSource(text, lang, { checkComments: false, ...opts }).totals.find((t) => t.rule === "nested-control-flow")?.points ?? 0;

test("nested control flow: 5 levels are fine, every level beyond costs one point more", () => {
  assert.equal(nestedPoints(nestedC(5), "c"), 0);
  assert.equal(nestedPoints(nestedC(6), "c"), 1);
  assert.equal(nestedPoints(nestedC(7), "c"), 1 + 2);
  assert.equal(nestedPoints(nestedC(8), "c"), 1 + 2 + 3);
  const tooDeep = judgeSource(nestedC(10), "c", { checkComments: false });
  assert.equal(tooDeep.totals.find((t) => t.rule === "nested-control-flow")?.points, 10, "capped at 10");
  assert.equal(tooDeep.isAss, true, "deep enough nesting alone is ass");
  const [finding] = nestedFindings(nestedC(6), "c");
  assert.equal(finding.line, 6);
  assert.equal(finding.message, '"if" nested 6 levels deep (max 5)');
});

test("nested control flow: all kinds of control structures count", () => {
  const kinds = ["for (;;) {", "while (a) {", "do {", "switch (a) {", "try {", "if (a) {"];
  assert.equal(nestedPoints(nestedC(6, (i) => kinds[i]), "c"), 1);
});

test("nested control flow: functions, classes, objects and lambdas do not count", () => {
  const js = [
    "class A {",
    "  m() {",
    "    const o = { a: { b: { c: { d: { e: 1 } } } } };",
    "    arr.forEach((x) => {",
    "      list.map((y) => {",
    "        if (y) {",
    "          if (xs.some((z) => {",
    "            return z;",
    "          })) {",
    "            call(function () {",
    "              go();",
    "            });",
    "          }",
    "        }",
    "      });",
    "    });",
    "  }",
    "}",
  ].join("\n");
  assert.deepEqual(nestedFindings(js, "javascript"), []);
});

test("nested control flow: else, else if and catch belong to their if and try", () => {
  const branches = "if (b) {\n} else if (c) {\n} else {\n}\ntry {\n} catch (e) {\n} finally {\n}";
  assert.equal(nestedPoints(nestedC(5, (i) => (i === 4 ? "if (a) {\n" + branches : "if (a) {")), "javascript"), 2, "one if and one try at depth 6");
  const chain = "function f() {\n  if (a) {\n" + "  } else if (b) {\n".repeat(10) + "  }\n}\n";
  assert.deepEqual(nestedFindings(chain, "javascript"), []);
});

test("nested control flow: brace styles and headers of different languages", () => {
  const allman = "void f()\n{\n" + Array.from({ length: 6 }, () => "if (a)\n{").join("\n") + "\nx();\n" + "}\n".repeat(7);
  assert.equal(nestedPoints(allman, "c"), 1, "brace on its own line");
  const go = "func f() {\n" + Array.from({ length: 6 }, (_, i) => (i % 2 ? "if v, ok := m[k]; ok {" : "for i := 0; i < n; i++ {")).join("\n") + "\n}\n".repeat(7);
  assert.equal(nestedPoints(go, "go"), 1, "Go init statements");
  const rust = "fn f() {\n if a\n  && b {\n  let v = match x {\n   _ => loop {\n    while c {\n     for i in 0..3 {\n      if d { y(); }\n     }\n    }\n   }\n  };\n }\n}\n";
  assert.equal(nestedPoints(rust, "rust"), 1, "multi-line conditions, match as an expression and in match arms");
  const kotlin = "fun f() {\n if (a) {\n  for (x in y) {\n   while (b) {\n    val r = when (x) {\n     1 -> if (c) {\n       try {\n        z()\n       } catch (e: E) {}\n      } else {}\n     else -> 0\n    }\n   }\n  }\n }\n}\n";
  assert.equal(nestedPoints(kotlin, "kotlin"), 1, "when branches");
  const scala = "def f() = {\n if (a) {\n  for (x <- y) {\n   x match {\n    case 1 => while (b) {\n      if (c) {\n       if (d) {\n        z()\n       }\n      }\n     }\n   }\n  }\n }\n}\n";
  assert.equal(nestedPoints(scala, "scala"), 1, "x match {");
  assert.equal(nestedPoints("void f() {\n  const char *s = \"if (a) { if (b) { if (c) { if (d) { if (e) { if (f) {\";\n}\n", "c"), 0, "strings are ignored");
});

test("nested control flow in Python: indentation, with, def and continuation lines", () => {
  const py = (headers: string[]) =>
    "def f():\n" + headers.map((h, i) => "    ".repeat(i + 1) + h).join("\n") + "\n" + "    ".repeat(headers.length + 1) + "pass\n";
  assert.equal(nestedPoints(py(["if a:", "for x in y:", "while b:", "try:", "if c:"]), "python"), 0);
  assert.equal(nestedPoints(py(["if a:", "for x in y:", "while b:", "try:", "if c:", "async for z in w:"]), "python"), 1);
  assert.equal(nestedPoints(py(["if a:", "for x in y:", "with open(p) as fh:", "while b:", "try:", "if c:"]), "python"), 0, "with is not control flow");
  assert.equal(nestedPoints(py(["class A:", "def g(self):", "def h():", "if a:", "if b:", "if c:"]), "python"), 0);
  const elifs = "def f():\n    if a:\n        pass\n" + "    elif b:\n        pass\n".repeat(8) + "    else:\n        pass\n";
  assert.equal(nestedPoints(elifs, "python"), 0);
  const continuation = "def f():\n    if a:\n        result = call(\n" + " ".repeat(40) + "if_value,\n        )\n";
  assert.equal(nestedPoints(continuation, "python"), 0);
});

const statements = (n: number, indent = "  ") => Array.from({ length: n }, (_, i) => `${indent}x${i} = f(${i});`).join("\n");
const longFunctions = (text: string, lang: string, opts = {}) =>
  judgeSource(text, lang, { checkComments: false, ...opts })
    .findings.filter((f) => f.rule === "long-function")
    .map((f) => `${f.line + 1}: ${f.message}`);

test("long functions: 150 lines of code are fine, then 2 points per started 50 lines", () => {
  const fn = (n: number) => `function a(x) {\n${statements(n)}\n}\n`;
  assert.deepEqual(longFunctions(fn(150), "javascript"), []);
  assert.deepEqual(longFunctions(fn(151), "javascript"), ['1: function "a" has 151 lines of code (max 150)']);
  const points = (n: number) => judgeSource(fn(n), "javascript", { checkComments: false }).totals.find((t) => t.rule === "long-function")?.points;
  assert.equal(points(200), 2);
  assert.equal(points(201), 4);
  assert.equal(points(1000), 6, "capped");
});

test("long functions: blank lines, comments and docstrings do not count", () => {
  const commented = "function a() {\n" + statements(150).split("\n").map((l) => `${l}\n\n  // why`).join("\n") + "\n}\n";
  assert.deepEqual(longFunctions(commented, "javascript"), []);
  const docstring = 'def f():\n    """\n' + "    doc line\n".repeat(200) + '    """\n' + statements(150, "    ") + "\n";
  assert.deepEqual(longFunctions(docstring, "python"), []);
});

test("long functions: recognized in many shapes", () => {
  const body = statements(151);
  const cases: Array<[string, string, string]> = [
    [`class A {\n  async load(id) {\n${body}\n  }\n}\n`, "typescript", "load"],
    [`const handler = async (req, res) => {\n${body}\n};\n`, "javascript", "handler"],
    [`function a(\n  x,\n  y,\n) {\n${body}\n}\n`, "javascript", "a"],
    [`int main(void)\n{\n${body}\n}\n`, "c", "main"],
    [`class A {\n  public static void main(String[] args) throws IOException {\n${body}\n  }\n}\n`, "java", "main"],
    [`func (r *Repo) Load(id int) (T, error) {\n${body}\n}\n`, "go", "Load"],
    [`fn load(id: u32) -> Result<T, E> {\n${body}\n}\n`, "rust", "load"],
    [`A::A(int x) : y(x), z(1) {\n${body}\n}\n`, "cpp", "A"],
    [`def load(x):\n${statements(151, "    ")}\nprint(1)\n`, "python", "load"],
    [`def load\n${body}\nend\n`, "ruby", "load"],
    [`deploy() {\n${body}\n}\n`, "shellscript", "deploy"],
    [`local function f()\n${body}\nend\n`, "lua", "f"],
  ];
  for (const [src, lang, name] of cases) {
    assert.deepEqual(longFunctions(src, lang).map((f) => f.replace(/^\d+: /, "")), [`function "${name}" has 151 lines of code (max 150)`], `${lang}: ${name}`);
  }
});

test("long functions: classes, objects, control flow, callbacks and bundle wrappers are not functions", () => {
  const body = statements(300);
  assert.deepEqual(longFunctions(`class A {\n${body}\n}\n`, "javascript"), []);
  assert.deepEqual(longFunctions(`if (a) {\n${body}\n}\n`, "javascript"), []);
  assert.deepEqual(longFunctions(`describe("x", () => {\n${body}\n});\n`, "javascript"), [], "test suites are callbacks");
  assert.deepEqual(longFunctions(`(function () {\n${body}\n})();\n`, "javascript"), [], "IIFE");
  assert.deepEqual(longFunctions(`},{"./a":1}],8:[function(require,module,exports){\n${body}\n}`, "javascript"), [], "browserify module");
  assert.deepEqual(longFunctions(`x = {};\n})(function (require, exports) {\n${body}\n});\n`, "javascript"), [], "UMD wrapper");
  const afterIife = `})(State || (State = {}));\nfunction create() {\n${statements(151)}\n}\n`;
  assert.deepEqual(longFunctions(afterIife, "javascript"), ['2: function "create" has 151 lines of code (max 150)']);
});

test("maxFunctionLength changes the limit", () => {
  assert.deepEqual(longFunctions(`function a() {\n${statements(30)}\n}\n`, "javascript", { maxFunctionLength: 20 }), [
    '1: function "a" has 30 lines of code (max 20)',
  ]);
});

test("maxNesting changes the limit", () => {
  assert.equal(nestedPoints(nestedC(3), "c", { maxNesting: 2 }), 1);
  assert.equal(nestedPoints(nestedC(8), "c", { maxNesting: 8 }), 0);
});

test("mixed tabs and spaces are penalized", () => {
  assert.ok(rules("int f() {\n\treturn 1;\n}\nint g() {\n    return 2;\n}\n", "c").includes("mixed-indentation"));
});

test("long lines are penalized and capped", () => {
  const src = Array.from({ length: 20 }, () => "x".repeat(130)).join("\n");
  const verdict = judgeSource(src, "rust", { checkComments: false });
  assert.equal(verdict.totals.find((t) => t.rule === "long-line")?.points, 5);
});

test("sanitizeOptions repairs broken settings", () => {
  assert.deepEqual(sanitizeOptions({ maxScore: "abc", maxLineLength: null, maxNesting: "deep", checkComments: "yes" }), {
    maxScore: 10,
    maxLineLength: 120,
    maxNesting: 5,
    maxFunctionLength: 150,
    checkComments: true,
  });
  assert.equal(sanitizeOptions({ maxNesting: 0 }).maxNesting, 1);
  assert.equal(sanitizeOptions({ maxNesting: 3.6 }).maxNesting, 4);
  assert.equal(sanitizeOptions({ maxScore: 0 }).maxScore, 1, "maxScore 0 would make every file ass");
  assert.equal(sanitizeOptions({ maxScore: -3 }).maxScore, 1);
  assert.equal(sanitizeOptions({ maxScore: Infinity }).maxScore, 10);
  assert.equal(sanitizeOptions({ maxLineLength: 5 }).maxLineLength, 20);
});

test("isJudgeable rejects files over 1 MB", () => {
  assert.equal(isJudgeable("x".repeat(MAX_SOURCE_LENGTH)), true);
  assert.equal(isJudgeable("x".repeat(MAX_SOURCE_LENGTH + 1)), false);
});

test("madeWorse: only a new 67 or a higher score over the limit counts", () => {
  const v = (text: string, maxScore = 2) => ({ text, verdict: judgeSource(text, "python", { maxScore }) });
  const legacy67 = "year = 1967\n";
  assert.equal(madeWorse(v(legacy67), v(legacy67 + "x = 1\n")), false, "editing a file with an old 67");
  assert.equal(madeWorse(v(legacy67), v(legacy67 + "x = 67\n")), true, "adding a second 67");
  assert.equal(madeWorse(v(legacy67), v("year = 1900\nx = 67\n")), false, "moving a 67 is not worse");
  const legacyTodos = "# TODO a\n# TODO b\n# TODO c\nx = 1\n";
  assert.equal(madeWorse(v(legacyTodos), v("# TODO a\n# TODO b\nx = 1\n")), false, "improving an ass file");
  assert.equal(madeWorse(v(legacyTodos), v(legacyTodos + "# TODO d\n")), true, "making an ass file worse");
  assert.equal(madeWorse(v("x = 1\n"), v("# TODO a\n# TODO b\nx = 1\n")), true, "making a clean file ass");
  assert.equal(madeWorse(v("x = 1\n"), v("# TODO a\nx = 1\n")), false, "worse, but below the limit");
  assert.equal(madeWorse({ text: "" }, v("# TODO a\n# TODO b\n")), true, "new file that is ass");
});

test("changedLines finds added and edited lines, not moved ones", () => {
  assert.deepEqual([...changedLines("a\nb\nc\n", "a\nb\nc\n")], []);
  assert.deepEqual([...changedLines("a\nb\nc\n", "x\na\nb\nc\n")], [0], "inserted line at the top shifts the rest");
  assert.deepEqual([...changedLines("a\nb\nc\n", "a\nB\nc\n")], [1]);
  assert.deepEqual([...changedLines("a\nb\n", "b\na\n")], [], "swapped lines are not changed");
  assert.deepEqual([...changedLines("a\n", "a\na\n")], [1], "a duplicated line is new");
});

test("67 variants: hex, spaced, written out in English and German", () => {
  // [line, the part that must be marked]
  const variants: Array<[string, string]> = [
    ["x = 0x43", "0x43"],
    ["0X43;", "0X43"],
    ["6 7", "6 7"],
    ["a = 6  7", "6  7"],
    ["six seven", "six seven"],
    ['name = "SixSeven"', "SixSeven"],
    ["SIX_SEVEN = 1", "SIX_SEVEN"],
    ["six-seven", "six-seven"],
    ["max_six_seven = 2", "six_seven"],
    ["sechs sieben", "sechs sieben"],
    ["SechsSieben()", "SechsSieben"],
  ];
  for (const [line, marked] of variants) {
    const verdict = judgeSource(`x = 1\n${line}\n`, "python");
    assert.equal(verdict.fatal, true, `${line} is not detected`);
    const f = verdict.findings[0];
    assert.equal(f.line, 1);
    assert.equal(line.slice(f.column, (f.column ?? 0) + (f.length ?? 0)), marked, line);
  }
  const notVariants = ["0x431", "0x43a", "[5, 6, 7]", "16 7", "6 72", "1.6 7", "x6 7", "sixteen seven", "six sevens", "sechs siebzig", "seven six", "6\n7"];
  for (const t of notVariants) assert.equal(judgeSource(`${t}\n`, "python").fatal, false, `${JSON.stringify(t)} must not count as 67`);
});

test("67 variants count as a new 67 for madeWorse", () => {
  const v = (text: string) => ({ text, verdict: judgeSource(text, "python") });
  assert.equal(madeWorse(v("x = 1\n"), v("x = 0x43\n")), true);
  assert.equal(madeWorse(v("name = 'six seven'\n"), v("name = 'six seven'\ny = 2\n")), false, "an old variant does not block editing");
  assert.equal(madeWorse(v("year = 1967\n"), v("year = 1967\nmood = 'sechs sieben'\n")), true, "a variant next to an old 67 is new");
});
