// WCAG 2.2 AA contrast floor for the desktop's colour tokens, measured from
// styles/index.css itself: every theme x light/dark, resolved through the same
// cascade the browser applies (:root, .dark, [data-theme], [data-theme].dark)
// and through the color-mix() aliases. Text needs 4.5:1; a component boundary
// (field edge, toggle track, focus or active ring) needs 3:1.
//
// If a token change makes one of these fail, the change is the problem: pick a
// lightness that clears the floor rather than loosening the test.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const css = readFileSync(path.resolve(__dirname, "index.css"), "utf8");

const THEMES = ["default", "mono", "claude", "amber", "ocean", "bubblegum", "vercel", "neo-brutal"] as const;
type Mode = "light" | "dark";
type Vars = Record<string, string>;
type Rgb = [number, number, number]; // linear sRGB, unclamped
type Lab = [number, number, number];

function parseBlocks(src: string): Map<string, Vars> {
  const blocks = new Map<string, Vars>();
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const selector = m[1].replace(/\/\*[\s\S]*?\*\//g, "").split(";").pop()!.trim().replace(/\s+/g, " ");
    const body = m[2].replace(/\/\*[\s\S]*?\*\//g, "");
    const vars: Vars = {};
    for (const v of body.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) vars[v[1]] = v[2].trim();
    if (Object.keys(vars).length) blocks.set(selector, { ...(blocks.get(selector) ?? {}), ...vars });
  }
  return blocks;
}

const blocks = parseBlocks(css);

function cascade(id: string, mode: Mode): Vars {
  const root = blocks.get(":root") ?? {};
  const dark = blocks.get(".dark") ?? {};
  const tl = id === "default" ? {} : (blocks.get(`[data-theme="${id}"]`) ?? {});
  const td = id === "default" ? {} : (blocks.get(`[data-theme="${id}"].dark`) ?? {});
  return mode === "light" ? { ...root, ...tl } : { ...root, ...dark, ...tl, ...td };
}

// ── colour maths (OKLab per Ottosson, WCAG relative luminance) ──────────────
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp = (x: number) => Math.min(1, Math.max(0, x));

function labToRgb([L, a, b]: Lab): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}
function rgbToLab([r, g, b]: Rgb): Lab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** A token value -> OKLab. Handles hex, oklch() (0-1 or %), var() with a fallback, and color-mix(in oklab). */
function resolve(vars: Vars, value: string, depth = 0): Lab {
  if (depth > 20) throw new Error(`var loop at ${value}`);
  const v = value.trim();
  const ref = /^var\(\s*--([a-z0-9-]+)\s*(?:,\s*(.+))?\)$/i.exec(v);
  if (ref) {
    if (vars[ref[1]] != null) return resolve(vars, vars[ref[1]], depth + 1);
    if (ref[2]) return resolve(vars, ref[2], depth + 1);
    throw new Error(`--${ref[1]} is not defined`);
  }
  const mix = /^color-mix\(\s*in\s+oklab\s*,(.*)\)$/i.exec(v);
  if (mix) {
    const [a, b] = splitArgs(mix[1]).map((p) => /^(.*?)(?:\s+([\d.]+)%)?$/.exec(p)!);
    let wa = a[2] != null ? +a[2] / 100 : null;
    let wb = b[2] != null ? +b[2] / 100 : null;
    if (wa == null && wb == null) wa = wb = 0.5;
    else if (wa == null) wa = 1 - wb!;
    else if (wb == null) wb = 1 - wa;
    const t = wb! / (wa + wb!);
    const A = resolve(vars, a[1], depth + 1);
    const B = resolve(vars, b[1], depth + 1);
    return [A[0] * (1 - t) + B[0] * t, A[1] * (1 - t) + B[1] * t, A[2] * (1 - t) + B[2] * t];
  }
  const hex = /^#([0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return rgbToLab([toLinear(((n >> 16) & 255) / 255), toLinear(((n >> 8) & 255) / 255), toLinear((n & 255) / 255)]);
  }
  const lch = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/i.exec(v);
  if (lch) {
    const L = +lch[1] / (lch[2] ? 100 : 1);
    const C = +lch[3];
    const h = (+lch[4] * Math.PI) / 180;
    return [L, C * Math.cos(h), C * Math.sin(h)];
  }
  throw new Error(`cannot read colour "${v}"`);
}

