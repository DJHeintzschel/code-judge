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

test("deep nesting in C is detected, Python continuation lines are not", () => {
  const c = "void f() {\n" + "{\n".repeat(6) + "x();\n" + "}\n".repeat(7);
  assert.ok(rules(c, "c").includes("deep-nesting"));
  const py = "result = call(\n" + " ".repeat(40) + "argument,\n)\n";
  assert.ok(!rules(py, "python").includes("deep-nesting"));
  const deepPy = Array.from({ length: 8 }, (_, i) => " ".repeat(4 * i) + "if x:").join("\n") + "\n" + " ".repeat(32) + "pass\n";
  assert.ok(rules(deepPy, "python").includes("deep-nesting"));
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
  assert.deepEqual(sanitizeOptions({ maxScore: "abc", maxLineLength: null, checkComments: "yes" }), {
    maxScore: 10,
    maxLineLength: 120,
    checkComments: true,
  });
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
