"""Offline physical infrastructure screening and overlap annotation (`plan-v3`, TKT-056 WP5).

Reuses an existing unscreened `prepare-v3` SQLite database without re-downloading or re-preparing.

Key improvements in `plan-v3` over `plan-v2`:
  1. Preserves valid prepared buildings when two raw 3DBAG rows overlap: instead of destructively
     erasing both buildings to `status='provider-overlap'` before selection knows which ones are
     linked or emitted, `plan-v3` records pairwise `providerOverlaps` metadata on the payload so
     `BagProvider` resolves 3DBAG-vs-3DBAG overlaps strictly among actually emitted candidates
     (with 3D vertical-interval checks and shared-wall sliver handling). Legacy `conservative` and
     `priority` policies continue to honour `providerOverlaps` conservatively if run on `plan-v3`.
  2. Assembles original OSM footprints from BOTH `ways` AND `relations` (`type=multipolygon` and
     `type=building`), including interior courtyard holes, so multipolygon buildings (complexes,
     churches, stations) are no longer falsely vetoed for pre-existing road/path crossings.
  3. Excludes covered passages (`covered=yes|arcade|colonnade|partial`), indoor ways (`indoor=yes`),
     and indoor corridors/elevators/proposed/construction highways from at-grade open-air crossing
     vetoes, while strictly preserving vetoes for newly buried open-air at-grade roads, railways,
     paths, and barriers.
"""

import json, pathlib, sqlite3, sys, time, zlib
from collections import Counter, defaultdict
from contextlib import ExitStack, closing
import shapely as sh
from shapely.ops import polygonize, unary_union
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

COVERED_VALUES = {"yes", "arcade", "colonnade", "partial"}
EXCLUDED_HIGHWAY_TYPES = {"corridor", "elevator", "proposed", "construction"}


def _is_at_grade_open_air_infrastructure(tags):
    if tags.get("area") == "yes":
        return False
    if tags.get("tunnel", "no") != "no":
        return False
    if tags.get("bridge", "no") != "no":
        return False
    if tags.get("layer", "0") != "0":
        return False
    if str(tags.get("covered", "no")).strip().lower() in COVERED_VALUES:
        return False
    if str(tags.get("indoor", "no")).strip().lower() == "yes":
        return False
    if "highway" in tags and str(tags.get("highway", "")).strip().lower() in EXCLUDED_HIGHWAY_TYPES:
        return False
    return (
        "highway" in tags
        or "barrier" in tags
        or tags.get("railway") in LINEAR_RAILWAYS
    )


