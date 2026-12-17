import { buildOverijsselSpatialIndex } from "../../src/server/osm/OverijsselIndexBuilder.ts";
import fs from "node:fs";
const [, , pbfPath, outIndexPath] = process.argv;
if (fs.existsSync(outIndexPath)) throw Error("Use a new research index path");
console.log(
  await buildOverijsselSpatialIndex({
    pbfPath,
    outIndexPath,
    allowCustomSnapshot: false,
  }),
);
