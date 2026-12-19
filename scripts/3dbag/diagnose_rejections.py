"""Read-only forensic rejection & coverage ceiling diagnostic for canonical 3DBAG runs.

Inspects a prepared/screened 3DBAG SQLite database, the canonical OSM SQLite index, and a baked
candidate directory's `*.sqlite.buildings.json` sidecars to break down the three dominant rejection
categories (`unavailable`, `disagreement`, `quality`) by count and OSM footprint area.

Usage:
    python scripts/3dbag/diagnose_rejections.py <screened.sqlite> <overijssel.sqlite> <candidate-dir> [--out report.json]
"""

import argparse
import json
import pathlib
import sqlite3
import zlib
from collections import Counter, defaultdict
from contextlib import closing


def area_bucket(area):
    if area < 10:
        return "<10m2"
    if area < 25:
        return "10-25m2"
    if area < 60:
        return "25-60m2"
    if area < 150:
        return "60-150m2"
    return ">=150m2"


def iou_bucket(iou):
    if iou is None:
        return "unknown"
    if iou < 0.5:
        return "<0.50"
    if iou < 0.78:
        return "0.50-0.78"
    if iou < 0.85:
        return "0.78-0.85"
    if iou < 0.90:
        return "0.85-0.90"
    return ">=0.90"


def overlap_bucket(val):
    if val is None or val == 0:
        return "0"
    try:
        f = float(val)
    except (TypeError, ValueError):
        return "non-numeric"
    if f <= 0.05:
        return "(0,0.05]"
    if f <= 0.5:
        return "(0.05,0.5]"
    return ">0.5"


def _add_metric(bucket_map, key, area):
    entry = bucket_map[key]
    entry["count"] += 1
    entry["area"] += area


def _format_map(bucket_map, total_count, total_area):
    rows = []
    for key, val in sorted(bucket_map.items(), key=lambda kv: (-kv[1]["count"], kv[0])):
        rows.append(
            dict(
                key=key,
                count=val["count"],
                pctCount=round(100.0 * val["count"] / total_count, 3) if total_count else 0.0,
                areaM2=round(val["area"], 2),
                pctArea=round(100.0 * val["area"] / total_area, 3) if total_area else 0.0,
            )
        )
    return rows


