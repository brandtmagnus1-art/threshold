/**
 * map_data: roads, paths, water and woods for a small area, from OpenStreetMap (Overpass API).
 * For a map under a GPS track. The Overpass answer is passed through as text, not parsed:
 * a Worker on the Free plan has about 10 ms of CPU, and parsing a large answer would use it up.
 * Answers are cached for 30 days per rounded area, which also keeps the load on Overpass low.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fail, UserError } from "./format";
import { REPO_URL } from "../env";

const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter",
  "https://z.overpass-api.de/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
];
const MAX_LAT = 0.03; // about 3.3 km
const MAX_LON = 0.05; // about 3.3 km at 55 degrees north
const MAX_CHARS = 900_000;
const ATTRIBUTION = "© OpenStreetMap contributors, ODbL (openstreetmap.org/copyright)";
const CACHE_SECONDS = 30 * 24 * 3600;

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

export function overpassQuery(south: number, west: number, north: number, east: number): string {
  const bb = `${south},${west},${north},${east}`;
  return [
    `[out:json][timeout:20][maxsize:2000000][bbox:${bb}];`,
    "(",
    `way["highway"]["highway"!~"^(proposed|construction|corridor|elevator|bus_guideway|raceway|platform|rest_area|services)$"];`,
    `way["waterway"~"^(river|stream|canal)$"];`,
    `way["natural"~"^(water|wood|coastline)$"];`,
    `way["landuse"="forest"];`,
    `way["leisure"="park"];`,
    ");",
    "out geom qt;",
  ].join("");
}

export function registerMapTools(server: McpServer): void {
  server.registerTool(
    "map_data",
    {
      title: "Map data for a small area (OpenStreetMap)",
      description:
        "Roads, paths, water and woods in a bounding box (south, west, north, east in degrees) as OpenStreetMap ways with geometry, to draw a simple map under a GPS track. The box may be at most 0.03 degrees of latitude by 0.05 degrees of longitude (about 3 km); use several calls for a larger area. The result is JSON text: {attribution, data: Overpass answer}. Show the attribution wherever the map is shown.",
      inputSchema: {
        south: z.number().min(-90).max(90),
        west: z.number().min(-180).max(180),
        north: z.number().min(-90).max(90),
        east: z.number().min(-180).max(180),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (a: { south: number; west: number; north: number; east: number }) => {
      try {
        // Round outwards to a 0.0001 degree grid, so nearby requests share one cache entry.
        const south = Math.floor(a.south * 1e4) / 1e4;
        const west = Math.floor(a.west * 1e4) / 1e4;
        const north = Math.ceil(a.north * 1e4) / 1e4;
        const east = Math.ceil(a.east * 1e4) / 1e4;
        if (!(north > south) || !(east > west)) throw new UserError("north must be larger than south, and east larger than west.");
        if (north - south > MAX_LAT + 1e-9 || east - west > MAX_LON + 1e-9) {
          throw new UserError(`The area is too large: at most ${MAX_LAT} degrees of latitude and ${MAX_LON} degrees of longitude per call.`);
        }
        const key = new Request(`https://map-cache.invalid/v1/${round4(south)}/${round4(west)}/${round4(north)}/${round4(east)}`);
        const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
        const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
        let raw: string;
        if (hit) {
          raw = await hit.text();
        } else {
          let got: string | undefined;
          let note = "";
          let lastStatus = 0;
          const trace: string[] = [];
          const t0 = Date.now();
          for (const endpoint of ENDPOINTS) {
            if (Date.now() - t0 > 28_000) break;
            try {
              const r = await fetch(endpoint, {
                method: "POST",
                signal: AbortSignal.timeout(Math.min(9_000, Math.max(3_000, 33_000 - (Date.now() - t0)))),
                headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": `Threshold-map/1.0 (${REPO_URL})`, Accept: "application/json" },
                body: `data=${encodeURIComponent(overpassQuery(south, west, north, east))}`,
              });
              if (r.ok) {
                const body = await r.text();
                if (body.startsWith("{")) {
                  got = body;
                  break;
                }
                const rm = /<remark>([^<]*)/.exec(body);
                trace.push(`${new URL(endpoint).hostname}:text`);
                note = (rm ? rm[1] : body.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(-160);
                lastStatus = -1;
              } else {
                lastStatus = r.status;
                trace.push(`${new URL(endpoint).hostname}:${r.status}`);
              }
            } catch {
              lastStatus = 0;
              trace.push(`${new URL(endpoint).hostname}:err`);
            }
          }
          if (got === undefined) {
            throw new UserError(
              (lastStatus === 429 || lastStatus === 504 || lastStatus === 0
                ? "The map servers (Overpass) are busy or unreachable right now. Try again in a minute."
                : lastStatus === -1
                  ? `The map servers returned an unexpected answer${note ? `: ${note}` : ""}.`
                  : `The map servers answered with status ${lastStatus}.`) + ` [${trace.join(", ")}]`,
            );
          }
          raw = got;
          if (raw.length > MAX_CHARS) throw new UserError("This area has too much detail for one call. Use a smaller box.");
          if (!raw.startsWith("{")) throw new UserError("The map server returned an unexpected answer. Try again later.");
          if (cache) {
            const store = new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_SECONDS}` } });
            await cache.put(key, store).catch(() => {});
          }
        }
        return { content: [{ type: "text" as const, text: `{"attribution":${JSON.stringify(ATTRIBUTION)},"data":${raw}}` }] };
      } catch (err) {
        return fail(err);
      }
    },
  );
}
