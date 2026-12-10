import { afterEach, describe, expect, it, vi } from "vitest";
import { overpassQuery } from "../../src/mcp/map";

describe("map_data query", () => {
  afterEach(() => vi.restoreAllMocks());
  it("asks Overpass for roads, water and woods inside the box, with geometry", () => {
    const q = overpassQuery(54.0, 10.0, 54.01, 10.02);
    expect(q).toContain("[bbox:54,10,54.01,10.02]");
    expect(q).toContain('way["highway"]');
    expect(q).toContain('way["waterway"');
    expect(q).toContain("out geom qt;");
  });
});
