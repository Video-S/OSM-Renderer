"""Regression tests for diagnose_rejections.py using the actual compact mosaic.json layout."""

import json
import pathlib
import sqlite3
import tempfile
import unittest
import zlib
from contextlib import closing

from diagnose_rejections import diagnose, resolve_shard_bounds


def _write_shard_pack(path, tile_size, min_tx, max_tx, min_ty, max_ty):
    with closing(sqlite3.connect(path)) as db:
        db.execute("create table metadata(key text primary key, value text)")
        rows = [
            ("tile_size_meters", str(tile_size)),
            ("min_tx", str(min_tx)),
            ("max_tx", str(max_tx)),
            ("min_ty", str(min_ty)),
            ("max_ty", str(max_ty)),
        ]
        db.executemany("insert into metadata values(?,?)", rows)
        db.commit()


class DiagnoseRejectionsTest(unittest.TestCase):
    def test_compact_mosaic_bounds_reconstruction_and_reconciliation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            cand_dir = root / "candidate"
            cand_dir.mkdir()

            # Two adjacent 4x4-tile shards (tile_size = 1024 m):
            # r00-c00: tx in [350..353] -> E in [358400, 362496), ty in [5650..5653] -> N in [5785600, 5789696)
            # r00-c01: tx in [354..357] -> E in [362496, 366592), ty in [5650..5653] -> N in [5785600, 5789696)
            _write_shard_pack(cand_dir / "r00-c00.sqlite", 1024, 350, 353, 5650, 5653)
            _write_shard_pack(cand_dir / "r00-c01.sqlite", 1024, 354, 357, 5650, 5653)

            # Exact compact RegionalMosaicIndex format (no studyUtmBounds on shard entries!)
            mosaic = {
                "buildingProvider": {"identity": "3dbag-v6:deadbeef:1024"},
                "shards": [
                    {"id": "r00-c00", "file": "r00-c00.sqlite"},
                    {"id": "r00-c01", "file": "r00-c01.sqlite"},
                ],
            }
            (cand_dir / "mosaic.json").write_text(json.dumps(mosaic), encoding="utf-8")

            # Verify resolve_shard_bounds matches TileGrid.ts contract exactly.
            b0 = resolve_shard_bounds(cand_dir, mosaic["shards"][0])
            self.assertEqual(
                b0,
                dict(
                    minEasting=350 * 1024.0,
                    maxEasting=354 * 1024.0,
                    minNorthing=5650 * 1024.0,
                    maxNorthing=5654 * 1024.0,
                ),
            )
            b1 = resolve_shard_bounds(cand_dir, mosaic["shards"][1])
            self.assertEqual(b1["minEasting"], b0["maxEasting"])

            # Sidecars include:
            # - collar record outside shard bounds (must be ignored)
            # - seam-boundary building at exact e == 362496.0 (ignored in r00-c00, counted once in r00-c01)
            # - multi-component building in r00-c00 (areas 30 + 20 -> 50 m²)
            # - disagreement records across 0.78-0.90 and >=0.90 IoU buckets
            # - quality & unavailable records
            s0 = [
                # Outside west boundary (collar) -> ignored
                dict(id="way/900", component="way/900", ref="0153100000000900", e=358399.5, n=5786000.0, area=40.0, source="2.2", reason=""),
                # Exact east boundary (e == maxEasting) -> ignored here, owned by r00-c01
                dict(id="way/101", component="way/101", ref="0153100000000101", e=362496.0, n=5786000.0, area=80.0, source="2.2", reason=""),
                # Multi-component logical building way/102 (30 + 20 = 50 m²)
                dict(id="way/102", component="way/102#0", ref="0153100000000102", e=359000.0, n=5786000.0, area=30.0, source="1.3", reason="", waivedChecks=["quality-lower-lod"]),
                dict(id="way/102", component="way/102#1", ref="0153100000000102", e=359005.0, n=5786000.0, area=20.0, source="1.3", reason="", waivedChecks=["quality-lower-lod"]),
                # Disagreement 0.78-0.85 partial-footprint-mismatch
                dict(
                    id="way/103",
                    component="way/103",
                    ref="0153100000000103",
                    e=359500.0,
                    n=5786500.0,
                    area=120.0,
                    source="osm",
                    reason="disagreement",
                    detail="partial-footprint-mismatch",
                    metrics=dict(iou=0.82, centroidOffsetM=0.45, hausdorffM=1.20, areaRatio=0.86),
                ),
                # Disagreement >=0.90 centroid-only
                dict(
                    id="way/104",
                    component="way/104",
                    ref="0153100000000104",
                    e=360000.0,
                    n=5787000.0,
                    area=4000.0,
                    source="osm",
                    reason="disagreement",
                    detail="centroid-only",
                    metrics=dict(iou=0.93, centroidOffsetM=1.85, hausdorffM=4.20, areaRatio=0.94),
                ),
            ]
            s1 = [
                # Seam building owned by r00-c01 (e == minEasting)
                dict(id="way/101", component="way/101", ref="0153100000000101", e=362496.0, n=5786000.0, area=80.0, source="2.2", reason="", groupReplaced=True),
                # Quality rejection
                dict(id="way/105", component="way/105", ref="0153100000000105", e=363000.0, n=5786500.0, area=60.0, source="osm", reason="quality", detail="outdated-pointcloud"),
                # Unavailable rejection
                dict(id="way/106", component="way/106", ref="0153100000000106", e=363500.0, n=5787000.0, area=25.0, source="osm", reason="unavailable", detail="absent-in-3dbag"),
            ]
            (cand_dir / "r00-c00.sqlite.buildings.json").write_text(json.dumps(s0), encoding="utf-8")
            (cand_dir / "r00-c01.sqlite.buildings.json").write_text(json.dumps(s1), encoding="utf-8")

            # Minimal screened 3DBAG SQLite + OSM SQLite
            bag_db_path = root / "screened.sqlite"
            with closing(sqlite3.connect(bag_db_path)) as db:
                db.execute("create table metadata(info text)")
                db.execute("create table buildings(id text primary key, status text, payload blob)")
                db.execute(
                    "insert into metadata values(?)",
                    (json.dumps(dict(preparePolicy="prepare-v3", screen=dict(policy="plan-v2"))),),
                )
                q_payload = zlib.compress(
                    json.dumps(
                        dict(
                            qualityDetail="outdated-pointcloud",
                            quality=dict(
                                b3_pw_onvoldoende=False,
                                b3_pw_selectie_reden="_LATEST_BUT_OUTDATED",
                                b3_bag_bag_overlap=0.0,
                                b3_kwaliteitsindicator=False,
                                b3_is_glas_dak=False,
                                b3_val3dity_lod22="[]",
                                b3_val3dity_lod13="[]",
                                b3_val3dity_lod12="[]",
                            ),
                        )
                    ).encode("utf-8")
                )
                db.execute("insert into buildings values(?,?,?)", ("0153100000000105", "quality", q_payload))
                db.commit()

            osm_db_path = root / "overijssel.sqlite"
            with closing(sqlite3.connect(osm_db_path)) as db:
                db.execute("create table ways(id integer primary key, tags_json text)")
                db.execute("create table relations(id integer primary key, tags_json text)")
                db.execute("insert into ways values(?,?)", (106, json.dumps({"building": "shed"})))
                db.commit()

            out_json = root / "diagnostics.json"
            report = diagnose(bag_db_path, osm_db_path, cand_dir, out_path=out_json, quiet=True)
            self.assertTrue(out_json.exists())

            # Reconcile exact logical counts & summed multi-component area (matching compare-3dbag.ts):
            # 6 logical buildings: way/101 (80), way/102 (30+20=50), way/103 (120), way/104 (4000), way/105 (60), way/106 (25)
            self.assertEqual(report["selectionPolicy"], "conservative")
            self.assertEqual(report["preparePolicy"], "prepare-v3")
            self.assertEqual(report["screenPolicy"], "plan-v2")
            self.assertEqual(report["totalLogical"], 6)
            self.assertEqual(report["totalAreaM2"], 4335.0)
            self.assertEqual(report["imported"]["count"], 2)
            self.assertEqual(report["imported"]["areaM2"], 130.0)
            self.assertIn("footprintAreaChanges", report)
            self.assertEqual(report["footprintAreaChanges"]["priorityWaivedCount"], 0)

            # Disagreement breakdown includes IoU, IoU x detail, Hausdorff, centroid, areaRatio, and examples
            dis = report["disagreement"]
            self.assertEqual({r["key"]: r["count"] for r in dis["byIouBucket"]}, {"0.78-0.85": 1, ">=0.90": 1})
            self.assertEqual(
                {r["key"]: r["count"] for r in dis["byIouAndDetail"]},
                {"0.78-0.85|partial-footprint-mismatch": 1, ">=0.90|centroid-only": 1},
            )
            self.assertEqual(len(dis["topMidIouExamples"]), 1)
            self.assertEqual(dis["topMidIouExamples"][0]["id"], "way/103")
            self.assertEqual(len(dis["topHighIouExamples"]), 1)
            self.assertEqual(dis["topHighIouExamples"][0]["id"], "way/104")

            # Quality & unavailable reconciled
            self.assertEqual(report["quality"]["byPwSelectionReason"][0]["key"], "_LATEST_BUT_OUTDATED")
            self.assertEqual(report["unavailable"]["byOsmBuildingType"][0]["key"], "shed")

    def test_missing_pack_and_bounds_raises(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(FileNotFoundError):
                resolve_shard_bounds(pathlib.Path(tmp), {"id": "r99-c99", "file": "r99-c99.sqlite"})


if __name__ == "__main__":
    unittest.main()