def diagnose(bag_path, osm_path, candidate_dir, out_path=None):
    mosaic = json.loads((candidate_dir / "mosaic.json").read_text(encoding="utf-8"))
    audits = {}
    for shard in mosaic["shards"]:
        bounds = shard["studyUtmBounds"]
        sidecar = candidate_dir / (shard["id"] + ".sqlite.buildings.json")
        for r in json.loads(sidecar.read_text(encoding="utf-8")):
            if (
                r["e"] < bounds["minEasting"]
                or r["e"] >= bounds["maxEasting"]
                or r["n"] < bounds["minNorthing"]
                or r["n"] >= bounds["maxNorthing"]
            ):
                continue
            prev = audits.get(r["id"])
            if prev:
                prev["area"] += r["area"]
            else:
                audits[r["id"]] = dict(r)

    total_count = len(audits)
    total_area = sum(r["area"] for r in audits.values())

    cat_stats = defaultdict(lambda: dict(count=0, area=0.0))
    detail_stats = defaultdict(lambda: dict(count=0, area=0.0))
    waived_stats = defaultdict(lambda: dict(count=0, area=0.0))
    unavail_by_detail = defaultdict(lambda: dict(count=0, area=0.0))
    unavail_by_area = defaultdict(lambda: dict(count=0, area=0.0))
    unavail_by_type = defaultdict(lambda: dict(count=0, area=0.0))
    disagree_by_detail = defaultdict(lambda: dict(count=0, area=0.0))
    disagree_by_iou = defaultdict(lambda: dict(count=0, area=0.0))
    disagree_by_area = defaultdict(lambda: dict(count=0, area=0.0))
    quality_by_detail = defaultdict(lambda: dict(count=0, area=0.0))
    quality_by_pw = defaultdict(lambda: dict(count=0, area=0.0))
    quality_by_overlap = defaultdict(lambda: dict(count=0, area=0.0))
    quality_by_flags = defaultdict(lambda: dict(count=0, area=0.0))

    with closing(
        sqlite3.connect(bag_path.resolve().as_uri() + "?mode=ro", uri=True)
    ) as bag_db, closing(
        sqlite3.connect(osm_path.resolve().as_uri() + "?mode=ro", uri=True)
    ) as osm_db:
        bag_info = json.loads(bag_db.execute("select info from metadata").fetchone()[0])
        db_status_counts = dict(
            bag_db.execute("select status, count(*) from buildings group by status").fetchall()
        )

        # Cross-tab all prepared `quality` records in the SQLite database itself.
        db_quality_breakdown = Counter()
        for (payload,) in bag_db.execute(
            "select payload from buildings where status='quality' and payload is not null"
        ):
            row = json.loads(zlib.decompress(payload))
            q = row.get("quality", {})
            key = "|".join(
                [
                    f"detail={row.get('qualityDetail', 'legacy')}",
                    f"pw_onv={q.get('b3_pw_onvoldoende')}",
                    f"pw={q.get('b3_pw_selectie_reden')}",
                    f"ov={overlap_bucket(q.get('b3_bag_bag_overlap'))}",
                    f"ki={q.get('b3_kwaliteitsindicator')}",
                    f"glas={q.get('b3_is_glas_dak')}",
                    f"v22={q.get('b3_val3dity_lod22') in ('[]', [])}",
                    f"v13={q.get('b3_val3dity_lod13') in ('[]', [])}",
                    f"v12={q.get('b3_val3dity_lod12') in ('[]', [])}",
                ]
            )
            db_quality_breakdown[key] += 1

        def osm_tags_for(osm_id):
            if osm_id.startswith("way/"):
                row = osm_db.execute(
                    "select tags_json from ways where id=?", (int(osm_id[4:]),)
                ).fetchone()
            elif osm_id.startswith("relation/"):
                row = osm_db.execute(
                    "select tags_json from relations where id=?", (int(osm_id[9:]),)
                ).fetchone()
            else:
                return {}
            return json.loads(row[0]) if row and row[0] else {}

        for r in audits.values():
            area = float(r["area"])
            cat = r.get("reason") or r["source"]
            det = (
                f"{r['reason']}:{r['detail']}"
                if r.get("reason") and r.get("detail")
                else (
                    r["reason"]
                    if r.get("reason")
                    else (f"{r['source']}:group-replaced" if r.get("groupReplaced") else f"{r['source']}:single")
                )
            )
            _add_metric(cat_stats, cat, area)
            _add_metric(detail_stats, det, area)
            for w in r.get("waivedChecks") or []:
                _add_metric(waived_stats, w, area)

            reason = r.get("reason", "")
            if reason == "unavailable":
                _add_metric(unavail_by_detail, r.get("detail") or "unclassified", area)
                _add_metric(unavail_by_area, area_bucket(area), area)
                tags = osm_tags_for(r["id"])
                _add_metric(unavail_by_type, str(tags.get("building") or "unknown"), area)
            elif reason == "disagreement":
                m = r.get("metrics") or {}
                _add_metric(disagree_by_detail, r.get("detail") or "unclassified", area)
                _add_metric(disagree_by_iou, iou_bucket(m.get("iou")), area)
                _add_metric(disagree_by_area, area_bucket(area), area)
            elif reason == "quality":
                _add_metric(quality_by_detail, r.get("detail") or "unclassified", area)
                rec = bag_db.execute(
                    "select payload from buildings where id=?", (r.get("ref"),)
                ).fetchone()
                if rec and rec[0]:
                    row = json.loads(zlib.decompress(rec[0]))
                    q = row.get("quality", {})
                    _add_metric(quality_by_pw, str(q.get("b3_pw_selectie_reden")), area)
                    _add_metric(
                        quality_by_overlap, overlap_bucket(q.get("b3_bag_bag_overlap")), area
                    )
                    flag_key = (
                        f"onv={q.get('b3_pw_onvoldoende')}|ki={q.get('b3_kwaliteitsindicator')}"
                        f"|v22={q.get('b3_val3dity_lod22') in ('[]', [])}"
                        f"|v13={q.get('b3_val3dity_lod13') in ('[]', [])}"
                        f"|v12={q.get('b3_val3dity_lod12') in ('[]', [])}"
                    )
                    _add_metric(quality_by_flags, flag_key, area)

    imported_count = sum(cat_stats[k]["count"] for k in ("2.2", "1.3", "1.2") if k in cat_stats)
    imported_area = sum(cat_stats[k]["area"] for k in ("2.2", "1.3", "1.2") if k in cat_stats)

    report = dict(
        providerIdentity=mosaic.get("buildingProvider", {}).get("identity"),
        preparePolicy=bag_info.get("preparePolicy", "prepare-v1"),
        screenPolicy=bag_info.get("screen", {}).get("policy"),
        totalLogical=total_count,
        totalAreaM2=round(total_area, 2),
        imported=dict(
            count=imported_count,
            pctCount=round(100.0 * imported_count / total_count, 3) if total_count else 0.0,
            areaM2=round(imported_area, 2),
            pctArea=round(100.0 * imported_area / total_area, 3) if total_area else 0.0,
        ),
        dbStatusCounts=db_status_counts,
        dbQualityBreakdown=db_quality_breakdown.most_common(30),
        byCategory=_format_map(cat_stats, total_count, total_area),
        byDetail=_format_map(detail_stats, total_count, total_area),
        waivedChecks=_format_map(waived_stats, total_count, total_area),
        unavailable=dict(
            byDetail=_format_map(unavail_by_detail, total_count, total_area),
            byAreaBucket=_format_map(unavail_by_area, total_count, total_area),
            byOsmBuildingType=_format_map(unavail_by_type, total_count, total_area)[:20],
        ),
        disagreement=dict(
            byDetail=_format_map(disagree_by_detail, total_count, total_area),
            byIouBucket=_format_map(disagree_by_iou, total_count, total_area),
            byAreaBucket=_format_map(disagree_by_area, total_count, total_area),
        ),
        quality=dict(
            byDetail=_format_map(quality_by_detail, total_count, total_area),
            byPwSelectionReason=_format_map(quality_by_pw, total_count, total_area),
            byBagOverlap=_format_map(quality_by_overlap, total_count, total_area),
            bySourceFlags=_format_map(quality_by_flags, total_count, total_area)[:20],
        ),
    )
    rendered = json.dumps(report, indent=2) + "\n"
    if out_path:
        out_path.write_text(rendered, encoding="utf-8")
    print(rendered)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("screened_sqlite", type=pathlib.Path)
    parser.add_argument("osm_sqlite", type=pathlib.Path)
    parser.add_argument("candidate_dir", type=pathlib.Path)
    parser.add_argument("--out", type=pathlib.Path, default=None)
    args = parser.parse_args()
    diagnose(args.screened_sqlite, args.osm_sqlite, args.candidate_dir, args.out)
