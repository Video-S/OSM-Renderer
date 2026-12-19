"""Plan-view conflict screen on imported footprints. No geometry edits."""

import sqlite3, json, zlib, sys, pathlib
from collections import Counter
import shapely as sh
from pyproj import Transformer


def db(file):
    return sqlite3.connect(pathlib.Path(file).resolve().as_uri() + "?mode=ro", uri=True)


osm, bag = db(sys.argv[1]), db(sys.argv[2])
root = pathlib.Path(sys.argv[3])
stats = Counter()
transform = Transformer.from_crs(4326, 25832, always_xy=True)


def point(lon, lat):
    e, n = transform.transform(lon, lat)
    return e, -n


shapes, ids = [], []
# Bounded Hengelo sub-window, 1 km square.
x, y, X, Y = 6.788, 52.258, 6.803, 52.267
lo, top = point(x, y)
hi, bottom = point(X, Y)
for file in root.glob("*.sqlite.buildings.json"):
    for row in json.loads(file.read_text()):
        if (
            row["source"] == "osm"
            or not (lo <= row["e"] < hi and bottom <= -row["n"] < top)
            or row["id"] in ids
        ):
            continue
        rings = json.loads(
            zlib.decompress(
                bag.execute(
                    "select payload from buildings where id=?", (row["ref"],)
                ).fetchone()[0]
            )
        )["outline"]
        ids.append(row["id"])
        shapes.append(sh.Polygon(rings[0], rings[1:]))
stats["buildings"] = len(ids)
original = {}
for i, k in enumerate(ids):
    if not k.startswith("way/"):
        continue
    refs = json.loads(
        osm.execute("select refs_json from ways where id=?", (int(k[4:]),)).fetchone()[
            0
        ]
    )
    shape = sh.Polygon(
        [
            point(*osm.execute("select lon,lat from nodes where id=?", (r,)).fetchone())
            for r in refs
        ]
    )
    if shape.is_valid:
        original[i] = shape
stats["originalWays"] = len(original)
flags = []
tree = sh.STRtree(shapes)
for i, p in enumerate(shapes):
    for j in tree.query(p):
        if i < j and p.intersection(shapes[j]).area > 0.05:
            flags.append(
                dict(
                    first=ids[i],
                    second=ids[j],
                    overlap=p.intersection(shapes[j]).area,
                    osm=(
                        original[i].intersection(original[j]).area
                        if i in original and j in original
                        else None
                    ),
                )
            )
            stats["importedPairsOverlapOver005m2"] += 1
            if (
                i in original
                and j in original
                and original[i].intersection(original[j]).area > 0.05
            ):
                stats["alsoOriginalOverlap"] += 1
for way, refs, tags in osm.execute(
    "select id,refs_json,tags_json from ways join way_rtree using(id) where max_lon>? and min_lon<? and max_lat>? and min_lat<?",
    (x, X, y, Y),
):
    t = json.loads(tags or "{}")
    kind = (
        "barrier"
        if "barrier" in t
        else (
            "path"
            if t.get("highway") in ("path", "footway", "pedestrian")
            else "road" if "highway" in t else None
        )
    )
    if not kind:
        continue
    pts = [
        point(*r)
        for i in json.loads(refs)
        if (r := osm.execute("select lon,lat from nodes where id=?", (i,)).fetchone())
    ]
    if len(pts) < 2:
        continue
    line = sh.LineString(pts)
    stats[kind + "Ways"] += 1
    for i in tree.query(line):
        if line.intersection(shapes[i].buffer(-0.2)).length > 0.5:
            stats[kind + "InteriorPairs"] += 1
            if i not in original:
                stats[kind + "NoControl"] += 1
            elif line.intersection(original[i].buffer(-0.2)).length > 0.5:
                stats[kind + "AlsoOriginal"] += 1
            else:
                flags.append(
                    dict(
                        first=ids[i],
                        second="way/" + str(way),
                        kind=kind,
                        crossing=line.intersection(shapes[i].buffer(-0.2)).length,
                        osm=line.intersection(original[i].buffer(-0.2)).length,
                    )
                )
                stats[kind + "New"] += 1
for lon, lat, tags in osm.execute(
    "select lon,lat,tags_json from nodes join tagged_node_rtree using(id) where min_lon>? and max_lon<? and min_lat>? and max_lat<? and tags_json like '%\"entrance\"%'",
    (x, X, y, Y),
):
    p = sh.Point(point(lon, lat))
    stats["entrances"] += 1
    if any(shapes[i].boundary.distance(p) <= 0.5 for i in tree.query(p.buffer(0.5))):
        stats["nearImportedWall"] += 1
print(json.dumps(dict(counts=stats, flags=flags), indent=2))
