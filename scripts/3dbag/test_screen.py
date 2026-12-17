"""Small indexed fixture for the cross-shard physical conflict policy."""

import json
import pathlib
import sqlite3
import tempfile
import unittest
import zlib

from pyproj import Transformer
from screen import screen


class Conflicts(unittest.TestCase):
    def test_overlap_new_crossing_and_existing_crossing(self):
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
            """)
            E, N = 350000, 5790000
            info = dict(
                osm="fixture",
                manifest=dict(bounds=[E - 100, N - 100, E + 100, N + 100]),
            )
            a.execute("insert into metadata values(?)", (json.dumps(info),))
            transform = Transformer.from_crs(25832, 4326, always_xy=True)

            def way(i, coords, tags):
                refs = []
                for j, (x, z) in enumerate(coords):
                    refs.append(i * 10 + j)
                    b.execute(
                        "insert into nodes values(?,?,?)",
                        (refs[-1], *transform.transform(x, -z)),
                    )
                b.execute(
                    "insert into ways values(?,?,?)",
                    (i, json.dumps(refs), json.dumps(tags)),
                )
                b.execute("insert into way_rtree values(?,6,7,52,53)", (i,))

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
            # Provider footprint differs from the original by 0.48 m (IoU > 0.9).
            # This introduces a rail crossing into a footprint that can pass selectShell.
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
            for db in (a, b):
                db.commit()
                db.close()
            screen(raw, osm, out)
            db = sqlite3.connect(out)
            self.assertEqual(
                dict(db.execute("select id,status from buildings")),
                {
                    "0": "provider-overlap",
                    "1": "provider-overlap",
                    "2": "crossing-path",
                    "3": "2.2",
                    "4": "2.2",
                    "5": "crossing-railway",
                    "6": "2.2",
                    "7": "2.2",
                },
            )
            db.close()
            with self.assertRaises(FileExistsError):
                screen(raw, osm, out)


if __name__ == "__main__":
    unittest.main()
