// Renders the README images from their specs: `node docs/readme/render.ts [spec.json...]`
// (no arguments renders every spec in this folder). Each spec.json becomes spec.png beside it,
// 1600 px wide at 2x, captured with headless Chrome; set CHROME to pick the binary.
//
// A spec holds the numbers and the words; style.css holds the look. The headline of each cell
// is the multiplier (before / after), or the absolute change when proctor made it worse.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

type Metric = {
  label: string;
  context?: string;
  before: number;
  after: number;
  unit?: string;
  before_text?: string;
  after_text?: string;
  verb?: string;
  better?: "lower" | "higher";
};
type Spec = {
  layout: "cards" | "columns" | "flow";
  title: string;
  highlight?: string;
  icon?: string; // an SVG beside the spec, drawn before the title
  labels: { before: string; after: string };
  metrics?: Metric[];
  body?: string; // an HTML fragment drawn in place of the metric cells (flow.html)
  footer: string;
};

const HERE = dirname(new URL(import.meta.url).pathname);
const FONTS = "https://fonts.googleapis.com/css2?family=Inter+Tight:wght@500&family=Inter:wght@400;500&family=JetBrains+Mono:wght@400;500&display=block";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Three significant digits, thousands separated: 24.88 → 24.9, 0.086 → 0.086, 4282 → 4,282.
function num(x: number) {
  if (x === 0) return "0";
  const digits = Math.max(0, 2 - Math.floor(Math.log10(Math.abs(x))));
  return Number(x.toFixed(digits)).toLocaleString("en-US", { maximumFractionDigits: digits });
}
const valueText = (m: Metric, side: "before" | "after") => m[`${side}_text`] ?? `${num(m[side])}${m.unit ? ` ${m.unit}` : ""}`;

// The change as a headline number and a word: ["26×", "faster"], ["35%", "less"], or a cost ["+81.3", "ms"].
function gain(m: Metric): { n: string; word: string; cost: boolean } {
  const lower = (m.better ?? "lower") === "lower";
  if (lower ? m.after >= m.before : m.after <= m.before) {
    const diff = m.after - m.before;
    return { n: `${diff > 0 ? "+" : "−"}${num(Math.abs(diff))}`, word: m.unit ?? "", cost: true };
  }
  const ratio = lower ? m.before / m.after : m.after / m.before;
  const word = m.verb ?? (lower ? "less" : "more");
  if (ratio < 2) return { n: `${Math.round((Math.abs(m.after - m.before) / m.before) * 100)}%`, word, cost: false };
  return { n: ratio >= 10 ? `${Math.round(ratio).toLocaleString("en-US")}×` : `${Number(ratio.toFixed(1))}×`, word, cost: false };
}

function headline(m: Metric) {
  const g = gain(m);
  return g.cost
    ? `<div class="big">${esc(g.n)}<span class="u">${esc(g.word)}</span><span class="chip cost">cost</span></div>`
    : `<div class="big"><span class="x">${esc(g.n)}</span><span class="chip">${esc(g.word)}</span></div>`;
}

// Frames stepping into the bottom-right corner, each with a three-step staircase corner;
// two frames are thick gradient bands, the innermost is filled.
function terrace(w = 560, h = 330) {
  const frame = (x: number, y: number, st = 14) => `M ${x} ${h + 40} V ${y + 2 * st} H ${x + st} V ${y + st} H ${x + 2 * st} V ${y} H ${w + 40}`;
  let s = "";
  for (let i = 0; i < 9; i++) {
    const x = 26 + i * 46, y = 22 + i * 30;
    s += i === 2 || i === 5
      ? `<path d="${frame(x + 13, y + 13)}" fill="none" stroke="url(#rg)" stroke-width="${i === 2 ? 28 : 20}"/>`
      : `<path d="${frame(x + 0.5, y + 0.5)}" fill="none" stroke="#4e4242"/>`;
  }
  s += `<path d="${frame(312, 202)} V ${h + 40} Z" fill="url(#hx)" opacity=".7"/><path d="${frame(440, 292)} V ${h + 40} Z" fill="url(#rg)"/>`;
  return `<svg width="${w}" height="${h}" style="position:absolute;left:0;bottom:0"><defs>
    <linearGradient id="rg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffc27a"/><stop offset=".3" stop-color="#ff6a3d"/><stop offset=".62" stop-color="#ff2d45"/><stop offset="1" stop-color="#d6153a"/></linearGradient>
    <pattern id="hx" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2" height="9" fill="#564a4a"/></pattern></defs>${s}</svg>`;
}

const strip = `<div class="strip">${[0, 22, 44, 66, 88].map((y) => `<i style="top:${y}px"></i>`).join("")}
  <b style="top:23px;left:0;width:38%;background:var(--g)"></b>
  <b style="top:67px;left:22%;width:61%;background:linear-gradient(90deg,#d6153a,#ff2d45 50%,#ff9a6b)"></b>
  <b class="hatch" style="top:45px;left:58%;width:20%"></b>
  <b style="top:45px;right:0;width:6%;background:#ff6a3d"></b></div>`;

