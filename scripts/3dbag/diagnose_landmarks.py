"""Read-only landmark & notable building diagnostic for 3DBAG runs (TKT-056 WP1).

Inspects a prepared/screened 3DBAG SQLite database, the canonical OSM SQLite index, and one
(or two, via `--compare`) baked candidate directory's `*.sqlite.buildings.json` sidecars to
identify churches, historic buildings, civic/institutional buildings, transit stations, towers,
and unusually large/tall buildings.

Explicitly separates:
  1. `imported`                    — currently rendered with reconstructed 3DBAG geometry.
  2. `rejected_by_policy`          — valid 3DBAG reconstruction exists, but was rejected by
                                     screening or selection policy (e.g. `outside-envelope`,
                                     `disagreement`, `group`, `neighbour`, `provider-overlap`,
                                     `crossing-*`, `ambiguous`, `open-or-elevated`).
  3. `no_reconstruction_available` — no usable 3DBAG reconstruction exists for this OSM building
                                     (missing/multi/malformed `ref:bag`, absent in 3DBAG,
                                     source quality/val3dity rejection, or duplicate).

Usage:
    python scripts/3dbag/diagnose_landmarks.py <screened.sqlite> <overijssel.sqlite> <candidate-dir> [--compare <other-dir>] [--out landmarks.json] [--min-area 1500] [--min-height 20]
"""

import argparse
import json
import math
import pathlib
import re
import sqlite3
import zlib
from collections import defaultdict
from contextlib import closing

from diagnose_rejections import resolve_shard_bounds, resolve_sidecar_path

WORSHIP_BUILDING_TYPES = frozenset(
    {"church", "cathedral", "chapel", "mosque", "synagogue", "temple", "shrine", "religious"}
)
HISTORIC_BUILDING_TYPES = frozenset(
    {"castle", "palace", "monastery", "abbey", "manor", "historic", "fort", "ruins"}
)
CIVIC_BUILDING_TYPES = frozenset(
    {
        "civic",
        "public",
        "townhall",
        "courthouse",
        "museum",
        "theatre",
        "hospital",
        "university",
        "college",
        "school",
        "stadium",
        "grandstand",
        "library",
        "fire_station",
        "government",
        "opera",
        "concert_hall",
    }
)
CIVIC_AMENITIES = frozenset(
    {
        "townhall",
        "courthouse",
        "theatre",
        "hospital",
        "university",
        "college",
        "library",
        "museum",
        "community_centre",
        "arts_centre",
        "concert_hall",
        "cinema",
        "exhibition_centre",
        "fire_station",
        "police",
    }
)
STATION_BUILDING_TYPES = frozenset({"train_station", "transportation", "station"})
TOWER_BUILDING_TYPES = frozenset({"tower", "bell_tower", "clock_tower", "water_tower", "windmill"})
TOWER_MAN_MADE = frozenset({"tower", "water_tower", "windmill", "lighthouse", "belfry"})
LARGE_COMMERCIAL_TYPES = frozenset(
    {
        "commercial",
        "retail",
        "industrial",
        "warehouse",
        "supermarket",
        "factory",
        "office",
        "hotel",
        "mall",
        "sports_hall",
        "sports_centre",
        "hangar",
    }
)

UNAVAILABLE_REASONS = frozenset(
    {
        "no-single-id",
        "unavailable",
        "duplicate",
        "quality",
        "no-valid-lod",
        "invalid-footprint-or-ground",
        "invalid-shell",
    }
)

_NUM_RE = re.compile(r"[-+]?\d+(?:\.\d+)?")


def parse_meters(raw):
    if raw is None:
        return None
    m = _NUM_RE.search(str(raw).strip())
    if not m:
        return None
    try:
        val = float(m.group(0))
        return val if math.isfinite(val) and val > 0 else None
    except ValueError:
        return None


def parse_levels(raw):
    val = parse_meters(raw)
    return val if val is not None and val < 200 else None


