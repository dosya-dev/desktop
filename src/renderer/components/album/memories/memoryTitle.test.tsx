// Ported from apps/web/src/components/album/memories/memory-title.test.ts.
// .tsx only so vitest's renderer glob picks it up (no JSX inside).
import { describe, it, expect } from "vitest";
import { makeT } from "../../../../i18n/translator";
import en from "../../../../i18n/messages/en.json";
import tr from "../../../../i18n/messages/tr.json";
import type { MemoryCard } from "@/lib/album-api";
import { memoryKeyLabel, memoryTitle } from "./memoryTitle";

const tEn = makeT("en", en, en);
const tTr = makeT("tr", tr, en);

const card = (over: Partial<MemoryCard>): MemoryCard => ({
  key: "otd:2023-12-09", kind: "on_this_day", title_parts: {}, from: 0, to: 0, count: 3, cover_file_id: "f1", ...over,
});

describe("memoryTitle", () => {
  it("on this day: one and several years, day and week (en)", () => {
    expect(memoryTitle(card({ title_parts: { years_ago: 1, window: "day" } }), tEn, "en")).toBe("1 year ago");
    expect(memoryTitle(card({ title_parts: { years_ago: 3, window: "day" } }), tEn, "en")).toBe("3 years ago");
    expect(memoryTitle(card({ key: "otdw:2025-12-09", title_parts: { years_ago: 1, window: "week" } }), tEn, "en")).toBe("This week, 1 year ago");
    expect(memoryTitle(card({ key: "otdw:2023-12-09", title_parts: { years_ago: 3, window: "week" } }), tEn, "en")).toBe("This week, 3 years ago");
  });

  it("trips and month highlights (en)", () => {
    expect(memoryTitle(card({ key: "trip:1-2", kind: "trip_anniversary", title_parts: { years_ago: 2, places: ["Kaş", "Fethiye"] } }), tEn, "en")).toBe("Kaş, 2 years ago");
    expect(memoryTitle(card({ key: "trip:1-2", kind: "trip_anniversary", title_parts: { years_ago: 1, places: ["Kaş"] } }), tEn, "en")).toBe("Kaş, 1 year ago");
    expect(memoryTitle(card({ key: "trip:1-2", kind: "recent_trip", title_parts: { places: ["Kaş"] } }), tEn, "en")).toBe("Your trip to Kaş");
    expect(memoryTitle(card({ key: "month:2026-11", kind: "month_highlights", title_parts: { month: "2026-11" } }), tEn, "en")).toBe("Highlights of November 2026");
  });

  it("each kind in Turkish, with the plural the language has", () => {
    const tr1 = memoryTitle(card({ title_parts: { years_ago: 1, window: "day" } }), tTr, "tr");
    const tr3 = memoryTitle(card({ title_parts: { years_ago: 3, window: "day" } }), tTr, "tr");
    expect(tr1).toContain("1");
    expect(tr3).toContain("3");
    expect(tr3).not.toBe(memoryTitle(card({ title_parts: { years_ago: 3, window: "day" } }), tEn, "en"));
    expect(memoryTitle(card({ title_parts: { years_ago: 2, window: "week" } }), tTr, "tr")).toContain("2");
    expect(memoryTitle(card({ kind: "trip_anniversary", title_parts: { years_ago: 2, places: ["Kaş"] } }), tTr, "tr")).toMatch(/Kaş.*2/);
    expect(memoryTitle(card({ kind: "recent_trip", title_parts: { places: ["Kaş"] } }), tTr, "tr")).toContain("Kaş");
    expect(memoryTitle(card({ key: "month:2026-11", kind: "month_highlights", title_parts: { month: "2026-11" } }), tTr, "tr")).toContain("Kasım 2026");
  });

  it("a trip with no place name still has a title", () => {
    expect(memoryTitle(card({ kind: "trip_anniversary", title_parts: { years_ago: 4, places: [] } }), tEn, "en")).toBe("4 years ago");
    expect(memoryTitle(card({ kind: "recent_trip", title_parts: {} }), tEn, "en")).toBe("Memories");
  });
});

describe("memoryKeyLabel", () => {
  it("a day memory is its full date, a month its month and year, a hidden day its month and day", () => {
    expect(memoryKeyLabel("otd:2023-12-09", "tr")).toBe("9 Aralık 2023");
    expect(memoryKeyLabel("otdw:2023-12-09", "tr")).toBe("9 Aralık 2023");
    expect(memoryKeyLabel("month:2026-11", "tr")).toBe("Kasım 2026");
    expect(memoryKeyLabel("day:02-29", "tr")).toBe("29 Şubat");
    expect(memoryKeyLabel("otd:2023-12-09", "en")).toMatch(/December/);
  });

  it("a trip is the span of its two taken_at bounds", () => {
    // 2025-06-12 10:00 UTC to 2025-06-14 10:00 UTC
    const label = memoryKeyLabel("trip:1749722400-1749895200", "en");
    expect(label).toMatch(/12/);
    expect(label).toMatch(/14/);
    expect(label).toMatch(/2025/);
  });
});
