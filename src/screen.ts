import { Verdict, formatFinding } from "./judge";

export interface ScreenOptions {
  /** True if the session ends after the countdown; false for the verdict-only screen. */
  terminating: boolean;
  /** Countdown shown before the session ends. */
  seconds: number;
  /** Nonce that allows the inline style and script under the content security policy. */
  nonce: string;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/**
 * Builds the full-screen verdict page shown in a webview.
 *
 * @param verdict - The verdict to show.
 * @param options - Countdown, mode and CSP nonce.
 * @returns A self-contained HTML document without external resources.
 */
export function verdictScreenHtml(verdict: Verdict, options: ScreenOptions): string {
  const { terminating, seconds, nonce } = options;
  const reasons = verdict.findings
    .slice(0, 6)
    .map((f) => `<li>${escapeHtml(formatFinding(f))}</li>`)
    .join("");
  const more = verdict.findings.length > 6 ? `<li class="more">... and ${verdict.findings.length - 6} more</li>` : "";
  const scoreLine = `score ${verdict.score}/${verdict.maxScore}${verdict.fatal ? " &middot; 67 detected" : ""}`;
  const subtitle = terminating ? "session terminated" : "verdict only &middot; session spared";
  const countdown = terminating && seconds > 0 ? `<div class="countdown">closing in <b id="n">${seconds}</b></div>` : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>this code is ass</title>
<style nonce="${nonce}">
  :root { --red: #ff2a2a; --dim: #b9b9b9; }
  html, body {
    margin: 0; height: 100%; overflow: hidden; color: #fff;
    background: radial-gradient(ellipse at center, #3a0000 0%, #120000 55%, #000 100%);
    font-family: "Arial Black", Impact, "Helvetica Neue", system-ui, sans-serif;
  }
  body::after {
    content: ""; position: fixed; inset: 0; pointer-events: none;
    background: repeating-linear-gradient(0deg, rgba(0,0,0,.28) 0 2px, transparent 2px 4px);
  }
  .flash { position: fixed; inset: 0; background: var(--red); pointer-events: none; animation: flash .7s ease-out forwards; }
  main {
    height: 100%; box-sizing: border-box; padding: 4vh 4vw;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3.5vh; text-align: center;
  }
  h1 {
    margin: 0; font-size: clamp(56px, 13vw, 260px); line-height: .88; letter-spacing: -.02em;
    text-transform: uppercase; color: var(--red);
    text-shadow: 0 0 30px rgba(255,0,0,.65), 0 0 90px rgba(255,0,0,.4), 0 6px 0 #5a0000;
    animation: slam .55s cubic-bezier(.2,1.6,.4,1) both, shake .11s linear .55s 7, pulse 1.6s ease-in-out 1.4s infinite;
  }
  h1 span { display: block; }
  .sub {
    font-family: ui-monospace, Menlo, monospace; font-size: clamp(16px, 2.6vw, 44px);
    letter-spacing: .38em; text-transform: uppercase; opacity: 0; animation: fadein .4s ease-out .8s forwards;
  }
  .sub::after { content: "_"; animation: blink 1s steps(1) infinite; }
  .score { font-family: ui-monospace, Menlo, monospace; font-size: clamp(14px, 1.6vw, 24px); color: #ff8a8a; }
  ul {
    list-style: none; margin: 0; padding: 0; max-width: min(1100px, 92vw); text-align: left;
    font-family: ui-monospace, Menlo, monospace; font-size: clamp(12px, 1.2vw, 17px); color: var(--dim);
  }
  li { padding: 2px 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  li::before { content: "> "; color: var(--red); }
  li.more::before { content: ""; }
  .countdown {
    position: fixed; right: 4vw; bottom: 4vh; font-family: ui-monospace, Menlo, monospace;
    font-size: clamp(14px, 1.6vw, 24px); letter-spacing: .1em;
  }
  .countdown b { font-size: 2.4em; color: var(--red); vertical-align: middle; margin-left: .2em; }
  @keyframes flash { from { opacity: .95; } to { opacity: 0; } }
  @keyframes slam { from { transform: scale(3.2); opacity: 0; } to { transform: scale(1); opacity: 1; } }
  @keyframes shake {
    0%, 100% { transform: translate(0, 0); } 25% { transform: translate(-9px, 4px); }
    50% { transform: translate(8px, -5px); } 75% { transform: translate(-5px, -3px); }
  }
  @keyframes pulse { 50% { text-shadow: 0 0 55px rgba(255,0,0,.95), 0 0 140px rgba(255,0,0,.6), 0 6px 0 #5a0000; } }
  @keyframes fadein { to { opacity: .92; } }
  @keyframes blink { 50% { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; } .sub { opacity: .92; } .flash { display: none; } }
</style>
</head>
<body>
<div class="flash"></div>
<main>
  <h1><span>This code</span><span>is ass</span></h1>
  <div class="sub">${subtitle}</div>
  <div class="score">${scoreLine}</div>
  <ul>${reasons}${more}</ul>
</main>
${countdown}
<script nonce="${nonce}">
  const el = document.getElementById("n");
  if (el) {
    let n = Number(el.textContent);
    const timer = setInterval(() => {
      n -= 1;
      el.textContent = String(Math.max(n, 0));
      if (n <= 0) clearInterval(timer);
    }, 1000);
  }
</script>
</body>
</html>`;
}
