"""Indexed fixtures for `plan-v3` physical conflict screening (TKT-056 WP5)."""

import json
import pathlib
import sqlite3
import tempfile
import unittest
import zlib

from pyproj import Transformer
from screen import screen


class Conflicts(unittest.TestCase):
    def test_plan_v3_overlap_annotation_multipolygon_and_covered_passages(self):
        with tempfile.TemporaryDirectory() as d:
            raw, osm, out = [
                pathlib.Path(d) / f"{n}.sqlite" for n in ("raw", "osm", "screened")
            ]
            a, b = sqlite3.connect(raw), sqlite3.connect(osm)
            a.executescript("""
                create table metadata(info);
                create table buildings(id,status,payload,x,Xmax,z,Zmax);
            """)
            b.executescript("""
                create table metadata(key,value);
                insert into metadata values('source_sha256','fixture');
                create table nodes(id,lon,lat);
                create table ways(id,refs_json,tags_json);
                create table way_rtree(id,min_lon,max_lon,min_lat,max_lat);
                create table relations(id,members_json,tags_json);
                create table relation_rtree(id,min_lon,max_lon,min_lat,max_lat);
            """)
            E, N = 350000, 5790000
            info = dict(
                osm="fixture",
                manifest=dict(bounds=[E - 100, N - 100, E + 150, N + 100]),
            )
            a.execute("insert into metadata values(?)", (json.dumps(info),))
            transform = Transformer.from_crs(25832, 4326, always_xy=True)

            def way(i, coords, tags=None):
                refs = []
                for j, (x, z) in enumerate(coords):
                    refs.append(i * 100 + j)
                    b.execute(
                        "insert into nodes values(?,?,?)",
                        (refs[-1], *transform.transform(x, -z)),
                    )
                b.execute(
                    "insert into ways values(?,?,?)",
                    (i, json.dumps(refs), json.dumps(tags) if tags is not None else None),
                )
                b.execute("insert into way_rtree values(?,6,7,52,53)", (i,))

            # 0 & 1 overlap by 1x10m -> annotated in providerOverlaps, NOT prematurely erased.
            # 2 crossed by new footway -> crossing-path
            # 3 crossed by existing footway -> 2.2
            # 4 crossed by bridge road -> 2.2
            for i, x in enumerate([E, E + 9, E + 30, E + 50, E + 70]):
                r = [[x, -N], [x + 10, -N], [x + 10, -N + 10], [x, -N + 10], [x, -N]]
                payload = zlib.compress(json.dumps(dict(outline=[r])).encode())
                a.execute(
                    "insert into buildings values(?,?,?,?,?,?,?)",
                    (str(i), "2.2", payload, x, x + 10, -N, -N + 10),
                )
                if i == 3:
                    way(i, r, {"building": "yes", "ref:bag": str(i)})
            way(6, [(E + 25, -N + 5), (E + 65, -N + 5)], {"highway": "footway"})
            way(
                7,
                [(E + 68, -N + 5), (E + 83, -N + 5)],
                {"highway": "primary", "bridge": "yes"},
            )

            # 5: new railway crossing -> crossing-railway
            # 6: pre-existing railway crossing -> 2.2
            # 7: bridge railway crossing -> 2.2
            for i, x in enumerate([E - 70, E - 50, E - 30], start=5):
                r = [[x, -N], [x + 10, -N], [x + 10, -N + 10], [x, -N + 10], [x, -N]]
                payload = zlib.compress(json.dumps(dict(outline=[r])).encode())
                a.execute(
                    "insert into buildings values(?,?,?,?,?,?,?)",
                    (str(i), "2.2", payload, x, x + 10, -N, -N + 10),
                )
                original = [[u + 0.48, v] for u, v in r] if i != 6 else r
                way(20 + i, original, {"building": "yes", "ref:bag": str(i)})
                tags = {"railway": "rail"}
                if i == 7:
                    tags["bridge"] = "yes"
                way(30 + i, [(x + 0.3, -N - 1), (x + 0.3, -N + 11)], tags)

            # 8: covered=yes passage through building -> NOT vetoed in plan-v3
            x8 = E + 90
            r8 = [[x8, -N], [x8 + 10, -N], [x8 + 10, -N + 10], [x8, -N + 10], [x8, -N]]
            a.execute(
                "insert into buildings values(?,?,?,?,?,?,?)",
                ("8", "2.2", zlib.compress(json.dumps(dict(outline=[r8])).encode()), x8, x8 + 10, -N, -N + 10),
            )
            way(40, [(x8 - 2, -N + 5), (x8 + 12, -N + 5)], {"highway": "service", "covered": "yes"})

            # 9: multipolygon building relation with pre-existing road crossing -> NOT vetoed in plan-v3
            x9 = E + 110
            r9_outer = [[x9, -N], [x9 + 20, -N], [x9 + 20, -N + 20], [x9, -N + 20], [x9, -N]]
            r9_inner = [[x9 + 6, -N + 6], [x9 + 14, -N + 6], [x9 + 14, -N + 14], [x9 + 6, -N + 14], [x9 + 6, -N + 6]]
            a.execute(
                "insert into buildings values(?,?,?,?,?,?,?)",
                ("9", "2.2", zlib.compress(json.dumps(dict(outline=[r9_outer, r9_inner])).encode()), x9, x9 + 20, -N, -N + 20),
            )
            way(50, r9_outer, None)
            way(51, r9_inner, None)
            b.execute(
                "insert into relations values(?,?,?)",
                (
                    500,
                    json.dumps([{"type": "way", "ref": 50, "role": "outer"}, {"type": "way", "ref": 51, "role": "inner"}]),
                    json.dumps({"type": "multipolygon", "building": "church", "ref:bag": "9"}),
                ),
            )
            b.execute("insert into relation_rtree values(500,6,7,52,53)")
            way(52, [(x9 - 2, -N + 3), (x9 + 22, -N + 3)], {"highway": "service"})

            # 10: multipolygon where sole ref:bag lives on the outer way + pre-existing road crossing -> NOT vetoed in plan-v4
            x10 = E + 135
            r10_outer = [[x10, -N], [x10 + 12, -N], [x10 + 12, -N + 12], [x10, -N + 12], [x10, -N]]
            a.execute(
                "insert into buildings values(?,?,?,?,?,?,?)",
                ("0153100000300010", "2.2", zlib.compress(json.dumps(dict(outline=[r10_outer])).encode()), x10, x10 + 12, -N, -N + 12),
            )
            way(60, r10_outer, {"building": "commercial", "ref:bag": "0153100000300010"})
            b.execute(
                "insert into relations values(?,?,?)",
                (
                    501,
                    json.dumps([{"type": "way", "ref": 60, "role": "outer"}]),
                    json.dumps({"type": "multipolygon", "building": "commercial"}),
                ),
            )
            b.execute("insert into relation_rtree values(501,6,7,52,53)")
            way(61, [(x10 - 2, -N + 5), (x10 + 14, -N + 5)], {"highway": "service"})

            for db in (a, b):
                db.commit()
                db.close()
            screen(raw, osm, out)
            db = sqlite3.connect(out)
            statuses = dict(db.execute("select id,status from buildings"))
            self.assertEqual(
                statuses,
                {
                    "0": "2.2",
                    "1": "2.2",
                    "2": "crossing-path",
                    "3": "2.2",
                    "4": "2.2",
                    "5": "crossing-railway",
                    "6": "2.2",
                    "7": "2.2",
                    "8": "2.2",
                    "9": "2.2",
                    "0153100000300010": "2.2",
                },
            )
            p0 = json.loads(zlib.decompress(db.execute("select payload from buildings where id='0'").fetchone()[0]))
            self.assertEqual(p0["providerOverlaps"][0]["id"], "1")
            meta = json.loads(db.execute("select info from metadata").fetchone()[0])
            self.assertEqual(meta["screen"]["policy"], "plan-v4")
            amb = [r[0] for r in db.execute("select id from ambiguous")]
            self.assertEqual(amb, [], "Outer-way + multipolygon pair must collapse to 1 logical owner (not ambiguous)")
            db.close()
            with self.assertRaises(FileExistsError):
                screen(raw, osm, out)


if __name__ == "__main__":
    unittest.main()
