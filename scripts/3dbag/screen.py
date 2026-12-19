"""Conservative spatial vetoes, applied once to the bounded provider index."""

import json, pathlib, sqlite3, sys, time, zlib
from collections import Counter
from contextlib import ExitStack, closing
import shapely as sh
from pyproj import Transformer
from download import digest
from prepare import normalize_bag_ref

# Linear track types represented by the production railway catalogue.
# Turntables are not linear infrastructure; platforms and other railway POIs
# are deliberately not treated as tracks.
LINEAR_RAILWAYS = {
    "rail", "light_rail", "subway", "tram", "narrow_gauge", "monorail",
    "funicular", "miniature", "construction", "disused", "abandoned", "preserved",
}


def screen(source, index, out):
    start = time.perf_counter()
    if out.exists():
        raise FileExistsError(out)
    tmp = out.with_suffix(".partial")
    if tmp.exists():
        raise FileExistsError(tmp)
    # Close all SQLite handles before publishing the screened database, including on exceptions.
    with ExitStack() as stack:
        osm = stack.enter_context(
            closing(sqlite3.connect(index.resolve().as_uri() + "?mode=ro", uri=True))
        )
        raw = stack.enter_context(
            closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True))
        )
        info = json.loads(raw.execute("select info from metadata").fetchone()[0])
        if (
            info.get("screen")
            or info["osm"]
            != dict(osm.execute("select key,value from metadata"))["source_sha256"]
        ):
            raise ValueError("Expected unscreened data and the same OSM snapshot")
        # Include adjacent query context. No network, matching by proximity or edits to OSM.
        x, y, X, Y = info["manifest"]["bounds"]
        lon, lat, LON, LAT = Transformer.from_crs(
            25832, 4326, always_xy=True
        ).transform_bounds(x - 256, y - 256, X + 256, Y + 256)
        ids = []
        polys = []
        for k, data in raw.execute(
            "select id,payload from buildings where status in ('2.2','1.3','1.2') and Xmax>=? and x<=? and Zmax>=? and z<=? order by id",
            (x - 128, X + 128, -Y - 128, -y + 128),
        ):
            rings = json.loads(zlib.decompress(data))["outline"]
            p = sh.Polygon(rings[0], rings[1:])
            if not p.is_valid:
                raise ValueError(k)
            ids.append(k)
            polys.append(p)
        tree = sh.STRtree(polys)
        rejected = {}
        for i, p in enumerate(polys):
            for j in tree.query(p):
                if i < j and p.intersection(polys[j]).area > 0.05:
                    rejected[ids[i]] = rejected[ids[j]] = "provider-overlap"
        print("Overlap check", len(ids), len(rejected), flush=True)
        trans = Transformer.from_crs(4326, 25832, always_xy=True)

        def coords(refs):
            pts = [
                r
                for i in json.loads(refs)
                if (
                    r := osm.execute(
                        "select lon,lat from nodes where id=?", (i,)
                    ).fetchone()
                )
            ]
            if len(pts) < 2:
                return []
            es, ns = trans.transform(*zip(*pts))
            return list(zip(es, (-v for v in ns)))

        originals = {}

        def new_crossing(i, line):
            if i not in originals:
                originals[i] = None
                original = ways.get(ids[i])
                if original:
                    pts = coords(original)
                    if len(pts) >= 4 and pts[0] == pts[-1]:
                        p = sh.Polygon(pts)
                        if p.is_valid:
                            originals[i] = p.buffer(-0.2)
            return originals[i] is None or line.intersection(originals[i]).length <= 0.5

        ways = {}
        roads = []
        for refs, tags in osm.execute(
            "select refs_json,tags_json from ways join way_rtree using(id) where max_lon>? and min_lon<? and max_lat>? and min_lat<? and tags_json is not null order by id",
            (lon, LON, lat, LAT),
        ):
            t = json.loads(tags)
            if "ref:bag" in t and "building" in t:
                raw_ref = t["ref:bag"]
                ways[normalize_bag_ref(raw_ref) or raw_ref] = refs
            if (
                ("highway" in t or "barrier" in t or t.get("railway") in LINEAR_RAILWAYS)
                and t.get("area") != "yes"
                and t.get("tunnel", "no") == "no"
                and t.get("bridge", "no") == "no"
                and t.get("layer", "0") == "0"
            ):
                roads.append(
                    (
                        refs,
                        (
                            "barrier"
                            if "barrier" in t
                            else (
                                "path"
                                if t.get("highway") in ("path", "footway", "pedestrian")
                                else "road" if "highway" in t else "railway"
                            )
                        ),
                    )
                )
        for refs, kind in roads:
            pts = coords(refs)
            if not pts:
                continue
            line = sh.LineString(pts)
            for i in tree.query(line, predicate="intersects"):
                if (
                    ids[i] not in rejected
                    and line.intersection(polys[i].buffer(-0.2)).length > 0.5
                    and new_crossing(i, line)
                ):
                    rejected[ids[i]] = "crossing-" + kind
        db = stack.enter_context(closing(sqlite3.connect(tmp)))
        raw.backup(db)
        for k, reason in sorted(rejected.items()):
            row = json.loads(
                zlib.decompress(
                    raw.execute(
                        "select payload from buildings where id=?", (k,)
                    ).fetchone()[0]
                )
            )
            row["reason"] = reason
            db.execute(
                "update buildings set status=?,payload=? where id=?",
                (
                    reason,
                    zlib.compress(json.dumps(row, separators=(",", ":")).encode(), 1),
                    k,
                ),
            )
        info["screen"] = dict(
            policy="plan-v2",
            script=digest(pathlib.Path(__file__)),
            input=digest(source),
            indexed=len(ids),
            lines=len(roads),
            vetoes=Counter(rejected.values()),
        )
        db.execute("update metadata set info=?", (json.dumps(info),))
        db.commit()
    tmp.rename(out)
    print(info["screen"], time.perf_counter() - start)


if __name__ == "__main__":
    screen(*map(pathlib.Path, sys.argv[1:]))
