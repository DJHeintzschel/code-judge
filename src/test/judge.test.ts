import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { judgeSource } from "../judge";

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
