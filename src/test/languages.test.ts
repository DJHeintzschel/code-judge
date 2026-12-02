import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { judgeSource } from "../judge";
import { getSpec, languageGroups, lex, supportedLanguageIds } from "../languages";

const texts = (src: string, id: string) => lex(src, id).comments.map((c) => c.text.trim());
const samplesDir = join(__dirname, "..", "..", "samples");
const samples = readdirSync(samplesDir).map((f) => readFileSync(join(samplesDir, f), "utf8"));

test("every language: 67 is fatal", () => {
  for (const id of supportedLanguageIds()) {
    assert.equal(judgeSource("x = 67\n", id).fatal, true, id);
  }
});

test("every language: lexing never changes length or line count", () => {
  for (const id of supportedLanguageIds()) {
    for (const src of samples) {
      const { code } = lex(src, id);
      assert.equal(code.length, src.length, id);
      assert.equal(code.split("\n").length, src.split("\n").length, id);
    }
  }
});

test("every language group has a name and ids", () => {
  const groups = languageGroups();
  assert.ok(groups.length >= 40, `only ${groups.length} groups`);
  assert.ok(supportedLanguageIds().length >= 100, `only ${supportedLanguageIds().length} ids`);
  for (const id of ["javascript", "typescript", "typescriptreact", "go", "csharp", "kotlin", "swift", "php", "ruby", "shellscript", "sql", "lua", "html", "css", "yaml", "dockerfile"]) {
    assert.ok(getSpec(id), id);
  }
});

for (const [file, id] of [["hello.js", "javascript"], ["hello.ts", "typescript"]] as const) {
  test(`${file}: clean sample is not ass`, () => {
    const verdict = judgeSource(readFileSync(join(samplesDir, file), "utf8"), id);
    assert.equal(verdict.score, 0, JSON.stringify(verdict.findings, null, 2));
  });
}

test("JavaScript: regex literals, template literals and URLs in strings", () => {
  const src = 'const re = /\\/\\//g; // real\nconst t = `a // b ${x}`; const u = "http://x"; /** doc */\nconst d = a / b; // c2';
  assert.deepEqual(texts(src, "javascript"), ["real", "doc", "c2"]);
  assert.deepEqual(texts("return /\\/\\*/.test(s) // after", "typescript"), ["after"]);
});

test("TypeScript: commented-out code", () => {
  const found = judgeSource("// const x = compute(y);\n// console.log(x)\n// Explains the idea.\nlet a = 1;", "typescript").findings;
  assert.equal(found.filter((f) => f.rule === "commented-out-code").length, 2);
});

test("Go: raw strings and rune literals", () => {
  assert.deepEqual(texts("s := `// raw\n/* raw */` // real\nr := '\"' // c2", "go"), ["real", "c2"]);
});

test("C#: verbatim strings", () => {
  assert.deepEqual(texts('var p = @"C:\\dir\\"" // no"; // real', "csharp"), ["real"]);
});

test("Kotlin and Swift: nested block comments and raw strings", () => {
  assert.deepEqual(texts('/* a /* b */ c */ val s = """// no""" // real', "kotlin"), ["a /* b */ c", "real"]);
  assert.deepEqual(texts("/* a /* b */ c */ let x = 1", "swift"), ["a /* b */ c"]);
});

test("Shell: $# is not a comment, # after whitespace is", () => {
  assert.deepEqual(texts('echo ${#arr[@]} $# "# no" \'# no\' # real\n# full line', "shellscript"), ["real", "full line"]);
});

test("Ruby: =begin/=end blocks", () => {
  assert.deepEqual(texts('x = "#{y}" # real\n=begin\nblock\n=end\nputs x', "ruby"), ["real", "block"]);
});

test("Lua: long comments and long strings", () => {
  assert.deepEqual(texts('local s = [[ -- no ]] -- real\n--[[ block\ncomment ]] x = 1\n--[==[ x ]==]', "lua"), ["real", "block\ncomment", "x"]);
});

