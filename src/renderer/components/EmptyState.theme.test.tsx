// The empty and error states follow the app theme, like Music
// (components/music/music-theme.test.tsx): every colour is a theme token, so
// the picture and buttons repaint with the eight themes in both modes. A raw
// hex/rgb colour or a fixed Tailwind palette class stays one colour whatever
// theme is on.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const FILES = ["EmptyState.tsx", "EmptyStateArt.tsx", "ErrorState.tsx", "ErrorPanel.tsx"].map((f) => path.resolve(__dirname, f));

const PALETTE =
  "white|black|neutral|zinc|gray|slate|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const UTIL =
  "bg|text|border|border-[trblxyse]|ring|ring-offset|outline|fill|stroke|accent|caret|decoration|divide|placeholder|shadow|from|via|to";
const RULES: [string, RegExp][] = [
  ["hex colour", /(?<![\w&/])#[0-9a-fA-F]{3,8}\b/g],
  ["colour function", /\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/g],
  ["palette class", new RegExp(`(?<![\\w-])(?:${UTIL})-(?:${PALETTE})(?:-\\d{2,3})?(?:\\/\\d+)?(?![\\w-])`, "g")],
];
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

describe("empty and error states follow the app theme", () => {
  it("paint with theme tokens only", () => {
    const offenders: string[] = [];
    for (const file of FILES) {
      const src = stripComments(readFileSync(file, "utf8"));
      for (const [kind, re] of RULES) for (const m of src.matchAll(re)) offenders.push(`${path.basename(file)}: ${kind} ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  it("draws the tile in the theme's primary and the badge in its danger colour", () => {
    const art = readFileSync(FILES[1], "utf8");
    expect(art).toMatch(/bg-\[var\(--color-primary\)\] text-\[var\(--color-primary-fg\)\]/);
    expect(art).toMatch(/bg-\[var\(--color-danger\)\]/);
  });
});