function card(m: Metric, labels: Spec["labels"]) {
  const max = Math.max(m.before, m.after), w = (v: number) => Math.max(1.2, (v / max) * 100);
  const cost = gain(m).cost ? " cost" : "";
  return `<div class="cell"><div class="lbl"><i class="sq"></i>${esc(m.label)}</div>${headline(m)}
    ${m.context ? `<div class="ctx">${esc(m.context)}</div>` : ""}
    <div class="pair">
      <div><div class="k"><span>${esc(labels.before)}</span><span>${esc(valueText(m, "before"))}</span></div><div class="track"><div class="bar b hatch" style="width:${w(m.before)}%"></div></div></div>
      <div><div class="k"><span>${esc(labels.after)}</span><span class="va">${esc(valueText(m, "after"))}</span></div><div class="track"><div class="bar a${cost}" style="width:${w(m.after)}%"></div></div></div>
    </div></div>`;
}

function column(m: Metric, labels: Spec["labels"]) {
  const max = Math.max(m.before, m.after), h = (v: number) => Math.max(4, (v / max) * 230);
  const cost = gain(m).cost ? " cost" : "";
  return `<div class="cell"><div class="lbl"><i class="sq"></i>${esc(m.label)}</div>
    <div class="ctx" style="margin-top:10px;min-height:1.5em">${esc(m.context ?? "")}</div>${headline(m)}
    <div class="plot"><div class="col b hatch" style="height:${h(m.before)}px"><span class="v">${esc(valueText(m, "before"))}</span></div>
      <div class="col a${cost}" style="height:${h(m.after)}px"><span class="v">${esc(valueText(m, "after"))}</span></div></div>
    <div class="who"><span>${esc(labels.before)}</span><span>${esc(labels.after)}</span></div></div>`;
}

// The page is written to a temp dir, so the fragment's relative <img src="…svg"> become data URIs.
const inlineImages = (html: string, dir: string) =>
  html.replace(/src="([^":]+\.svg)"/g, (_, f: string) => `src="data:image/svg+xml;base64,${readFileSync(join(dir, f)).toString("base64")}"`);

function page(spec: Spec, dir: string) {
  let title = esc(spec.title);
  if (spec.highlight) title = title.replace(esc(spec.highlight), `<mark>${esc(spec.highlight)}</mark>`);
  const metrics = spec.metrics ?? [];
  const cells = spec.body
    ? inlineImages(readFileSync(join(dir, spec.body), "utf8"), dir)
    : `<div class="cells" style="grid-template-columns:repeat(${metrics.length},1fr)">${metrics.map((m) => (spec.layout === "cards" ? card : column)(m, spec.labels)).join("")}</div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="${FONTS}"><style>${readFileSync(join(HERE, "style.css"), "utf8")}</style></head>
<body><div class="board ${spec.layout}"><div class="rail" style="left:64px"></div><div class="rail" style="right:64px"></div>
  <div class="head"><div class="copy">
    <h1>${spec.icon ? `<img class="logo" src="data:image/svg+xml;base64,${readFileSync(join(dir, spec.icon)).toString("base64")}">` : ""}${title.replace(/\n/g, "<br>")}</h1>
    ${spec.body ? "" : `<div class="legend"><span class="key"><i class="hatch" style="outline:1px solid #5e5252"></i>${esc(spec.labels.before)}</span><span class="key"><i style="background:var(--g)"></i>${esc(spec.labels.after)}</span></div>`}
  </div><div class="art">${terrace()}</div></div>
  ${cells}
  ${strip}<div class="foot">${esc(spec.footer)}</div></div>
<script>document.fonts.ready.then(() => document.body.dataset.h = Math.ceil(document.querySelector(".board").getBoundingClientRect().height))</script>
</body></html>`;
}

function chrome() {
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return process.env.CHROME ?? (existsSync(mac) ? mac : "google-chrome");
}
const run = (args: string[]) =>
  execFileSync(chrome(), ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--virtual-time-budget=8000", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

const specs = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(HERE).filter((f) => f.endsWith(".json")).map((f) => join(HERE, f));
const work = mkdtempSync(join(tmpdir(), "proctor-readme-"));
for (const path of specs.map((p) => resolve(p))) {
  const html = join(work, `${basename(path, ".json")}.html`), png = path.replace(/\.json$/, ".png");
  writeFileSync(html, page(JSON.parse(readFileSync(path, "utf8")) as Spec, dirname(path)));
  const height = /data-h="(\d+)"/.exec(run(["--window-size=1600,800", "--dump-dom", `file://${html}`]))?.[1];
  if (!height) throw new Error(`${path}: the page never reported its height`);
  run(["--force-device-scale-factor=2", `--window-size=1600,${height}`, `--screenshot=${png}`, `file://${html}`]);
  console.log(`${png}  1600×${height} @2x`);
}
