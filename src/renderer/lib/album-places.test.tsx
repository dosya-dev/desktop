import { describe, expect, it } from "vitest";
import { placeName, tripTitle } from "./album-places.ts";

describe("country-only places", () => {
  const places = [
    { key: "IS", name: "Iceland", country_code: "IS", country: "Iceland", count: 3 },
    { key: "TR:Kaş", name: "Kaş", country_code: "TR", country: "Türkiye", count: 2 },
  ];
  it("reads the country in the app language in the title and the section heading", () => {
    const trip = { title_places: ["Iceland", "Kaş"], extra_places: 0, places };
    expect(tripTitle(trip, "Unnamed", "tr")).toBe("İzlanda · Kaş");
    expect(tripTitle(trip, "Unnamed", "en")).toBe("Iceland · Kaş");
    expect(placeName(places[0], "Unnamed", "tr")).toBe("İzlanda");
    expect(placeName(places[0], "Unnamed", "en")).toBe("Iceland");
    expect(placeName(places[1], "Unnamed", "tr")).toBe("Kaş");
  });
});