def utm32n_to_wgs84(easting, northing):
    """Pure-stdlib ETRS89/WGS84 UTM Zone 32N inverse projection (accurate to < 1 mm)."""
    a = 6378137.0
    f = 1.0 / 298.257223563
    e2 = f * (2.0 - f)
    e1 = (1.0 - math.sqrt(1.0 - e2)) / (1.0 + math.sqrt(1.0 - e2))
    k0 = 0.9996
    x = easting - 500000.0
    y = northing
    m = y / k0
    mu = m / (a * (1.0 - e2 / 4.0 - 3.0 * e2 * e2 / 64.0 - 5.0 * e2 * e2 * e2 / 256.0))
    phi1 = (
        mu
        + (3.0 * e1 / 2.0 - 27.0 * e1**3 / 32.0) * math.sin(2.0 * mu)
        + (21.0 * e1**2 / 16.0 - 55.0 * e1**4 / 32.0) * math.sin(4.0 * mu)
        + (151.0 * e1**3 / 96.0) * math.sin(6.0 * mu)
        + (1097.0 * e1**4 / 512.0) * math.sin(8.0 * mu)
    )
    ep2 = e2 / (1.0 - e2)
    sin_p = math.sin(phi1)
    cos_p = math.cos(phi1)
    tan_p = math.tan(phi1)
    n1 = a / math.sqrt(1.0 - e2 * sin_p * sin_p)
    t1 = tan_p * tan_p
    c1 = ep2 * cos_p * cos_p
    r1 = a * (1.0 - e2) / ((1.0 - e2 * sin_p * sin_p) ** 1.5)
    d = x / (n1 * k0)
    lat = phi1 - (n1 * tan_p / r1) * (
        d**2 / 2.0
        - (5.0 + 3.0 * t1 + 10.0 * c1 - 4.0 * c1**2 - 9.0 * ep2) * d**4 / 24.0
        + (61.0 + 90.0 * t1 + 298.0 * c1 + 45.0 * t1**2 - 252.0 * ep2 - 3.0 * c1**2)
        * d**6
        / 720.0
    )
    lon0 = math.radians(9.0)  # Zone 32N central meridian
    lon = lon0 + (
        d
        - (1.0 + 2.0 * t1 + c1) * d**3 / 6.0
        + (5.0 - 2.0 * c1 + 28.0 * t1 - 3.0 * c1**2 + 8.0 * ep2 + 24.0 * t1**2)
        * d**5
        / 120.0
    ) / cos_p
    return round(math.degrees(lon), 6), round(math.degrees(lat), 6)


def classify_landmark(tags, area_m2, min_area=1500.0, min_height=20.0):
    """Return a list of landmark categories matching this OSM building, or [] if ordinary."""
    btype = str(tags.get("building") or "").strip().lower()
    amenity = str(tags.get("amenity") or "").strip().lower()
    historic = str(tags.get("historic") or "").strip().lower()
    heritage = str(tags.get("heritage") or "").strip().lower()
    railway = str(tags.get("railway") or "").strip().lower()
    pt = str(tags.get("public_transport") or "").strip().lower()
    man_made = str(tags.get("man_made") or "").strip().lower()
    height = parse_meters(tags.get("height"))
    levels = parse_levels(tags.get("building:levels"))

    cats = []
    if btype in WORSHIP_BUILDING_TYPES or amenity == "place_of_worship":
        cats.append("places_of_worship")
    if (historic and historic != "no") or (heritage and heritage != "no") or btype in HISTORIC_BUILDING_TYPES:
        cats.append("historic_heritage")
    if btype in STATION_BUILDING_TYPES or railway == "station" or pt == "station":
        cats.append("stations_transit")
    if btype in CIVIC_BUILDING_TYPES or amenity in CIVIC_AMENITIES:
        cats.append("civic_institutional")
    if btype in TOWER_BUILDING_TYPES or man_made in TOWER_MAN_MADE:
        cats.append("towers_monuments")
    if area_m2 >= min_area and btype in LARGE_COMMERCIAL_TYPES:
        cats.append("large_commercial_industrial")
    if not cats and (
        area_m2 >= min_area
        or (height is not None and height >= min_height)
        or (levels is not None and levels >= 6)
    ):
        cats.append("large_or_tall_other")
    return cats


def classify_outcome(audit_entry, bag_record):
    """Distinguish `imported` vs `rejected_by_policy` vs `no_reconstruction_available`."""
    source = audit_entry.get("source")
    reason = audit_entry.get("reason") or ""
    detail = audit_entry.get("detail") or ""

    if source and source != "osm":
        return "imported", f"imported:{source}"

    if reason in UNAVAILABLE_REASONS:
        if reason == "no-single-id":
            return "no_reconstruction_available", f"missing_osm_bag_id:{detail or 'invalid'}"
        if reason == "unavailable":
            return "no_reconstruction_available", f"absent_in_3dbag:{detail or 'unavailable'}"
        return "no_reconstruction_available", f"source_quality_or_invalid:{reason}:{detail or 'none'}"

    # Check whether the underlying 3DBAG record actually had a valid prepared shell or was a
    # source-level failure masked behind a host-level structural exclusion (e.g. group/open).
    bag_status = bag_record.get("status") if bag_record else None
    if bag_status in ("quality", "no-valid-lod", "invalid-footprint-or-ground", "duplicate"):
        return "no_reconstruction_available", f"source_unavailable_under_{reason}:{bag_status}"
    if bag_record is None and not audit_entry.get("ref"):
        return "no_reconstruction_available", f"missing_osm_bag_id_under_{reason}"
    if bag_record is None and reason in ("group", "open-or-elevated", "ambiguous"):
        return "no_reconstruction_available", f"absent_in_3dbag_under_{reason}"

    return "rejected_by_policy", f"{reason}:{detail}" if detail else reason


