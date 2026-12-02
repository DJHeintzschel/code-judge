import assert from "node:assert/strict";
import { test } from "node:test";
import { lex } from "../languages";

const texts = (src: string, lang: Parameters<typeof lex>[1]) => lex(src, lang).comments.map((c) => c.text.trim());

test("C: comment markers inside strings and chars are ignored", () => {
  const src = 'int a = 1; // real\nchar *s = "// no"; char q = \'"\'; /* block */ int b;';
  assert.deepEqual(texts(src, "c"), ["real", "block"]);
  assert.ok(lex(src, "c").code.includes("int b;"));
});

test("Rust: nested block comments, lifetimes, char literals and raw strings", () => {
  const src = [
    "/* a /* b */ c */ fn x() {}",
    "fn f<'a>(x: &'a str) -> char { '\\'' } // end",
    'let s = r#"// not "a" comment"#; /// doc',
  ].join("\n");
  const { comments, code } = lex(src, "rust");
  assert.deepEqual(
    comments.map((c) => [c.text.trim(), c.line, c.doc]),
    [
      ["a /* b */ c", 0, false],
      ["end", 1, false],
      ["doc", 2, true],
    ],
  );
  assert.ok(code.includes("fn x() {}"));
});

test("Java: text blocks are literals", () => {
  const src = 'String s = """\n  // no\n  """; // yes';
  assert.deepEqual(texts(src, "java"), ["yes"]);
});

test("Python: hash in strings is not a comment, docstrings are doc comments", () => {
  const src = 'def f():\n    """Doc # string."""\n    s = "# no"  # yes\n    t = """# no"""\n';
  const { comments } = lex(src, "python");
  assert.deepEqual(
    comments.map((c) => [c.text.trim(), c.line, c.doc]),
    [
      ["Doc # string.", 1, true],
      ["yes", 2, false],
    ],
  );
});

test("Haskell: operators with dashes, pragmas, nested comments and primes", () => {
  const src = [
    "x --> y -- real",
    "{-# LANGUAGE GADTs #-}",
    "{- a {- b -} c -}",
    "f' = 'x' -- c2",
    "g = foldl' (+) 0 -- | doc",
  ].join("\n");
  const { comments } = lex(src, "haskell");
  assert.deepEqual(
    comments.map((c) => [c.text.trim(), c.line, c.doc]),
    [
      ["real", 0, false],
      ["a {- b -} c", 2, false],
      ["c2", 3, false],
      ["| doc", 4, true],
    ],
  );
});

test("Blanked code keeps line breaks", () => {
  const src = "/* one\ntwo */ int x;\n";
  const { code } = lex(src, "c");
  assert.equal(code.split("\n").length, src.split("\n").length);
  assert.ok(code.split("\n")[1].endsWith("int x;"));
});