/** Relative luminance after the browser clips to sRGB. */
function luminance(lab: Lab): number {
  const [r, g, b] = labToRgb(lab).map((c) => toLinear(clamp(toGamma(c))));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: Lab, b: Lab): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const ratio = (vars: Vars, fg: string, bg: string) => contrast(resolve(vars, fg), resolve(vars, bg));

// Every surface text is drawn on: the page, hover / panel fills, and the pressed
// or selected fill. No theme is exempt.
const SURFACES = ["var(--color-bg)", "var(--color-bg-secondary)", "var(--color-bg-tertiary)"];

const cases = THEMES.flatMap((id) => (["light", "dark"] as Mode[]).map((mode) => [id, mode] as const));

describe("desktop token contrast", () => {
  it("measures the maths against known values", () => {
    expect(contrast(resolve({}, "#000000"), resolve({}, "#ffffff"))).toBeCloseTo(21, 5);
    expect(contrast(resolve({}, "#767676"), resolve({}, "#ffffff"))).toBeCloseTo(4.54, 2);
    // oklch(0.72 0.16 75) was the old warning ink, 2.33:1 on the default page.
    expect(contrast(resolve({}, "oklch(0.72 0.16 75)"), resolve({}, "#f5f5f5"))).toBeCloseTo(2.33, 1);
  });

  it.each(cases)("%s %s: text, secondary, muted and primary-as-text read at 4.5:1 on every surface", (id, mode) => {
    const v = cascade(id, mode);
    for (const bg of SURFACES) {
      for (const fg of [
        "var(--color-text)",
        "var(--color-text-secondary)",
        "var(--color-text-muted)",
        "var(--color-primary-text)",
        "var(--color-warning)",
      ]) {
        expect(ratio(v, fg, bg), `${id} ${mode}: ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it.each(cases)("%s %s: warning and danger text read at 4.5:1 on the page", (id, mode) => {
    const v = cascade(id, mode);
    expect(ratio(v, "var(--color-warning)", "var(--color-bg)"), `${id} ${mode} warning`).toBeGreaterThanOrEqual(4.5);
    expect(ratio(v, "var(--color-danger)", "var(--color-bg)"), `${id} ${mode} danger`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(cases)("%s %s: text holds 4.5:1 on the active nav tint and the hover wash", (id, mode) => {
    // Found by axe across all themes: the active sidebar row is primary text on a
    // 10% primary tint, and rows, chips and title-bar buttons hover to black/5.
    const v = cascade(id, mode);
    for (const base of ["var(--color-bg)", "var(--color-bg-secondary)"]) {
      const tint = `color-mix(in oklab, var(--color-primary) 10%, ${base})`;
      expect(ratio(v, "var(--color-primary-text)", tint), `${id} ${mode}: active nav on ${base}`).toBeGreaterThanOrEqual(4.5);
      const wash = `color-mix(in oklab, ${base}, #000000 5%)`;
      expect(ratio(v, "var(--color-text-secondary)", wash), `${id} ${mode}: hover wash on ${base}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(cases)("%s %s: the primary button label reads at 4.5:1", (id, mode) => {
    const v = cascade(id, mode);
    expect(ratio(v, "var(--color-primary-fg)", "var(--color-primary)")).toBeGreaterThanOrEqual(4.5);
  });

  it.each(cases)("%s %s: field edges, toggle tracks and the primary fill clear 3:1", (id, mode) => {
    const v = cascade(id, mode);
    for (const bg of ["var(--color-bg)", "var(--color-bg-secondary)"]) {
      expect(ratio(v, "var(--color-input-border)", bg), `${id} ${mode}: input border on ${bg}`).toBeGreaterThanOrEqual(3);
    }
    expect(ratio(v, "var(--color-primary)", "var(--color-bg)"), `${id} ${mode}: primary fill`).toBeGreaterThanOrEqual(3);
    // Green dots, check icons and progress fills, and green labels (the Owner role),
    // use the brand text green.
    expect(ratio(v, "var(--brand-text)", "var(--color-bg)"), `${id} ${mode}: green text`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(cases)("%s %s: the active ring clears 3:1 and banner ink 4.5:1 on its tint", (id, mode) => {
    const v = cascade(id, mode);
    expect(ratio(v, "var(--color-active-ring)", "var(--color-bg)")).toBeGreaterThanOrEqual(3);
    // bg-red-50, Tailwind v4.
    expect(ratio(v, "var(--color-danger-banner-ink)", "oklch(97.1% 0.013 17.38)")).toBeGreaterThanOrEqual(4.5);
  });

  it.each(cases)("%s %s: calendar RSVP dots clear 3:1 beside the page", (id, mode) => {
    // CalendarView's RSVP_DOT: going, maybe, declined, no reply. The amber-500 maybe
    // dot was 2:1 on the light page.
    const v = cascade(id, mode);
    for (const dot of ["var(--brand-text)", "var(--color-warning)", "var(--color-danger)", "var(--color-text-muted)"]) {
      expect(ratio(v, dot, "var(--color-bg)"), `${id} ${mode}: ${dot}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("draws the calendar RSVP dots in those tokens, hidden from assistive tech", () => {
    const src = (import.meta.glob("../components/files/CalendarView.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>)["../components/files/CalendarView.tsx"];
    const map = /const RSVP_DOT[^=]*=\s*\{([^}]*)\}/.exec(src)?.[1] ?? "";
    const classes = [...map.matchAll(/"(bg-[^"]+)"/g)].map((m) => m[1]);
    expect(classes).toEqual(["bg-[var(--brand-text)]", "bg-[var(--color-warning)]", "bg-[var(--color-danger)]", "bg-[var(--color-text-muted)]"]);
    expect(src).toMatch(/<span aria-hidden="true"[^>]*\$\{RSVP_DOT\[status\]\}/);
  });

  it("keeps the dividers quiet: a field edge is its own token, not the hairline", () => {
    for (const [id, mode] of cases) {
      const v = cascade(id, mode);
      if (id === "neo-brutal") continue; // its hairline is already black / white
      expect(ratio(v, "var(--color-border)", "var(--color-bg)"), `${id} ${mode}`).toBeLessThan(3);
    }
  });

  it("keeps field edges at input-border at rest and primary on focus", () => {
    // Most forms set an inline borderColor: var(--color-border); these rules are
    // what lift those fields to 3:1 and give them back a visible focus edge.
    expect(css).toMatch(/\[style\*="border-color: var\(--color-border\)"\][^{]*\)\s*\{\s*border-color: var\(--color-input-border\) !important;/);
    expect(css).toMatch(/\[style\*="border-color: var\(--color-border\)"\][^{]*\):focus\s*\{\s*border-color: var\(--color-primary\) !important;/);
  });

  it("keeps low-contrast greens and reds out of the components", () => {
    // green-500 / green-600 as a dot, icon, ring or text is 2.0-3.3:1 on light
    // surfaces, and red-600 on bg-red-50 is 4.36:1. The tokens replace them.
    // A dark: variant is fine (green-500 is 8:1 on the dark page).
    const files = import.meta.glob("../{components,pages}/**/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const offenders: string[] = [];
    for (const [file, src] of Object.entries(files)) {
      if (file.includes(".test.")) continue;
      for (const bad of [/(?<![:\w-])ring-green-500/, /(?<![:\w-])text-green-[56]00\b/, /(?<![:\w-])bg-green-500\b/, /bg-red-50[^"]*text-red-600/]) {
        if (bad.test(src)) offenders.push(`${file}: ${bad}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