def load_candidate_audits(candidate_dir):
    candidate_dir = pathlib.Path(candidate_dir)
    mosaic = json.loads((candidate_dir / "mosaic.json").read_text(encoding="utf-8"))
    audits = {}
    for shard in mosaic["shards"]:
        bounds = resolve_shard_bounds(candidate_dir, shard)
        sidecar = resolve_sidecar_path(candidate_dir, shard)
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
    return mosaic, audits


def _building_part_counts_from_relations(osm_db):
    """Map outline OSM IDs (`way/..` or `relation/..`) to part counts from `type=building` relations."""
    counts = defaultdict(int)
    has_rel = osm_db.execute(
        "select 1 from sqlite_master where type='table' and name='relations'"
    ).fetchone()
    if not has_rel:
        return counts
    cols = {
        row[1] for row in osm_db.execute("pragma table_info(relations)").fetchall()
    }
    if "members_json" not in cols or "tags_json" not in cols:
        return counts
    for tags_raw, members_raw in osm_db.execute(
        "select tags_json, members_json from relations where tags_json like '%\"building\"%'"
    ):
        if not tags_raw or not members_raw:
            continue
        tags = json.loads(tags_raw)
        if tags.get("type") != "building":
            continue
        members = json.loads(members_raw)
        outlines = []
        part_count = 0
        for m in members:
            role = m.get("role") or ""
            mtype = m.get("type") or ""
            ref = m.get("ref")
            if role == "outline" and mtype in ("way", "relation") and ref is not None:
                outlines.append(f"{mtype}/{ref}")
            elif role == "part":
                part_count += 1
        for oid in outlines:
            counts[oid] += part_count
    return counts


