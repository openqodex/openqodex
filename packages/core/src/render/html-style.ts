// The one stylesheet report.html uses, allowed by its sha256 hash in the
// page's content security policy. Dark first, light follows the system
// setting, print always gets light. No external import, no font file,
// no viewport height unit.
export const REPORT_CSS = `:root {
  color-scheme: dark;
  --paper: oklch(16.5% 0.014 285);
  --paper-2: oklch(20% 0.016 285);
  --paper-3: oklch(24% 0.018 285);
  --ink: oklch(96% 0.006 285);
  --ink-2: oklch(80% 0.012 285);
  --ink-3: oklch(66% 0.014 285);
  --rule: oklch(29% 0.018 285);
  --rule-strong: oklch(38% 0.02 285);
  --accent: oklch(56% 0.21 288);
  --accent-ink: oklch(76% 0.13 288);
  --accent-wash: oklch(56% 0.21 288 / 0.16);
  --on-accent: oklch(99% 0 0);
  --focus: oklch(78% 0.14 288);
  --c-critical: oklch(70% 0.19 25);
  --c-major: oklch(77% 0.15 62);
  --c-minor: oklch(82% 0.11 98);
  --c-nitpick: oklch(66% 0.014 285);
  --c-info: oklch(74% 0.09 240);
  --c-pass: oklch(76% 0.15 155);
  --c-wait: oklch(82% 0.13 85);
  --add-bg: oklch(40% 0.09 155 / 0.22);
  --del-bg: oklch(45% 0.13 25 / 0.2);
  --add-ink: oklch(78% 0.13 155);
  --del-ink: oklch(74% 0.15 25);
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --page: 1120px;
  --gutter: 16px;
  --r-sm: 6px;
  --r-md: 10px;
  --r-lg: 14px;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --paper: oklch(98.6% 0.004 285);
    --paper-2: oklch(96.4% 0.007 285);
    --paper-3: oklch(93% 0.01 285);
    --ink: oklch(20% 0.02 285);
    --ink-2: oklch(36% 0.02 285);
    --ink-3: oklch(48% 0.018 285);
    --rule: oklch(89% 0.01 285);
    --rule-strong: oklch(80% 0.014 285);
    --accent: oklch(50% 0.22 288);
    --accent-ink: oklch(46% 0.21 288);
    --accent-wash: oklch(50% 0.22 288 / 0.09);
    --focus: oklch(50% 0.22 288);
    --c-critical: oklch(50% 0.2 25);
    --c-major: oklch(53% 0.15 52);
    --c-minor: oklch(52% 0.11 88);
    --c-nitpick: oklch(48% 0.018 285);
    --c-info: oklch(48% 0.13 245);
    --c-pass: oklch(46% 0.13 155);
    --c-wait: oklch(52% 0.12 75);
    --add-bg: oklch(90% 0.07 155 / 0.5);
    --del-bg: oklch(90% 0.06 25 / 0.5);
    --add-ink: oklch(42% 0.13 155);
    --del-ink: oklch(48% 0.19 25);
  }
}
@media (min-width: 720px) { :root { --gutter: 32px; } }

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; scroll-padding-top: 72px; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 400 1rem/1.6 var(--sans); -webkit-font-smoothing: antialiased; overflow-x: clip; }
h1, h2, h3, p, ul, ol, dl, dd, figure, pre { margin: 0; padding: 0; }
ul, ol { list-style: none; }
h1, h2, h3 { font-weight: 600; letter-spacing: -0.02em; line-height: 1.2; }
a { color: var(--accent-ink); text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1px; }
a:hover { text-decoration-thickness: 2px; }
code, pre, kbd { font-family: var(--mono); }
button, input { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; border-radius: 4px; }
.wrap { max-width: var(--page); margin: 0 auto; padding: 0 var(--gutter); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.muted { color: var(--ink-3); }
.num { font-variant-numeric: tabular-nums; }
html:not(.js) .js-only { display: none !important; }
html.js .nojs-only { display: none !important; }

/* Severity: one custom property drives the edge, the word and the chart fill. */
.sev-critical { --sev: var(--c-critical); }
.sev-major { --sev: var(--c-major); }
.sev-minor { --sev: var(--c-minor); }
.sev-nitpick { --sev: var(--c-nitpick); }
.sev-info { --sev: var(--c-info); }
.sevword { display: inline-flex; align-items: center; gap: 7px; font: 500 0.8125rem/1.4 var(--sans); color: var(--sev, var(--ink-2)); white-space: nowrap; }
.sevword::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--sev, var(--rule-strong)); flex: none; }
svg rect { fill: var(--sev, var(--rule-strong)); }

/* Masthead */
.top { display: flex; align-items: center; gap: 12px; min-height: 56px; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; font-size: 1.0625rem; letter-spacing: -0.02em; color: var(--ink); }
.brand svg { width: 20px; height: 20px; }
.brand .ring { fill: var(--ink); }
.brand .notch { fill: oklch(56% 0.21 288); }
.kind { font: 500 0.75rem/1 var(--mono); color: var(--ink-3); border: 1px solid var(--rule); border-radius: 999px; padding: 0.4em 0.8em; }
.top .meta { margin-left: auto; font: 400 0.8125rem/1.4 var(--mono); color: var(--ink-3); text-align: right; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 720px) { .top { padding-top: 14px; padding-bottom: 4px; flex-wrap: wrap; } .top .meta { margin-left: 0; flex-basis: 100%; text-align: left; } }

/* Hero: the decision, the reason, the next step */
.hero { padding: 20px 0 24px; }
.state { display: inline-flex; align-items: center; gap: 10px; font: 500 0.875rem/1 var(--mono); color: var(--tone); }
.state i { width: 9px; height: 9px; border-radius: 50%; background: var(--tone); box-shadow: 0 0 0 4px color-mix(in oklch, var(--tone) 22%, transparent); }
.tone-wait { --tone: var(--c-wait); }
.tone-pass { --tone: var(--c-pass); }
.tone-fail { --tone: var(--c-critical); }
.hero h1 { font-size: clamp(1.75rem, 1.15rem + 2.5vw, 2.75rem); letter-spacing: -0.035em; line-height: 1.1; margin-top: 14px; text-wrap: balance; }
.hero h1 span { color: var(--ink-3); font-weight: 500; }
.hero .sub { margin-top: 12px; color: var(--ink-2); font-size: 1.0625rem; line-height: 1.5; max-width: 64ch; }
.next { margin-top: 18px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; }
.next-label { font-size: 0.875rem; color: var(--ink-3); }
.next .jump { font-size: 0.875rem; white-space: nowrap; }
@media (max-width: 720px) { .next-label { flex-basis: 100%; } }
.cmd { display: flex; align-items: center; gap: 12px; border: 1px solid var(--rule-strong); border-radius: var(--r-sm); background: var(--paper-2); padding: 6px 6px 6px 14px; min-width: min(100%, 21rem); }
.cmd code { flex: 1; min-width: 0; font-size: 0.875rem; overflow-wrap: anywhere; }
.cmd code::before { content: "$ "; color: var(--accent-ink); }
.copy { flex: none; height: 28px; min-width: 4.25rem; padding: 0 12px; border-radius: var(--r-sm); border: 1px solid var(--rule); background: var(--paper); color: var(--ink-2); font: 500 0.8125rem/1 var(--sans); cursor: pointer; transition: color 120ms var(--ease), border-color 120ms var(--ease); }
.copy:hover { color: var(--ink); border-color: var(--rule-strong); }
.copy[data-state="copied"], .btn[data-state="copied"] { color: var(--accent-ink); border-color: var(--accent-ink); }
html:not(.js) .copy { display: none; }

/* The value band: what the tool did for this change, in the order it did it */
.value { border: 1px solid var(--rule-strong); border-radius: var(--r-lg); background: var(--paper-2); overflow: hidden; }
.value-head { display: flex; justify-content: space-between; align-items: baseline; gap: 4px 16px; flex-wrap: wrap; padding: 16px 20px 14px; }
.value-head h2 { font-size: 1.0625rem; letter-spacing: -0.01em; }
.value-head p { font-size: 0.8125rem; color: var(--ink-3); }
.steps { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); counter-reset: step; border-top: 1px solid var(--rule); }
.step { position: relative; padding: 14px 20px 16px; border-left: 1px solid var(--rule); display: grid; gap: 6px; align-content: start; }
.step:first-child { border-left: 0; }
.step + .step::before { content: ""; position: absolute; left: -5px; top: 21px; width: 9px; height: 9px; background: var(--paper-2); border-top: 1px solid var(--rule-strong); border-right: 1px solid var(--rule-strong); transform: rotate(45deg); }
.step .k { display: flex; align-items: center; gap: 8px; font: 500 0.8125rem/1.2 var(--sans); color: var(--ink-2); }
.step .k::before { counter-increment: step; content: counter(step); width: 20px; height: 20px; border-radius: 50%; border: 1px solid var(--rule-strong); display: grid; place-items: center; font: 500 0.6875rem/1 var(--mono); color: var(--ink-2); flex: none; }
.step .v { font-size: 1.875rem; font-weight: 600; letter-spacing: -0.03em; line-height: 1.1; font-variant-numeric: tabular-nums; margin-top: 4px; }
.step .v small { font-size: 0.9375rem; font-weight: 400; color: var(--ink-2); letter-spacing: 0; }
.step ul { display: grid; gap: 3px; font-size: 0.8125rem; color: var(--ink-2); line-height: 1.45; }
.step ul b { color: var(--ink); font-weight: 600; font-variant-numeric: tabular-nums; }
.step .warn { color: var(--c-wait); }
.step .names { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.step .names code { font-size: 0.6875rem; line-height: 1; color: var(--ink-2); background: var(--paper-3); border-radius: 4px; padding: 0.4em 0.5em; }
.step.caught { background: var(--accent-wash); }
.step.caught::before { background: color-mix(in oklch, var(--accent) 16%, var(--paper-2)); }
.step.caught .k { color: var(--accent-ink); }
.step.caught .k::before { border-color: var(--accent-ink); color: var(--accent-ink); }
.meter { display: block; width: 100%; height: 6px; border-radius: 3px; overflow: hidden; background: var(--paper-3); margin: 4px 0 2px; }
.meter .ok { fill: var(--c-pass); }
.meter .stop { fill: var(--c-wait); }
.meter .none { fill: var(--c-critical); }
.meter .idle { fill: var(--rule-strong); }
@media (max-width: 900px) {
  .steps { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .step:nth-child(3) { border-left: 0; }
  .step:nth-child(n+3) { border-top: 1px solid var(--rule); }
  .step:nth-child(3)::before { display: none; }
}
@media (max-width: 520px) {
  .steps { grid-template-columns: minmax(0, 1fr); }
  .step { border-left: 0; grid-template-columns: 7.5rem minmax(0, 1fr); gap: 4px 12px; padding: 14px 16px; }
  .step + .step { border-top: 1px solid var(--rule); }
  .step + .step::before { display: none; }
  .step .k { grid-column: 1; grid-row: 1; align-self: start; }
  .step .v { grid-column: 1; grid-row: 2; margin-top: 0; font-size: 1.5rem; }
  .step .v small { display: block; font-size: 0.8125rem; }
  .step ul, .step .meter, .step .names { grid-column: 2; }
  .step ul { grid-row: 1 / span 3; }
  .step .meter + ul { grid-row: 2 / span 2; }
  .value-head { padding: 14px 16px 12px; }
}

/* Folded on phone widths so findings start sooner; open on wider screens. */
.fold-mobile > summary { list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; font-size: 0.875rem; font-weight: 500; color: var(--ink-2); }
.fold-mobile > summary::-webkit-details-marker { display: none; }
.fold-mobile > summary::after { content: "+"; font-family: var(--mono); color: var(--ink-3); flex: none; }
.fold-mobile[open] > summary::after { content: "-"; }
.fold-mobile[open] > summary { margin-bottom: 8px; }
.fold-mobile-body { display: grid; gap: 8px; }
@media (min-width: 721px) {
  .fold-mobile > summary { display: none; }
  .fold-mobile::details-content { content-visibility: visible; }
}

/* One bar for each reviewer session */
.sessions { padding: 12px 20px 14px; border-top: 1px solid var(--rule); display: grid; gap: 8px; }
.sessions-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 6px 20px; font-size: 0.8125rem; color: var(--ink-2); }
.sessions-head b { color: var(--ink); font-weight: 600; }
.sessions svg { display: block; width: 100%; height: 48px; }
.sessions rect.find { fill: var(--accent); }
.sessions rect.check { fill: var(--ink-3); }
.sessions rect.stop { fill: var(--c-wait); }
.sessions rect.base { fill: var(--rule); }
.legend { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 0.8125rem; color: var(--ink-2); }
.legend span { display: inline-flex; align-items: center; gap: 7px; }
.legend i { width: 10px; height: 10px; border-radius: 2px; background: var(--c-pass); flex: none; }
.legend i.find { background: var(--accent); }
.legend i.check { background: var(--ink-3); }
.legend i.stop { background: var(--c-wait); }
.legend i.none { background: var(--c-critical); }
.legend i.has { box-shadow: 0 0 0 1.5px var(--paper), 0 0 0 3px var(--ink); }
@media (max-width: 520px) { .sessions { padding: 12px 16px; } .sessions svg { height: 44px; } }

/* What was caught, and the lines a developer shares */
.value-foot { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); border-top: 1px solid var(--rule); }
.caught-by, .share { padding: 12px 20px 16px; display: grid; gap: 8px; align-content: start; }
.share { border-left: 1px solid var(--rule); }
.value-foot h3 { font-size: 0.8125rem; font-weight: 500; letter-spacing: 0; color: var(--ink-3); }
table.catch { border-collapse: collapse; width: 100%; font-size: 0.875rem; }
table.catch th, table.catch td { padding: 4px 0 4px 16px; text-align: right; font-variant-numeric: tabular-nums; border-bottom: 1px solid var(--rule); font-weight: 400; white-space: nowrap; }
table.catch th:first-child { text-align: left; padding-left: 0; white-space: normal; }
table.catch thead th { font-size: 0.8125rem; color: var(--ink-3); }
table.catch tbody th { color: var(--ink); font-weight: 500; }
table.catch td { font-family: var(--mono); font-size: 0.8125rem; color: var(--ink-2); }
table.catch td.tot { color: var(--ink); font-weight: 600; }
table.catch td.zero { color: var(--ink-3); }
.caught-by p { font-size: 0.8125rem; color: var(--ink-2); line-height: 1.5; }
.top-catch { display: grid; grid-template-columns: auto minmax(0, 1fr) minmax(0, auto); gap: 2px 12px; align-items: baseline; padding: 8px 12px 9px; border: 1px solid var(--rule-strong); border-radius: var(--r-sm); background: var(--paper); color: var(--ink); text-decoration: none; font-size: 0.875rem; min-width: 0; }
.top-catch:hover { border-color: var(--accent-ink); }
.top-catch .lab { grid-column: 1 / 3; grid-row: 1; font-size: 0.75rem; color: var(--ink-3); }
.top-catch .w { grid-column: 3; grid-row: 1; min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.top-catch .t { grid-column: 2 / -1; font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.top-catch .w { font: 400 0.75rem/1.5 var(--mono); color: var(--ink-3); white-space: nowrap; }
.share pre { font: 400 0.8125rem/1.5 var(--sans); color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; padding: 8px 12px; border: 1px solid var(--rule); border-radius: var(--r-sm); background: var(--paper); }
.share .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.share .hint { font-size: 0.75rem; color: var(--ink-3); line-height: 1.45; flex: 1 1 10rem; }
@media (max-width: 800px) {
  .value-foot { grid-template-columns: minmax(0, 1fr); }
  .share { border-left: 0; border-top: 1px solid var(--rule); }
  .top-catch { grid-template-columns: auto minmax(0, 1fr); }
  .top-catch .lab { grid-column: 1 / -1; }
  .top-catch .t { grid-column: 2; }
  .top-catch .w { grid-column: 1 / -1; grid-row: 3; white-space: normal; overflow-wrap: anywhere; }
}
@media (max-width: 520px) { .caught-by, .share { padding: 12px 16px 14px; } }

/* The repository over time: one quiet line */
.repo { margin-top: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 11px 20px; border: 1px solid var(--rule); border-radius: var(--r-md); font-size: 0.875rem; color: var(--ink-2); }
.repo b { color: var(--ink); font-weight: 600; font-variant-numeric: tabular-nums; }
.repo .line { flex: 1 1 20rem; }
.repo .dots { display: inline-flex; align-items: center; gap: 3px; }
.repo .dots i { width: 7px; height: 14px; border-radius: 2px; background: var(--c-pass); opacity: 0.8; }
.repo .dots i.blocked, .repo .dots i.failed { background: var(--c-critical); }
.repo .dots i.incomplete { background: var(--c-wait); }
.repo .dots i.now { opacity: 1; box-shadow: 0 0 0 1.5px var(--paper), 0 0 0 2.5px var(--ink-2); }
.repo .dots-label { font-size: 0.75rem; color: var(--ink-3); }
@media (max-width: 520px) { .repo { padding: 11px 16px; } }

/* Filter bar */
.bar { position: sticky; top: 0; z-index: 5; margin-top: 24px; background: color-mix(in oklch, var(--paper) 92%, transparent); backdrop-filter: blur(8px); border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); }
.bar .wrap { display: flex; align-items: center; gap: 8px; min-height: 52px; padding-top: 8px; padding-bottom: 8px; flex-wrap: wrap; }
html:not(.js) .bar { display: none; }
.chips { display: flex; gap: 6px; flex-wrap: wrap; }
.chip { display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--rule-strong); background: transparent; color: var(--ink-2); font-size: 0.8125rem; cursor: pointer; white-space: nowrap; transition: background-color 120ms var(--ease), border-color 120ms var(--ease), color 120ms var(--ease); }
.chip i { width: 8px; height: 8px; border-radius: 50%; background: var(--sev); }
.chip b { font: 500 0.75rem/1 var(--mono); color: var(--ink-3); }
.chip:hover { color: var(--ink); border-color: var(--ink-3); }
.chip[aria-pressed="true"] { color: var(--ink); border-color: var(--accent-ink); background: var(--accent-wash); }
.menu { position: relative; }
.menu > summary { list-style: none; display: inline-flex; align-items: center; gap: 8px; height: 32px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--rule-strong); color: var(--ink-2); font-size: 0.8125rem; cursor: pointer; max-width: 15rem; white-space: nowrap; }
.menu > summary::-webkit-details-marker { display: none; }
.menu > summary span { overflow: hidden; text-overflow: ellipsis; }
.menu > summary::after { content: ""; width: 6px; height: 6px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: translateY(-2px) rotate(45deg); flex: none; }
.menu[data-on] > summary { color: var(--ink); border-color: var(--accent-ink); background: var(--accent-wash); }
.menu-list { position: absolute; z-index: 6; top: 40px; left: 0; width: min(30rem, 86vw); max-height: 26rem; overflow: auto; border: 1px solid var(--rule-strong); border-radius: var(--r-md); background: var(--paper-2); padding: 6px; box-shadow: 0 24px 48px -24px oklch(0% 0 0 / 0.6); }
.menu-list button { display: grid; grid-template-columns: minmax(0, 1fr) 64px 2ch; align-items: center; gap: 12px; width: 100%; padding: 8px 10px; border: 0; border-radius: var(--r-sm); background: none; text-align: left; cursor: pointer; font: 400 0.8125rem/1.3 var(--mono); color: var(--ink-2); }
.menu-list button:hover, .menu-list button[aria-current="true"] { background: var(--paper-3); color: var(--ink); }
.menu-list button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.menu-list button b { font-weight: 500; text-align: right; color: var(--ink); }
.menu-list svg { width: 64px; height: 6px; border-radius: 3px; overflow: hidden; }
.menu.keys > summary { border-radius: var(--r-sm); border-color: var(--rule); }
.menu.keys .menu-list { left: auto; right: 0; width: min(22rem, 86vw); padding: 14px 16px; }
.menu.keys dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 14px; font-size: 0.8125rem; color: var(--ink-2); align-items: baseline; }
kbd { display: inline-block; min-width: 1.75em; padding: 0.2em 0.5em; border: 1px solid var(--rule-strong); border-bottom-width: 2px; border-radius: 5px; font-size: 0.75rem; text-align: center; color: var(--ink); background: var(--paper); }
.search { flex: 1 1 10rem; min-width: 8rem; height: 32px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--rule-strong); background: transparent; font-size: 0.8125rem; }
.search::placeholder { color: var(--ink-3); }
.bar .count { font: 400 0.8125rem/1 var(--mono); color: var(--ink-3); white-space: nowrap; }
.ghost { display: inline-flex; align-items: center; height: 32px; padding: 0 12px; border-radius: var(--r-sm); border: 1px solid var(--rule); background: transparent; color: var(--ink-2); font-size: 0.8125rem; cursor: pointer; white-space: nowrap; }
.ghost:hover { color: var(--ink); border-color: var(--rule-strong); }
.ghost.strong { border-color: var(--rule-strong); color: var(--ink); font-weight: 500; }
@media (max-width: 720px) {
  .bar .wrap { gap: 8px 6px; position: relative; }
  .menu { position: static; }
  .menu-list { top: 46px; left: var(--gutter); }
  .menu.keys { display: none; }
  .search { flex: 1 1 6rem; min-width: 6rem; }
  .menu > summary { max-width: 9.5rem; }
}

/* Sections */
section.block { padding: 32px 0; border-top: 1px solid var(--rule); }
.zone section.block { border-top: 0; }
.block > h2 { font-size: 1.375rem; display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.block > h2 .n { font: 500 0.875rem/1 var(--mono); color: var(--ink-3); letter-spacing: 0; }
.block > .lead { margin-top: 8px; color: var(--ink-2); max-width: 66ch; }

/* The findings list: every finding is a row; the ones that decide the push are open */
.tally { margin-top: 10px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.tally .count-line { font-size: 1.0625rem; color: var(--ink); }
.tally .count-line b { font-weight: 600; }
.tally .count-line a { color: inherit; }
.tally .btn { margin-left: auto; }
.rule-line { margin-top: 6px; font-size: 0.875rem; color: var(--ink-3); max-width: 76ch; }
.list { margin-top: 16px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
.divider { margin: 18px 0 6px; padding-top: 14px; border-top: 1px solid var(--rule); font-size: 0.875rem; color: var(--ink-2); display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.divider b { color: var(--ink); font-weight: 600; }
.f { border: 1px solid var(--rule); border-left: 3px solid var(--sev, var(--rule-strong)); border-radius: var(--r-md); background: var(--paper-2); min-width: 0; }
.f[open] { border-color: var(--rule-strong); border-left-color: var(--sev, var(--rule-strong)); }
.f.picked { box-shadow: 0 0 0 1px var(--accent-ink); }
.f > summary, .f-row { list-style: none; cursor: pointer; display: grid; grid-template-columns: 1.75rem 4.5rem minmax(0, auto) minmax(7rem, 1fr) auto; gap: 2px 12px; align-items: baseline; padding: 10px 14px; border-radius: var(--r-md); }
.f-row { cursor: default; }
.f > summary::-webkit-details-marker { display: none; }
.f > summary:hover .f-title { text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 3px; }
.f-n { font: 500 0.8125rem/1.5 var(--mono); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.f-title { font-weight: 600; letter-spacing: -0.01em; line-height: 1.4; font-size: 0.9375rem; min-width: 0; overflow-wrap: anywhere; }
.f[open] .f-title { font-size: 1.0625rem; }
.f[open] > summary { padding-top: 14px; padding-bottom: 12px; }
.f-where { display: flex; justify-self: end; min-width: 0; max-width: 100%; font: 400 0.8125rem/1.5 var(--mono); color: var(--ink-2); white-space: nowrap; }
.f-where .dir { flex: 0 999 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--ink-3); }
.f-where .leaf { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.f-pick { display: inline-flex; align-items: center; align-self: center; }
.f-pick input { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; margin: 0; }
html:not(.js) .f-pick { display: none; }
@media (max-width: 720px) {
  .f > summary, .f-row { grid-template-columns: 1.5rem minmax(0, 1fr) auto; padding: 10px 12px; }
  .f .sevword { grid-column: 2; grid-row: 1; }
  .f-pick { grid-column: 3; grid-row: 1; }
  .f-title { grid-column: 2 / -1; grid-row: 2; }
  .f-where { grid-column: 2 / -1; grid-row: 3; display: block; justify-self: start; white-space: normal; overflow-wrap: anywhere; font-size: 0.75rem; }
}
.f-body { padding: 2px 14px 14px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; }
.f-cols { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px 24px; align-items: start; min-width: 0; }
@media (min-width: 980px) { .f-cols.two { grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); } }
@media (max-width: 720px) { .f-body { padding: 0 12px 12px; } }
.facts { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
.facts > div { min-width: 0; }
.facts dt { font: 500 0.8125rem/1 var(--sans); color: var(--ink-3); margin-bottom: 5px; }
.facts dd { color: var(--ink-2); font-size: 0.9375rem; line-height: 1.55; min-width: 0; overflow-wrap: anywhere; }
.facts dd code, .group-body p code, .t td code { font-size: 0.875em; background: var(--paper-3); border-radius: 4px; padding: 0.05em 0.35em; overflow-wrap: anywhere; }
.facts .fix { border-left: 2px solid var(--accent); padding-left: 14px; }
.facts .fix dt { color: var(--accent-ink); }
.facts .fix dd { color: var(--ink); }
.side { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.code { border: 1px solid var(--rule-strong); border-radius: var(--r-md); background: var(--paper); overflow: hidden; min-width: 0; max-width: 100%; }
.code figcaption { display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 7px 12px; border-bottom: 1px solid var(--rule); font: 400 0.75rem/1.4 var(--mono); color: var(--ink-3); }
.code figcaption .path { overflow-wrap: anywhere; color: var(--ink-2); min-width: 0; }
.code pre { padding: 12px; font-size: 0.75rem; line-height: 1.6; color: var(--ink-2); white-space: pre; overflow-x: auto; max-width: 100%; tab-size: 2; }
table.rows { width: 100%; border-collapse: collapse; table-layout: fixed; font: 400 0.75rem/1.6 var(--mono); }
table.rows td { padding: 0 10px; vertical-align: top; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 2; color: var(--ink-2); }
table.rows td.ln { width: 3.5rem; text-align: right; color: var(--ink-3); user-select: none; white-space: nowrap; border-right: 1px solid var(--rule); }
table.rows td.ln::before { content: attr(data-n); }
table.rows tr.d td.ln::before { content: "-"; }
table.rows tr.a td.code-t { background: var(--add-bg); }
table.rows tr.d td.code-t { background: var(--del-bg); }
table.rows tr.a td.ln { color: var(--add-ink); }
table.rows tr.d td.ln { color: var(--del-ink); }
table.rows tr.hit td.ln, table.rows tr.hit td.code-t { background: var(--accent-wash); color: var(--ink); }
table.rows tr.hit td.ln { box-shadow: inset 3px 0 0 var(--accent); color: var(--accent-ink); font-weight: 600; }
.ev { font-size: 0.8125rem; color: var(--ink-3); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.ev code, .tag { font: 400 0.75rem/1 var(--mono); color: var(--ink-2); background: var(--paper-3); border-radius: 4px; padding: 0.4em 0.55em; max-width: 100%; overflow-wrap: anywhere; }
.tag.same { color: var(--accent-ink); background: var(--accent-wash); text-decoration: none; }
.acts { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; }
.btn { display: inline-flex; align-items: center; gap: 8px; height: 34px; padding: 0 14px; border-radius: var(--r-sm); border: 1px solid var(--rule-strong); background: transparent; color: var(--ink); font: 500 0.875rem/1 var(--sans); cursor: pointer; white-space: nowrap; transition: background-color 120ms var(--ease), border-color 120ms var(--ease); }
.btn:hover { border-color: var(--ink-3); background: var(--paper-3); }
.btn:active { transform: translateY(1px); }
.btn-primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.btn-primary:hover { background: oklch(62% 0.2 288); border-color: oklch(62% 0.2 288); }
.btn-primary[data-state="copied"] { color: var(--on-accent); }
.acts .meta { margin-left: auto; font-size: 0.8125rem; color: var(--ink-3); min-width: 0; overflow-wrap: anywhere; }
.copy-note { flex-basis: 100%; font-size: 0.75rem; color: var(--ink-3); line-height: 1.45; }
html:not(.js) .acts .btn { display: none; }
.empty { margin-top: 20px; padding: 24px; border: 1px dashed var(--rule-strong); border-radius: var(--r-md); color: var(--ink-2); text-align: center; }
.none-found { margin-top: 16px; padding: 20px; border: 1px solid var(--rule); border-radius: var(--r-md); background: var(--paper-2); color: var(--ink-2); }
/* With scripts off, one checkbox opens every finding. */
html:not(.js):has(#all:checked) details.f::details-content { content-visibility: visible; }
html:not(.js) label.ghost { cursor: pointer; }

/* Selection tray */
.tray { position: sticky; z-index: 4; bottom: 14px; margin: 14px auto 0; width: fit-content; max-width: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 8px 8px 8px 16px; border: 1px solid var(--accent-ink); border-radius: 999px; background: var(--paper-2); box-shadow: 0 16px 40px -16px oklch(0% 0 0 / 0.6); font-size: 0.875rem; }
.tray .btn { height: 30px; border-radius: 999px; }

/* Folded groups: what does not count, what was reviewed, the run */
.groups { margin-top: 20px; border-top: 1px solid var(--rule); }
.group { border-bottom: 1px solid var(--rule); }
.group > summary, .group-none { list-style: none; display: grid; grid-template-columns: minmax(0, 1fr) auto 1.25rem; gap: 12px; align-items: baseline; padding: 14px 0; cursor: pointer; }
.group-none { cursor: default; color: var(--ink-3); }
.group > summary::-webkit-details-marker { display: none; }
.group > summary::after { content: "+"; font-family: var(--mono); color: var(--ink-3); text-align: right; }
.group[open] > summary::after { content: "-"; }
.g-title { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.g-title small { display: block; font-weight: 400; font-size: 0.875rem; color: var(--ink-3); margin-top: 2px; overflow-wrap: anywhere; }
.g-n { font: 500 0.875rem/1 var(--mono); color: var(--ink-2); font-variant-numeric: tabular-nums; }
.group-body { padding: 0 0 20px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
.group-body > p { color: var(--ink-2); font-size: 0.875rem; max-width: 72ch; overflow-wrap: anywhere; }
.group .list { margin-top: 0; }
.plain-list { display: grid; gap: 6px; font-size: 0.875rem; color: var(--ink-2); }
.plain-list li { padding-left: 14px; position: relative; overflow-wrap: anywhere; }
.plain-list li::before { content: ""; position: absolute; left: 0; top: 0.65em; width: 5px; height: 5px; border-radius: 50%; background: var(--rule-strong); }

/* Tables */
.tablewrap { overflow-x: auto; }
table.t { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
table.t th, table.t td { text-align: left; padding: 9px 12px 9px 0; border-bottom: 1px solid var(--rule); vertical-align: top; overflow-wrap: anywhere; }
table.t thead th { color: var(--ink-3); font-weight: 500; font-size: 0.8125rem; border-bottom-color: var(--rule-strong); white-space: nowrap; }
table.t td.r, table.t th.r { text-align: right; font-family: var(--mono); font-size: 0.8125rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
table.t td.m { font-family: var(--mono); font-size: 0.8125rem; overflow-wrap: anywhere; }
table.t tbody tr:last-child td { border-bottom: 0; }
@media (max-width: 720px) {
  table.t.stack, table.t.stack tbody, table.t.stack tr, table.t.stack td { display: block; }
  table.t.stack thead { display: none; }
  table.t.stack tr { padding: 10px 0; border-bottom: 1px solid var(--rule); }
  table.t.stack td { border: 0; padding: 2px 0; text-align: left; }
  table.t.stack td.r { text-align: left; }
  table.t.stack td[data-h]::before { content: attr(data-h) ": "; color: var(--ink-3); font: 400 0.8125rem/1.6 var(--sans); }
}

/* Coverage map: one cell for each changed range */
.map { margin-top: 20px; display: flex; flex-wrap: wrap; gap: 3px; padding: 16px; border: 1px solid var(--rule); border-radius: var(--r-md); background: var(--paper-2); }
.map i { width: 10px; height: 10px; border-radius: 2px; background: var(--c-pass); opacity: 0.55; }
.map i.gap { margin-left: 6px; }
.map i.stop { background: var(--c-wait); opacity: 1; }
.map i.none { background: var(--c-critical); opacity: 1; }
.map i.has { opacity: 1; box-shadow: 0 0 0 1.5px var(--paper-2), 0 0 0 3px var(--ink); }
.map + .legend { margin-top: 12px; }
.map + .legend i { opacity: 0.55; }
.map + .legend i.stop, .map + .legend i.none, .map + .legend i.has { opacity: 1; }
.filehead, .filerow { display: grid; grid-template-columns: minmax(0, 1fr) 6rem 5rem 6.5rem; gap: 12px; align-items: baseline; }
.filehead { padding: 8px 0; border-bottom: 1px solid var(--rule-strong); font-size: 0.8125rem; color: var(--ink-3); }
.filehead span:not(:first-child) { text-align: right; }
.filerow { padding: 7px 0; border-bottom: 1px solid var(--rule); font: 400 0.8125rem/1.5 var(--mono); }
.filerow .p { overflow-wrap: anywhere; color: var(--ink); }
.filerow .pm { text-align: right; white-space: nowrap; }
.filerow .pm b { font-weight: 400; color: var(--add-ink); }
.filerow .pm em { font-style: normal; color: var(--del-ink); }
.filerow .cv, .filerow .fn { text-align: right; color: var(--ink-3); white-space: nowrap; }
.filerow .cv.stop { color: var(--c-wait); }
.filerow .cv.none { color: var(--c-critical); }
.filerow .fn a { color: var(--ink); }
@media (max-width: 720px) {
  .filehead, .filerow { grid-template-columns: minmax(0, 1fr) 4.5rem 4.5rem; }
  .filerow .pm, .filehead .h-pm { display: none; }
}
.gaps { margin-top: 4px; display: grid; gap: 0; border-top: 1px solid var(--rule); }
.gaps li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 16px; padding: 9px 0; border-bottom: 1px solid var(--rule); font-size: 0.8125rem; }
.gaps .p { font-family: var(--mono); overflow-wrap: anywhere; }
.gaps .why { color: var(--ink-3); white-space: nowrap; }
.gaps .why.stop { color: var(--c-wait); }
.gaps .why.none { color: var(--c-critical); }
@media (max-width: 720px) { .gaps li { grid-template-columns: minmax(0, 1fr); } }

.kv { margin-top: 20px; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0 24px; border-top: 1px solid var(--rule); }
.kv div { padding: 12px 0; border-bottom: 1px solid var(--rule); }
.kv dt { font-size: 0.8125rem; color: var(--ink-3); }
.kv dd { font: 500 1.0625rem/1.4 var(--mono); font-variant-numeric: tabular-nums; margin-top: 2px; overflow-wrap: anywhere; }
@media (max-width: 720px) { .kv { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

footer { border-top: 1px solid var(--rule); padding: 24px 0 40px; font-size: 0.875rem; color: var(--ink-3); }
footer .wrap { display: grid; gap: 6px; }
footer .made { color: var(--ink-2); }
footer code { font-size: 0.8125rem; color: var(--ink-2); overflow-wrap: anywhere; }

@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition-duration: 1ms !important; animation-duration: 1ms !important; scroll-behavior: auto !important; } }
@media print {
  :root { color-scheme: light; --paper: #fff; --paper-2: #fff; --paper-3: #f2f2f5; --ink: #111; --ink-2: #333; --ink-3: #555; --rule: #ccc; --rule-strong: #999; --accent-ink: #4b2bd0; --accent-wash: #eee9ff; }
  .bar, .tray, .acts, .f-pick, .copy, .btn { display: none !important; }
  .f, .code { break-inside: avoid; }
  details.f::details-content, details.fold-mobile::details-content { content-visibility: visible; }
}
`;
