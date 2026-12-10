// Music follows the app theme. Every colour in the Music components and pages
// comes from the theme tokens (var(--color-*), var(--primary), ...), so the
// player bar, the mini player and the list pages repaint with the eight themes
// in both modes. A raw hex/rgb colour or a fixed Tailwind palette class
// (bg-white, text-green-300, accent-green-500, bg-neutral-900, ...) stays the
// same colour whatever theme is on; that is how the player bar ended up a fixed
// near-black with a green seek bar on the Ocean theme.
//
// If a colour really must be fixed, add it to ALLOWED with the reason.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const DIRS = [path.resolve(__dirname), path.resolve(__dirname, "../../pages/music")];

const PALETTE =
  "white|black|neutral|zinc|gray|slate|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const UTIL =
  "bg|text|border|border-[trblxyse]|ring|ring-offset|outline|fill|stroke|accent|caret|decoration|divide|placeholder|shadow|from|via|to";

const RULES: [string, RegExp][] = [
  ["hex colour", /(?<![\w&/])#[0-9a-fA-F]{3,8}\b/g],
  ["colour function", /\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/g],
  ["palette class", new RegExp(`(?<![\\w-])(?:${UTIL})-(?:${PALETTE})(?:-\\d{2,3})?(?:\\/\\d+)?(?![\\w-])`, "g")],
];

/** file (relative to its music dir) -> exact matches that are intentional, each with a reason. */
const ALLOWED: Record<string, string[]> = {};

function sources(): [string, string][] {
  const out: [string, string][] = [];
  for (const dir of DIRS) {
    for (const name of readdirSync(dir)) {
      if (!/\.(tsx?|css)$/.test(name) || name.includes(".test.")) continue;
      out.push([`${path.basename(dir)}/${name}`, readFileSync(path.join(dir, name), "utf8")]);
    }
  }
  return out;
}

// Comments may name colours ("not green-500 any more"); only code paints.
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

describe("music follows the app theme", () => {
  it("finds the music sources", () => {
    const names = sources().map(([n]) => n);
    expect(names).toContain("music/PlayerBar.tsx");
    expect(names).toContain("music/MiniPlayer.tsx");
  });

  it("paints with theme tokens only: no raw hex/rgb colours or fixed palette classes", () => {
    const offenders: string[] = [];
    for (const [name, raw] of sources()) {
      const src = stripComments(raw);
      const allowed = ALLOWED[name] ?? [];
      for (const [kind, re] of RULES) {
        for (const m of src.matchAll(re)) {
          if (!allowed.includes(m[0])) offenders.push(`${name}: ${kind} ${m[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("does not pin the player bar or the mini player to dark mode", () => {
    for (const [name, src] of sources()) {
      if (!/PlayerBar\.tsx$|MiniPlayer\.tsx$/.test(name)) continue;
      expect(src, name).not.toMatch(/className="dark\s/);
    }
  });

  it("draws the player's seek bar, device pill and play button in the theme's primary", () => {
    const bar = sources().find(([n]) => n === "music/PlayerBar.tsx")![1];
    expect(bar).toMatch(/data-testid="player-seek"\s+className="[^"]*accent-\[var\(--color-primary\)\]/);
    expect(bar).toMatch(/bg-\[var\(--color-primary\)\][^"]*text-\[var\(--color-primary-fg\)\][^"]*"\s+data-testid="player-device"/);
    expect(bar).toMatch(/bg-\[var\(--color-primary\)\] text-\[var\(--color-primary-fg\)\] transition-transform/);
  });
});
