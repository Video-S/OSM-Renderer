import fs from "node:fs";
import { OverijsselOsmStore } from "./src/server/osm/OverijsselOsmStore.ts";
import { LocalGeoJsonProvider } from "./src/world/LocalGeoJsonProvider.ts";
import { createAlignedStudyGrid } from "./src/world/tiling/TileGrid.ts";
const [, , root, index] = process.argv;
const store = new OverijsselOsmStore(index, { allowCustomSnapshot: false });
const { snapshotId, sourceSha256, sourceBytes, osmTimestampIso } =
  store.getSnapshotMetadata();
fs.writeFileSync(
  root + "/source.json",
  JSON.stringify({ snapshotId, sourceSha256, sourceBytes, osmTimestampIso }),
);
for (const [site, centerLonLat] of Object.entries(
  JSON.parse(fs.readFileSync(root + "/sites.json")),
)) {
  const [centerLon, centerLat] = centerLonLat;
  const grid = createAlignedStudyGrid({
    name: site,
    centerLonLat,
    cols: 2,
    rows: 2,
    tileSizeMeters: 1024,
  });
  const { geojson } = store.queryRegion({
    centerLat,
    centerLon,
    radiusMeters: 380,
  });
  const groups = [];
  const data = new LocalGeoJsonProvider().parseGeoJson(
    geojson,
    site,
    undefined,
    undefined,
    {
      coordinateTransformer: grid.projection,
      disableRegionClipping: true,
      onBuildingGroup: (g) => groups.push(g),
    },
  );
  const { originEasting, originNorthing } = grid.projection;
  fs.writeFileSync(
    root + "/" + site + ".osm.json",
    JSON.stringify({
      centerLonLat,
      originEasting,
      originNorthing,
      groups,
      all: globalThis.outlines,
      buildings: data.buildings,
    }),
  );
}