def diagnose_landmarks(
    bag_path,
    osm_path,
    candidate_dir,
    compare_dir=None,
    out_path=None,
    min_area=1500.0,
    min_height=20.0,
    quiet=False,
):
    bag_path = pathlib.Path(bag_path)
    osm_path = pathlib.Path(osm_path)
    candidate_dir = pathlib.Path(candidate_dir)

    mosaic, audits = load_candidate_audits(candidate_dir)
    compare_mosaic, compare_audits = (
        load_candidate_audits(compare_dir) if compare_dir else (None, None)
    )

    landmarks = []
    by_category = defaultdict(
        lambda: dict(
            total=0,
            areaM2=0.0,
            imported=0,
            importedAreaM2=0.0,
            rejectedByPolicy=0,
            rejectedByPolicyAreaM2=0.0,
            noReconstructionAvailable=0,
            noReconstructionAvailableAreaM2=0.0,
            byReason=defaultdict(lambda: dict(count=0, area=0.0)),
        )
    )
    by_outcome = defaultdict(lambda: dict(count=0, area=0.0))
    by_policy_reason = defaultdict(lambda: dict(count=0, area=0.0))
    by_unavailable_sub = defaultdict(lambda: dict(count=0, area=0.0))

    with closing(
        sqlite3.connect(bag_path.resolve().as_uri() + "?mode=ro", uri=True)
    ) as bag_db, closing(
        sqlite3.connect(osm_path.resolve().as_uri() + "?mode=ro", uri=True)
    ) as osm_db:
        bag_info = json.loads(bag_db.execute("select info from metadata").fetchone()[0])
        part_counts = _building_part_counts_from_relations(osm_db)

        has_relations = bool(
            osm_db.execute(
                "select 1 from sqlite_master where type='table' and name='relations'"
            ).fetchone()
        )

        def osm_tags_for(osm_id):
            if osm_id.startswith("way/"):
                row = osm_db.execute(
                    "select tags_json from ways where id=?", (int(osm_id[4:]),)
                ).fetchone()
            elif has_relations and osm_id.startswith("relation/"):
                row = osm_db.execute(
                    "select tags_json from relations where id=?", (int(osm_id[9:]),)
                ).fetchone()
            else:
                return {}
            return json.loads(row[0]) if row and row[0] else {}

        def bag_record_for(ref):
            if not ref:
                return None
            rec = bag_db.execute(
                "select status, payload from buildings where id=?", (ref,)
            ).fetchone()
            if not rec:
                return None
            status, payload = rec
            row = json.loads(zlib.decompress(payload)) if payload else {}
            return dict(
                status=status,
                lod=row.get("lod"),
                reason=row.get("reason"),
                qualityDetail=row.get("qualityDetail"),
                qualityFallback=row.get("qualityFallback"),
                height=row.get("height"),
                providerOverlapCount=len(row.get("providerOverlaps") or []),
                screenCrossings=row.get("screenCrossings"),
            )

        for oid, r in audits.items():
            area = float(r.get("area") or 0.0)
            tags = osm_tags_for(oid)
            cats = classify_landmark(tags, area, min_area=min_area, min_height=min_height)
            if not cats:
                continue

            bag_rec = bag_record_for(r.get("ref"))
            bucket, sub_bucket = classify_outcome(r, bag_rec)
            lon, lat = utm32n_to_wgs84(float(r["e"]), float(r["n"]))

            entry = dict(
                id=oid,
                name=tags.get("name"),
                primaryCategory=cats[0],
                categories=cats,
                osmBuilding=tags.get("building"),
                amenity=tags.get("amenity"),
                historic=tags.get("historic"),
                heritage=tags.get("heritage"),
                osmHeight=parse_meters(tags.get("height")),
                osmLevels=parse_levels(tags.get("building:levels")),
                relationPartCount=part_counts.get(oid, 0),
                ref=r.get("ref") or "",
                areaM2=round(area, 2),
                physicalAreaM2=round(float((r.get("metrics") or {}).get("bagAreaM2") or area), 2),
                lon=lon,
                lat=lat,
                e=round(float(r["e"]), 2),
                n=round(float(r["n"]), 2),
                source=r.get("source"),
                reason=r.get("reason") or "",
                detail=r.get("detail"),
                groupReplaced=bool(r.get("groupReplaced")),
                replacedPartCount=int(r.get("replacedPartCount") or 0),
                waivedChecks=r.get("waivedChecks") or [],
                outcomeBucket=bucket,
                outcomeDetail=sub_bucket,
                bagRecord=bag_rec,
                metrics=r.get("metrics"),
                conflict=r.get("conflict"),
            )

            if compare_audits is not None:
                other = compare_audits.get(oid)
                if other:
                    ob, od = classify_outcome(other, bag_rec)
                    entry["compare"] = dict(
                        source=other.get("source"),
                        reason=other.get("reason") or "",
                        detail=other.get("detail"),
                        groupReplaced=bool(other.get("groupReplaced")),
                        outcomeBucket=ob,
                        outcomeDetail=od,
                    )

            landmarks.append(entry)

            by_outcome[bucket]["count"] += 1
            by_outcome[bucket]["area"] += area
            if bucket == "rejected_by_policy":
                by_policy_reason[sub_bucket]["count"] += 1
                by_policy_reason[sub_bucket]["area"] += area
            elif bucket == "no_reconstruction_available":
                by_unavailable_sub[sub_bucket]["count"] += 1
                by_unavailable_sub[sub_bucket]["area"] += area

            for c in cats:
                cs = by_category[c]
                cs["total"] += 1
                cs["areaM2"] += area
                if bucket == "imported":
                    cs["imported"] += 1
                    cs["importedAreaM2"] += area
                elif bucket == "rejected_by_policy":
                    cs["rejectedByPolicy"] += 1
                    cs["rejectedByPolicyAreaM2"] += area
                else:
                    cs["noReconstructionAvailable"] += 1
                    cs["noReconstructionAvailableAreaM2"] += area
                reason_key = r.get("reason") or r.get("source") or "unknown"
                if r.get("reason") and r.get("detail"):
                    reason_key = f"{r['reason']}:{r['detail']}"
                cs["byReason"][reason_key]["count"] += 1
                cs["byReason"][reason_key]["area"] += area

    landmarks.sort(key=lambda x: (-x["areaM2"], x["id"]))

    total_lm = len(landmarks)
    total_lm_area = sum(x["areaM2"] for x in landmarks)

    def fmt_bucket_map(m):
        return [
            dict(
                key=k,
                count=v["count"],
                pctCount=round(100.0 * v["count"] / total_lm, 3) if total_lm else 0.0,
                areaM2=round(v["area"], 2),
                pctArea=round(100.0 * v["area"] / total_lm_area, 3) if total_lm_area else 0.0,
            )
            for k, v in sorted(m.items(), key=lambda kv: (-kv[1]["area"], -kv[1]["count"], kv[0]))
        ]

    cat_summary = {}
    for c, cs in sorted(by_category.items()):
        cat_summary[c] = dict(
            total=cs["total"],
            areaM2=round(cs["areaM2"], 2),
            imported=cs["imported"],
            importedPct=round(100.0 * cs["imported"] / cs["total"], 2) if cs["total"] else 0.0,
            importedAreaM2=round(cs["importedAreaM2"], 2),
            rejectedByPolicy=cs["rejectedByPolicy"],
            rejectedByPolicyAreaM2=round(cs["rejectedByPolicyAreaM2"], 2),
            noReconstructionAvailable=cs["noReconstructionAvailable"],
            noReconstructionAvailableAreaM2=round(cs["noReconstructionAvailableAreaM2"], 2),
            byReason=[
                dict(key=k, count=v["count"], areaM2=round(v["area"], 2))
                for k, v in sorted(
                    cs["byReason"].items(), key=lambda kv: (-kv[1]["area"], -kv[1]["count"], kv[0])
                )
            ],
        )

    policy_rejected = [x for x in landmarks if x["outcomeBucket"] == "rejected_by_policy"]
    unavailable = [x for x in landmarks if x["outcomeBucket"] == "no_reconstruction_available"]
    worship_rejected = [
        x for x in policy_rejected if "places_of_worship" in x["categories"]
    ]
    historic_rejected = [
        x for x in policy_rejected if "historic_heritage" in x["categories"]
    ]

    compare_summary = None
    if compare_audits is not None:
        recovered_lm = [
            x
            for x in landmarks
            if x.get("compare")
            and x["outcomeBucket"] != "imported"
            and x["compare"]["outcomeBucket"] == "imported"
        ]
        regressed_lm = [
            x
            for x in landmarks
            if x.get("compare")
            and x["outcomeBucket"] == "imported"
            and x["compare"]["outcomeBucket"] != "imported"
        ]
        compare_summary = dict(
            compareProviderIdentity=(compare_mosaic or {}).get("buildingProvider", {}).get("identity"),
            compareSelectionPolicy=(compare_mosaic or {})
            .get("buildingProvider", {})
            .get("selectionPolicy"),
            recoveredCount=len(recovered_lm),
            recoveredAreaM2=round(sum(x["areaM2"] for x in recovered_lm), 2),
            regressedCount=len(regressed_lm),
            regressedAreaM2=round(sum(x["areaM2"] for x in regressed_lm), 2),
            topRecovered=recovered_lm[:30],
            topRegressed=regressed_lm[:30],
        )

    report = dict(
        providerIdentity=mosaic.get("buildingProvider", {}).get("identity"),
        selectionPolicy=mosaic.get("buildingProvider", {}).get("selectionPolicy", "conservative"),
        preparePolicy=bag_info.get("preparePolicy", "unknown"),
        screenPolicy=bag_info.get("screen", {}).get("policy"),
        thresholds=dict(minAreaM2=min_area, minHeightM=min_height),
        totalLandmarks=total_lm,
        totalLandmarkAreaM2=round(total_lm_area, 2),
        byOutcome=fmt_bucket_map(by_outcome),
        byCategory=cat_summary,
        policyRejectionsByDetail=fmt_bucket_map(by_policy_reason),
        unavailableByDetail=fmt_bucket_map(by_unavailable_sub),
        topPolicyRejectedLandmarks=policy_rejected[:50],
        topPolicyRejectedWorship=worship_rejected[:25],
        topPolicyRejectedHistoric=historic_rejected[:25],
        topUnavailableLandmarks=unavailable[:25],
    )
    if compare_summary is not None:
        report["compareSummary"] = compare_summary

    rendered = json.dumps(report, indent=2) + "\n"
    if out_path:
        pathlib.Path(out_path).write_text(rendered, encoding="utf-8")
    if not quiet:
        print(rendered)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("screened_sqlite", type=pathlib.Path)
    parser.add_argument("osm_sqlite", type=pathlib.Path)
    parser.add_argument("candidate_dir", type=pathlib.Path)
    parser.add_argument("--compare", type=pathlib.Path, default=None)
    parser.add_argument("--out", type=pathlib.Path, default=None)
    parser.add_argument("--min-area", type=float, default=1500.0)
    parser.add_argument("--min-height", type=float, default=20.0)
    args = parser.parse_args()
    diagnose_landmarks(
        args.screened_sqlite,
        args.osm_sqlite,
        args.candidate_dir,
        compare_dir=args.compare,
        out_path=args.out,
        min_area=args.min_area,
        min_height=args.min_height,
    )