def _infrastructure_kind(tags):
    if "barrier" in tags:
        return "barrier"
    if tags.get("highway") in ("path", "footway", "pedestrian"):
        return "path"
    if "highway" in tags:
        return "road"
    return "railway"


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

        # 1. Annotate raw provider-overlap pairs non-destructively (no premature erasure).
        provider_overlaps = defaultdict(list)
        for i, p in enumerate(polys):
            for j in tree.query(p):
                if i < j:
                    area = p.intersection(polys[j]).area
                    if area > 0.05:
                        area_r = round(float(area), 4)
                        provider_overlaps[ids[i]].append(dict(id=ids[j], areaM2=area_r))
                        provider_overlaps[ids[j]].append(dict(id=ids[i], areaM2=area_r))
        print("Overlap annotation", len(ids), len(provider_overlaps), flush=True)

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

        def assemble_multipolygon(members):
            outer_lines = []
            inner_lines = []
            for m in members:
                if m.get("type") != "way":
                    continue
                role = m.get("role") or "outer"
                if role not in ("outer", "inner", "outline", ""):
                    continue
                wrow = osm.execute(
                    "select refs_json from ways where id=?", (int(m["ref"]),)
                ).fetchone()
                if not wrow:
                    continue
                pts = coords(wrow[0])
                if len(pts) < 2:
                    continue
                ls = sh.LineString(pts)
                if role == "inner":
                    inner_lines.append(ls)
                else:
                    outer_lines.append(ls)
            if not outer_lines:
                return None
            outers = list(polygonize(unary_union(outer_lines)))
            if not outers:
                return None
            geom = unary_union(outers)
            if inner_lines:
                inners = list(polygonize(unary_union(inner_lines)))
                if inners:
                    geom = geom.difference(unary_union(inners))
            if not geom.is_valid:
                geom = geom.buffer(0)
            return geom if not geom.is_empty else None

        ways = {}
        rel_members = {}
        roads = []
        for refs, tags in osm.execute(
            "select refs_json,tags_json from ways join way_rtree using(id) where max_lon>? and min_lon<? and max_lat>? and min_lat<? and tags_json is not null order by id",
            (lon, LON, lat, LAT),
        ):
            t = json.loads(tags)
            if "ref:bag" in t and "building" in t:
                raw_ref = t["ref:bag"]
                ways[normalize_bag_ref(raw_ref) or raw_ref] = refs
            if _is_at_grade_open_air_infrastructure(t):
                roads.append((refs, _infrastructure_kind(t)))

        has_relations = bool(
            osm.execute(
                "select 1 from sqlite_master where type='table' and name='relations'"
            ).fetchone()
        )
        has_rel_rtree = bool(
            osm.execute(
                "select 1 from sqlite_master where type='table' and name='relation_rtree'"
            ).fetchone()
        )
        if has_relations:
            if has_rel_rtree:
                rel_rows = osm.execute(
                    "select r.members_json, r.tags_json from relations r join relation_rtree rt using(id) "
                    "where rt.max_lon>? and rt.min_lon<? and rt.max_lat>? and rt.min_lat<? "
                    "and r.tags_json is not null order by r.id",
                    (lon, LON, lat, LAT),
                )
            else:
                rel_rows = osm.execute(
                    "select members_json, tags_json from relations where tags_json is not null order by id"
                )
            for members_json, tags in rel_rows:
                t = json.loads(tags)
                if "ref:bag" in t and ("building" in t or t.get("type") == "building"):
                    raw_ref = t["ref:bag"]
                    norm = normalize_bag_ref(raw_ref) or raw_ref
                    if norm not in ways and norm not in rel_members:
                        rel_members[norm] = json.loads(members_json)

        originals = {}

        def get_original_buffered(i):
            if i in originals:
                return originals[i]
            originals[i] = None
            bid = ids[i]
            original = ways.get(bid)
            if original:
                pts = coords(original)
                if len(pts) >= 4 and pts[0] == pts[-1]:
                    p = sh.Polygon(pts)
                    if not p.is_valid:
                        p = p.buffer(0)
                    if p.is_valid and not p.is_empty:
                        originals[i] = p.buffer(-0.2)
            elif bid in rel_members:
                mp = assemble_multipolygon(rel_members[bid])
                if mp is not None:
                    originals[i] = mp.buffer(-0.2)
            return originals[i]

        rejected = {}
        screen_crossings = defaultdict(list)
        for refs, kind in roads:
            pts = coords(refs)
            if not pts:
                continue
            line = sh.LineString(pts)
            for i in tree.query(line, predicate="intersects"):
                bag_len = line.intersection(polys[i].buffer(-0.2)).length
                if bag_len <= 0.5:
                    continue
                orig_geom = get_original_buffered(i)
                orig_len = (
                    line.intersection(orig_geom).length
                    if orig_geom is not None and not orig_geom.is_empty
                    else 0.0
                )
                newly_introduced = orig_geom is None or orig_len <= 0.5
                screen_crossings[ids[i]].append(
                    dict(
                        kind=kind,
                        lengthM=round(float(bag_len), 3),
                        existingLengthM=round(float(orig_len), 3),
                        newlyIntroduced=bool(newly_introduced),
                    )
                )
                if newly_introduced and ids[i] not in rejected:
                    rejected[ids[i]] = "crossing-" + kind

        db = stack.enter_context(closing(sqlite3.connect(tmp)))
        raw.backup(db)
        modified_ids = sorted(
            set(rejected.keys())
            | set(provider_overlaps.keys())
            | set(screen_crossings.keys())
        )
        for k in modified_ids:
            status_orig, payload_orig = raw.execute(
                "select status,payload from buildings where id=?", (k,)
            ).fetchone()
            row = json.loads(zlib.decompress(payload_orig))
            new_status = status_orig
            if k in provider_overlaps:
                row["providerOverlaps"] = provider_overlaps[k]
            if k in screen_crossings:
                row["screenCrossings"] = screen_crossings[k]
            if k in rejected:
                row["reason"] = rejected[k]
                new_status = rejected[k]
            db.execute(
                "update buildings set status=?,payload=? where id=?",
                (
                    new_status,
                    zlib.compress(json.dumps(row, separators=(",", ":")).encode(), 1),
                    k,
                ),
            )
        info["screen"] = dict(
            policy="plan-v3",
            script=digest(pathlib.Path(__file__)),
            input=digest(source),
            indexed=len(ids),
            lines=len(roads),
            providerOverlapAnnotated=len(provider_overlaps),
            multipolygonOriginalsIndexed=len(rel_members),
            vetoes=Counter(rejected.values()),
        )
        db.execute("update metadata set info=?", (json.dumps(info),))
        db.commit()
    tmp.rename(out)
    print(info["screen"], time.perf_counter() - start)


if __name__ == "__main__":
    screen(*map(pathlib.Path, sys.argv[1:]))