test("SQL, HTML, CSS, YAML, LaTeX, Batch, OCaml, MATLAB, Julia, Lisp", () => {
  assert.deepEqual(texts("SELECT '-- no' FROM t; -- real\n/* b */", "sql"), ["real", "b"]);
  assert.deepEqual(texts('<a href="http://x">y</a> <!-- real -->', "html"), ["real"]);
  assert.deepEqual(texts('a { content: "/* no */"; } /* real */', "css"), ["real"]);
  assert.deepEqual(texts('key: "a # no" # real\nurl: http://x#frag', "yaml"), ["real"]);
  assert.deepEqual(texts("50\\% done % real", "latex"), ["real"]);
  assert.deepEqual(texts("REM real\n:: also\nremark not a comment", "bat"), ["real", "also"]);
  assert.deepEqual(texts("(* a (* b *) c *) let f 'a = 'x'", "ocaml"), ["a (* b *) c"]);
  assert.deepEqual(texts("y = x'; s = 'it % no'; % real", "matlab"), ["real"]);
  assert.deepEqual(texts("y = A' * b # real\n#= a #= b =# c =#", "julia"), ["real", "a #= b =# c"]);
  assert.deepEqual(texts('(println "; no") ; real\n#| a #| b |# c |#', "clojure"), ["real", "a #| b |# c"]);
});

test("comment rules work for new languages", () => {
  assert.ok(judgeSource("# TODO fix\nputs 1", "ruby").findings.some((f) => f.rule === "todo-comment"));
  assert.ok(judgeSource("-- idk why\nSELECT 1;", "sql").findings.some((f) => f.rule === "desperate-comment"));
  assert.ok(judgeSource("<!-- <div>old</div> -->\n<p>x</p>", "html").findings.some((f) => f.rule === "commented-out-code"));
  assert.ok(judgeSource("// fmt.Println(x)\nfunc main() {}", "go").findings.some((f) => f.rule === "commented-out-code"));
});

test("deep nesting uses braces for JavaScript and indentation for Ruby", () => {
  const js = "function f() {\n" + "{\n".repeat(6) + "x();\n" + "}\n".repeat(7);
  assert.ok(judgeSource(js, "javascript").findings.some((f) => f.rule === "deep-nesting"));
  const rb = Array.from({ length: 10 }, (_, i) => " ".repeat(2 * i) + "if x").join("\n") + "\n";
  assert.ok(judgeSource(rb, "ruby").findings.some((f) => f.rule === "deep-nesting"));
  assert.ok(!judgeSource("a:\n" + "  b:\n".repeat(12), "yaml").findings.some((f) => f.rule === "deep-nesting"));
});

test("config and markup files do not need comments", () => {
  const yaml = Array.from({ length: 80 }, (_, i) => `key${i}: value`).join("\n");
  assert.ok(!judgeSource(yaml, "yaml").findings.some((f) => f.rule === "no-comments"));
});

test("no input makes the judge slow (catastrophic regex backtracking)", () => {
  // These inputs once took exponential time in the CSS pattern for commented-out code.
  const pieces = ["a::", "a:", "a ", "((", "'", '"', "\\", "/*", "{-", "#=", "--", "x=", "a.b", "a_b ", "[", "`", "a,", "->", "a'b ", "<a ", "a-"];
  const wraps: Array<[string, string]> = [["", ""], ["// ", ""], ["# ", ""], ["-- ", ""], ["/* ", " */"], ["<!-- ", " -->"], ["(* ", " *)"], ["x = ", ""]];
  for (const group of languageGroups()) {
    for (const p of pieces) {
      for (const [a, b] of wraps) {
        const start = Date.now();
        judgeSource(a + p.repeat(150) + b, group.ids[0]);
        const ms = Date.now() - start;
        assert.ok(ms < 250, `${group.ids[0]} ${JSON.stringify(a + p + p + b)} took ${ms} ms`);
      }
    }
  }
});

test("random input never crashes the judge and keeps the blanked code aligned", () => {
  // Deterministic pseudo random generator, so a failure can be reproduced.
  let seed = 67;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const alphabet = ["a", "Z", "0", "7", " ", "\t", "\n", "\r\n", "'", '"', "`", "\\", "/", "*", "#", "-", "{", "}", "(", ")", "[", "]", "<", ">", "!", "=", ";", ":", "%", "|", "$", "@", "r", "ä", "😀", "--[[", "]]", "/*", "*/", "{-", "-}", "(*", "*)", "<!--", "-->", '"""', "'''", "=begin", "#=", "=#"];
  for (const id of supportedLanguageIds()) {
    for (let k = 0; k < 15; k++) {
      let src = "";
      const len = 20 + rand(400);
      for (let i = 0; i < len; i++) src += alphabet[rand(alphabet.length)];
      const { code } = lex(src, id);
      assert.equal(code.length, src.length, `${id}: length changed for ${JSON.stringify(src)}`);
      assert.equal(code.split("\n").length, src.split("\n").length, `${id}: lines changed for ${JSON.stringify(src)}`);
      judgeSource(src, id);
    }
  }
});
