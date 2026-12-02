import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeSource } from "../judge";
import { verdictScreenHtml } from "../screen";

test("screen shows the sentence, countdown and escapes code from findings", () => {
  const verdict = judgeSource('// TODO <script>alert("x")</script> 67\nint x;', "c");
  const html = verdictScreenHtml(verdict, { terminating: true, seconds: 4, nonce: "abc" });
  assert.match(html, /This code<\/span><span>is ass/);
  assert.match(html, /session terminated/);
  assert.match(html, /<b id="n">4<\/b>/);
  assert.ok(!html.includes('<script>alert("x")'), "finding text must be escaped");
  assert.ok(html.includes("&#60;script&#62;"));
});

test("verdict-only screen has no countdown", () => {
  const verdict = judgeSource("int x = 67;", "c");
  const html = verdictScreenHtml(verdict, { terminating: false, seconds: 4, nonce: "abc" });
  assert.ok(!html.includes('id="n"'));
  assert.match(html, /session spared/);
});
