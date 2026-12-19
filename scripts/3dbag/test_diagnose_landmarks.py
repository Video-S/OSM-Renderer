"""Unit tests for the read-only landmark diagnostic tool (TKT-056 WP1)."""

import json
import pathlib
import sqlite3
import tempfile
import unittest
import zlib

from diagnose_landmarks import (
    classify_landmark,
    diagnose_landmarks,
    utm32n_to_wgs84,
)


class TestDiagnoseLandmarks(unittest.TestCase):
    def test_utm32n_inverse_matches_enschede_centraal(self):
        # Enschede UTM 32N (356224 E, 5787822 N) -> ~6.8951 E, 52.2221 N
        lon, lat = utm32n_to_wgs84(356224.0, 5787822.0)
        self.assertAlmostEqual(lon, 6.8951, places=3)
        self.assertAlmostEqual(lat, 52.2221, places=3)

    def test_classify_landmark_categories(self):
        self.assertIn(
            "places_of_worship",
            classify_landmark({"building": "church", "name": "Grote Kerk"}, 800.0),
        )
        self.assertIn(
            "historic_heritage",
            classify_landmark({"building": "yes", "historic": "monument"}, 350.0),
        )
        self.assertIn(
            "stations_transit",
            classify_landmark({"building": "train_station"}, 1200.0),
        )
        self.assertIn(
            "large_or_tall_other",
            classify_landmark({"building": "apartments", "height": "28 m"}, 400.0),
        )
        self.assertEqual(classify_landmark({"building": "house"}, 90.0), [])

    def test_separates_policy_rejections_from_unavailable_and_compares(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            bag_path = root / "screened.sqlite"
            osm_path = root / "osm.sqlite"
            cand_a = root / "cand_a"
            cand_b = root / "cand_b"
            cand_a.mkdir()
            cand_b.mkdir()

            bag = sqlite3.connect(bag_path)
            bag.executescript(
                """
                create table metadata(info);
                create table buildings(id,status,payload,x,Xmax,z,Zmax);
                """
            )
            bag.execute(
                "insert into metadata values(?)",
                (json.dumps(dict(preparePolicy="prepare-v3", screen=dict(policy="plan-v3"))),),
            )
            bag.execute(
                "insert into buildings values(?,?,?,?,?,?,?)",
                (
                    "0153100000000001",
                    "2.2",
                    zlib.compress(json.dumps(dict(lod="2.2", height=42.0)).encode()),
                    0,
                    10,
                    0,
                    10,
                ),
            )
            bag.execute(
                "insert into buildings values(?,?,?,?,?,?,?)",
                (
                    "0153100000000002",
                    "quality",
                    zlib.compress(
                        json.dumps(
                            dict(reason="quality", qualityDetail="insufficient-pointcloud")
                        ).encode()
                    ),
                    0,
                    10,
                    0,
                    10,
                ),
            )
            bag.execute(
                "insert into buildings values(?,?,?,?,?,?,?)",
                (
                    "0153100000000003",
                    "2.2",
                    zlib.compress(json.dumps(dict(lod="2.2", height=18.0)).encode()),
                    0,
                    10,
                    0,
                    10,
                ),
            )
            bag.commit()
            bag.close()

            osm = sqlite3.connect(osm_path)
            osm.executescript(
                """
                create table ways(id,refs_json,tags_json);
                create table relations(id,members_json,tags_json);
                """
            )
            osm.execute(
                "insert into ways values(?,?,?)",
                (
                    101,
                    "[]",
                    json.dumps(
                        {
                            "building": "church",
                            "name": "Grote Kerk",
                            "ref:bag": "0153100000000001",
                        }
                    ),
                ),
            )
            osm.execute(
                "insert into ways values(?,?,?)",
                (
                    102,
                    "[]",
                    json.dumps(
                        {
                            "building": "museum",
                            "name": "Historic Museum",
                            "historic": "yes",
                            "ref:bag": "0153100000000002",
                        }
                    ),
                ),
            )
            osm.execute(
                "insert into ways values(?,?,?)",
                (
                    103,
                    "[]",
                    json.dumps(
                        {
                            "building": "train_station",
                            "name": "Station",
                            "ref:bag": "0153100000000003",
                        }
                    ),
                ),
            )
            osm.execute(
                "insert into ways values(?,?,?)",
                (104, "[]", json.dumps({"building": "house"})),
            )
            osm.execute(
                "insert into relations values(?,?,?)",
                (
                    900,
                    json.dumps(
                        [
                            {"type": "way", "ref": 101, "role": "outline"},
                            {"type": "way", "ref": 501, "role": "part"},
                            {"type": "way", "ref": 502, "role": "part"},
                        ]
                    ),
                    json.dumps({"type": "building"}),
                ),
            )
            osm.commit()
            osm.close()

            def write_cand(cdir, identity, policy, rows):
                pack = sqlite3.connect(cdir / "r00-c00.sqlite")
                pack.execute("create table metadata(key, value)")
                for k, v in [
                    ("tile_size_meters", "1024"),
                    ("min_tx", "347"),
                    ("max_tx", "350"),
                    ("min_ty", "5650"),
                    ("max_ty", "5653"),
                ]:
                    pack.execute("insert into metadata values(?,?)", (k, v))
                pack.commit()
                pack.close()
                (cdir / "mosaic.json").write_text(
                    json.dumps(
                        dict(
                            buildingProvider=dict(identity=identity, selectionPolicy=policy),
                            shards=[dict(id="r00-c00", file="r00-c00.sqlite")],
                        )
                    ),
                    encoding="utf-8",
                )
                (cdir / "r00-c00.sqlite.buildings.json").write_text(
                    json.dumps(rows), encoding="utf-8"
                )

            e, n = 356000.0, 5787000.0
            write_cand(
                cand_a,
                "3dbag-v6-priority-test",
                "priority",
                [
                    dict(
                        id="way/101",
                        component="way/101",
                        ref="0153100000000001",
                        area=1400.0,
                        e=e,
                        n=n,
                        source="osm",
                        reason="group",
                        detail="elevated-or-passage-member",
                    ),
                    dict(
                        id="way/102",
                        component="way/102",
                        ref="0153100000000002",
                        area=900.0,
                        e=e + 10,
                        n=n,
                        source="osm",
                        reason="quality",
                        detail="insufficient-pointcloud",
                    ),
                    dict(
                        id="way/103",
                        component="way/103",
                        ref="0153100000000003",
                        area=2400.0,
                        e=e + 20,
                        n=n,
                        source="2.2",
                        reason="",
                    ),
                    dict(
                        id="way/104",
                        component="way/104",
                        ref="",
                        area=85.0,
                        e=e + 30,
                        n=n,
                        source="osm",
                        reason="no-single-id",
                    ),
                ],
            )
            write_cand(
                cand_b,
                "3dbag-v7-auth-test",
                "authoritative",
                [
                    dict(
                        id="way/101",
                        component="way/101",
                        ref="0153100000000001",
                        area=1400.0,
                        e=e,
                        n=n,
                        source="2.2",
                        reason="",
                        groupReplaced=True,
                        replacedPartCount=2,
                    ),
                    dict(
                        id="way/102",
                        component="way/102",
                        ref="0153100000000002",
                        area=900.0,
                        e=e + 10,
                        n=n,
                        source="osm",
                        reason="quality",
                        detail="insufficient-pointcloud",
                    ),
                    dict(
                        id="way/103",
                        component="way/103",
                        ref="0153100000000003",
                        area=2400.0,
                        e=e + 20,
                        n=n,
                        source="2.2",
                        reason="",
                    ),
                    dict(
                        id="way/104",
                        component="way/104",
                        ref="",
                        area=85.0,
                        e=e + 30,
                        n=n,
                        source="osm",
                        reason="no-single-id",
                    ),
                ],
            )

            report = diagnose_landmarks(
                bag_path, osm_path, cand_a, compare_dir=cand_b, quiet=True
            )
            self.assertEqual(report["totalLandmarks"], 3)
            outcomes = {x["key"]: x["count"] for x in report["byOutcome"]}
            self.assertEqual(outcomes["imported"], 1)
            self.assertEqual(outcomes["rejected_by_policy"], 1)
            self.assertEqual(outcomes["no_reconstruction_available"], 1)
            self.assertEqual(report["topPolicyRejectedWorship"][0]["id"], "way/101")
            self.assertEqual(report["topPolicyRejectedWorship"][0]["relationPartCount"], 2)
            self.assertEqual(report["compareSummary"]["recoveredCount"], 1)
            self.assertEqual(report["compareSummary"]["regressedCount"], 0)
            self.assertEqual(report["compareSummary"]["topRecovered"][0]["id"], "way/101")


if __name__ == "__main__":
    unittest.main()
