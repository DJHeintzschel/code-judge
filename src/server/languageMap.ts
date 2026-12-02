import * as path from "node:path";
import { getSpec } from "../languages";

/** Zed language names (lowercased) that differ from VS Code language ids. */
const ZED_NAMES: Record<string, string> = {
  "shell script": "shellscript",
  "c++": "cpp",
  tsx: "typescriptreact",
  jsx: "javascriptreact",
  "c#": "csharp",
  "vue.js": "vue",
  make: "makefile",
  "common lisp": "commonlisp",
  "emacs lisp": "emacs-lisp",
  "f#": "fsharp",
  "objective-c": "objective-c",
  batch: "bat",
  assembly: "asm",
  "protocol buffers": "proto",
  "git ignore": "",
};

const FILE_NAMES: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  "cmakelists.txt": "cmake",
  ".env": "dotenv",
  build: "starlark",
  "build.bazel": "starlark",
  workspace: "starlark",
  gemfile: "ruby",
  rakefile: "ruby",
  ".bashrc": "shellscript",
  ".zshrc": "shellscript",
  ".profile": "shellscript",
};

const EXTENSIONS: Record<string, string> = {
  rs: "rust",
  py: "python",
  pyi: "python",
  pyx: "cython",
  mojo: "mojo",
  bzl: "starlark",
  gd: "gdscript",
  hs: "haskell",
  elm: "elm",
  purs: "purescript",
  idr: "idris",
  agda: "agda",
  java: "java",
  c: "c",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  cu: "cuda-cpp",
  mm: "objective-cpp",
  glsl: "glsl",
  hlsl: "hlsl",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascriptreact",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescriptreact",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "svg",
  css: "css",
  scss: "scss",
  less: "less",
  php: "php",
  go: "go",
  cs: "csharp",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  sc: "scala",
  groovy: "groovy",
  gradle: "groovy",
  swift: "swift",
  dart: "dart",
  zig: "zig",
  odin: "odin",
  gleam: "gleam",
  hx: "haxe",
  sol: "solidity",
  sv: "systemverilog",
  d: "d",
  proto: "proto",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  fish: "fish",
  rb: "ruby",
  cr: "crystal",
  pl: "perl",
  pm: "perl",
  r: "r",
  jl: "julia",
  ex: "elixir",
  exs: "elixir",
  nim: "nim",
  coffee: "coffeescript",
  ps1: "powershell",
  psm1: "powershell",
  cmake: "cmake",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "ini",
  properties: "properties",
  graphql: "graphql",
  gql: "graphql",
  nix: "nix",
  tf: "terraform",
  hcl: "hcl",
  sql: "sql",
  lua: "lua",
  adb: "ada",
  ads: "ada",
  vhd: "vhdl",
  vhdl: "vhdl",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  edn: "clojure",
  lisp: "lisp",
  el: "emacs-lisp",
  scm: "scheme",
  rkt: "racket",
  fnl: "fennel",
  ml: "ocaml",
  mli: "ocaml",
  sml: "sml",
  fs: "fsharp",
  fsx: "fsharp",
  pas: "pascal",
  erl: "erlang",
  hrl: "erlang",
  tex: "latex",
  bib: "bibtex",
  vb: "vb",
  bat: "bat",
  cmd: "bat",
  f: "fortran",
  f90: "fortran",
  f95: "fortran",
  asm: "asm",
  s: "asm",
};

/**
 * Maps what Zed reports about a document to a Code Judge language id.
 *
 * Zed sends its language name (or the mapped `language_ids` value) as language id. Unknown names fall back to the file
 * name and the file extension, so languages from Zed extensions work even if their name is not known here.
 *
 * @param languageId - The language id Zed sent in `didOpen`.
 * @param uri - The document URI.
 * @returns A supported language id, or `undefined`.
 */
export function resolveLanguage(languageId: string, uri: string): string | undefined {
  const id = languageId.toLowerCase();
  if (getSpec(id)) return id;
  const mapped = ZED_NAMES[id];
  if (mapped !== undefined) return mapped && getSpec(mapped) ? mapped : undefined;
  let file: string;
  try {
    file = path.basename(new URL(uri).pathname);
  } catch {
    file = path.basename(uri);
  }
  const byName = FILE_NAMES[file.toLowerCase()];
  if (byName) return byName;
  const ext = path.extname(file).slice(1);
  const byExt = EXTENSIONS[ext] ?? EXTENSIONS[ext.toLowerCase()];
  return byExt && getSpec(byExt) ? byExt : undefined;
}
