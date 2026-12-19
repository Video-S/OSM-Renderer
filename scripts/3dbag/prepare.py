"""Compile a pinned CityJSON cache to a local, immutable SQLite lookup."""

import argparse, concurrent.futures, gzip, json, math, pathlib, re, sqlite3, time, zlib
from collections import Counter, defaultdict
from contextlib import closing
import mapbox_earcut as ear
import numpy as np
from pyproj import Transformer
from shapely.geometry import Polygon
from download import digest, BASE

utm = Transformer.from_crs(28992, 25832, always_xy=True)
lods = ("1.2", "1.3", "2.2")

PREPARE_POLICY = "prepare-v3"

# Matches screen.py's exact 0.05 m² provider-overlap tolerance. Tiny BAG-vs-BAG slivers <= 0.05 m²
# are allowed through prepare.py and still verified pairwise in screen.py and BagProvider.ts.
MAX_BAG_OVERLAP_M2 = 0.05

# Lower-detail recovery safety thresholds when LoD 2.2 fails quality indicator or point cloud has
# partial coverage (with b3_pw_onvoldoende == False).
FALLBACK_MIN_HEIGHT_M = 1.5
FALLBACK_MAX_RMSE_M = 1.5
TINY_OVERLAP_LOD22_MAX_RMSE_M = 1.0

# Recognized 3DBAG / Roofer `b3_pw_selectie_reden` values representing sufficient, non-outdated
# point-cloud coverage. In 3DBAG v20250903+, `_LATEST` (leading underscore = non-preferred branch)
# denotes a sufficient-coverage, non-outdated latest point cloud (outdated clouds emit
# `_LATEST_BUT_OUTDATED`, poor coverage emits `_HIGHEST_YET_INSUFFICIENT_COVERAGE`), and upstream
# `b3_kwaliteitsindicator` accepts `_LATEST` whenever overlap == 0 and `b3_val3dity_lod22 == []`.
# Keeping an explicit allowlist ensures unknown/null/NONE values stay rejected; accepted reasons
# still pass b3_pw_onvoldoende, overlap, val3dity, b3_kwaliteitsindicator, solid geometry,
# screen.py, and BagProvider.ts checks.
HIGH_CONFIDENCE_PW_REASONS = frozenset(
    (
        "PREFERRED_AND_LATEST",
        "PREFERRED_NOT_LATEST",
        "PREFERRED_BUT_NOT_LATEST",
        "LATEST_WITH_MUTATION",
        "LATEST_WITH_SUFFICIENT_COVERAGE",
        "_LATEST",
        "LATEST",
    )
)
PARTIAL_COVERAGE_PW_REASONS = frozenset(
    (
        "HIGHEST_YET_INSUFFICIENT_COVERAGE",
        "_HIGHEST_YET_INSUFFICIENT_COVERAGE",
    )
)
ABSENT_OSM_BUILDINGS = frozenset(
    (
        "no",
        "demolished",
        "razed",
        "removed",
        "destroyed",
        "proposed",
        "planned",
        "construction",
    )
)


def normalize_bag_ref(raw):
    """Normalize a single OSM ref:bag value to a 16-digit BAG identifier, or None."""
    if raw is None:
        return None
    s = str(raw).strip()
    if s.startswith("NL.IMBAG.Pand."):
        s = s[len("NL.IMBAG.Pand.") :]
    if re.fullmatch(r"[0-9]{16}", s):
        return s
    # Dutch municipality codes < 1000 (including all of Overijssel) start with '0'; editors
    # occasionally strip the leading zero from a 16-digit Pand ID (positions 5-6 == '10').
    if re.fullmatch(r"[1-9][0-9]{2}10[0-9]{10}", s):
        return "0" + s
    return None


def extract_bag_refs(raw):
    """Extract normalized 16-digit BAG IDs from a raw OSM ref:bag tag (including multi-ID tags)."""
    if raw is None:
        return set()
    s = str(raw)
    out = set(re.findall(r"(?<!\d)[0-9]{16}(?!\d)", s))
    for part in re.split(r"[;,|\s]+", s):
        norm = normalize_bag_ref(part)
        if norm:
            out.add(norm)
    return out


def _finite_float(val):
    if isinstance(val, bool) or val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def check(ok):
    if not ok:
        raise ValueError("unsupported geometry")


def triangulate(rings):
    xyz = np.concatenate(rings)
    check(np.isfinite(xyz).all())
    r = rings[0] - rings[0][0]
    normal = np.cross(r, np.roll(r, -1, axis=0)).sum(axis=0)
    check(np.linalg.norm(normal) > 1e-8)
    xy = np.delete(xyz, np.argmax(abs(normal)), axis=1)
    ends = np.cumsum(list(map(len, rings)), dtype=np.uint32)
    parts = np.split(xy, ends[:-1])
    p = Polygon(parts[0], parts[1:])
    check(p.is_valid and p.area > 1e-8)
    idx = ear.triangulate_float64(xy, ends).reshape(-1, 3)
    tri = xyz[idx]
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    check(len(tri) > 0 and (np.linalg.norm(n, axis=1) > 1e-9).all())
    check(abs(abs(n[:, np.argmax(abs(normal))]).sum() / 2 - p.area) < 1e-5)
    tri[n @ normal < 0] = tri[n @ normal < 0, ::-1]
    return tri


def shell(solids, v, ground):
    check(len(solids) > 0 and np.isfinite(ground))
    out = defaultdict(list)
    for g in solids:
        check(g["type"] == "Solid" and len(g["boundaries"]) == 1)
        sem = g["semantics"]
        types = set()
        for face, i in zip(g["boundaries"][0], sem["values"][0], strict=True):
            check(isinstance(i, int) and 0 <= i < len(sem["surfaces"]))
            kind = sem["surfaces"][i]["type"]
            check(kind in ("RoofSurface", "GroundSurface", "WallSurface"))
            types.add(kind)
            check(all(0 <= j < len(v) for ring in face for j in ring))
            tri = triangulate([v[ring] for ring in face])
            tri[:, :, 1] -= ground
            if kind != "WallSurface":
                n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
                if not (n[:, 1] * (1 if kind == "RoofSurface" else -1) > 0).all():
                    raise ValueError("normal:" + kind)
            out[kind].extend(tri.reshape(-1).round(5).tolist())
        check(len(types) == 3)
    check(max(out["RoofSurface"][1::3]) > 0)
    return out


def compile_building(o, objects, v):
    a = o["attributes"]
    quality = {
        k: val
        for k, val in a.items()
        if k == "status"
        or k.startswith(
            (
                "b3_val3dity",
                "b3_rmse",
                "b3_kwaliteits",
                "b3_pw_",
                "b3_bag_bag_overlap",
                "b3_h_maaiveld",
                "b3_h_dak_",
                "b3_is_glas_dak",
            )
        )
    }
    attempts = {}
    payload = dict(quality=quality, attempts=attempts)
    try:
        ground = a["b3_h_maaiveld"]
        faces = [
            face for g in o["geometry"] if g["lod"] == "0" for face in g["boundaries"]
        ]
        check(len(faces) == 1)
        rings = [v[r][:, [0, 2]] for r in faces[0]]
        poly = Polygon(rings[0], rings[1:])
        check(poly.is_valid and poly.area > 0 and np.isfinite(ground))
        payload["outline"] = [np.vstack([r, r[0]]).round(5).tolist() for r in rings]

        # 1. Hard quality gates: genuinely insufficient or outdated point clouds and >0.05 m² BAG overlaps.
        if a.get("b3_pw_onvoldoende") is not False:
            return payload | dict(reason="quality", qualityDetail="insufficient-pointcloud")

        raw_overlap = a.get("b3_bag_bag_overlap")
        bag_overlap = 0.0 if raw_overlap is None else _finite_float(raw_overlap)
        if bag_overlap is None or bag_overlap < 0 or bag_overlap > MAX_BAG_OVERLAP_M2:
            return payload | dict(reason="quality", qualityDetail="bag-overlap")

        pw_reason = a.get("b3_pw_selectie_reden")
        if isinstance(pw_reason, str) and "OUTDATED" in pw_reason.upper():
            return payload | dict(reason="quality", qualityDetail="outdated-pointcloud")

        is_high_conf = pw_reason in HIGH_CONFIDENCE_PW_REASONS
        is_partial_cov = pw_reason in PARTIAL_COVERAGE_PW_REASONS
        if not is_high_conf and not is_partial_cov:
            return payload | dict(
                reason="quality", qualityDetail=f"pw-selection:{pw_reason}"
            )

        is_glass_roof = a.get("b3_is_glas_dak") is True
        if is_partial_cov and is_glass_roof:
            return payload | dict(
                reason="quality", qualityDetail="partial-coverage-glass-roof"
            )

        quality_indicator_ok = a.get("b3_kwaliteitsindicator") is True
        quality_fallback_mode = None

        # 2. Try LoD 2.2 -> 1.3 -> 1.2 with strict lower-detail recovery guards.
        for lod in reversed(lods):
            key = lod.replace(".", "")
            if is_partial_cov and lod == "2.2":
                # Under partial point cloud coverage, never emit noisy LoD 2.2 roof planes;
                # attempt only valid lower-detail solids (1.3 -> 1.2) with RMSE & height guards.
                attempts["2.2"] = "partial-coverage"
                quality_fallback_mode = "partial-coverage-lower-lod"
                continue

            if a.get("b3_val3dity_lod" + key) not in ("[]", []):
                attempts[lod] = "source-invalid"
                continue

            if lod == "2.2" and not quality_indicator_ok:
                # 3DBAG's b3_kwaliteitsindicator requires b3_bag_bag_overlap == 0 strictly; a tiny
                # <=0.05 m² BAG sliver flips it false even when LoD 2.2 is valid and accurate.
                rmse22 = _finite_float(a.get("b3_rmse_lod22"))
                if (
                    bag_overlap > 0
                    and not is_glass_roof
                    and (rmse22 is None or rmse22 <= TINY_OVERLAP_LOD22_MAX_RMSE_M)
                ):
                    quality_fallback_mode = "tiny-bag-overlap"
                else:
                    # Do NOT abort before trying valid LoD 1.3 / 1.2 solids!
                    attempts["2.2"] = "quality-indicator"
                    quality_fallback_mode = "quality-indicator-lower-lod"
                    continue

            is_lower_quality_recovery = lod in ("1.3", "1.2") and (
                is_partial_cov or attempts.get("2.2") == "quality-indicator"
            )
            if is_lower_quality_recovery:
                if is_glass_roof:
                    attempts[lod] = "glass-roof"
                    continue
                rmse = _finite_float(a.get("b3_rmse_lod" + key))
                if rmse is not None and rmse > FALLBACK_MAX_RMSE_M:
                    attempts[lod] = "high-rmse"
                    continue

            try:
                solids = [
                    g
                    for k in o["children"]
                    for g in objects[k]["geometry"]
                    if g["lod"] == lod
                ]
                mesh = shell(solids, v, ground)
                ys = [y for pos in mesh.values() for y in pos[1::3]]
                max_y = max(ys)
                check(
                    min(ys) >= -0.05
                    and max_y < 1000
                    and max(abs(y) for y in mesh["GroundSurface"][1::3]) < 0.05
                )
                if is_lower_quality_recovery and max_y < FALLBACK_MIN_HEIGHT_M:
                    attempts[lod] = "low-height"
                    continue
                out = payload | dict(lod=lod, mesh=mesh, height=max_y)
                if quality_fallback_mode:
                    out["qualityFallback"] = quality_fallback_mode
                elif bag_overlap > 0:
                    out["qualityFallback"] = "tiny-bag-overlap"
                return out
            except (ValueError, TypeError, IndexError, KeyError) as err:
                attempts[lod] = str(err)

        if is_partial_cov:
            return payload | dict(
                reason="quality", qualityDetail="partial-coverage-no-valid-lower-lod"
            )
        if attempts.get("2.2") == "quality-indicator":
            return payload | dict(
                reason="quality", qualityDetail="quality-indicator-no-valid-lower-lod"
            )
        return payload | dict(reason="no-valid-lod")
    except (ValueError, TypeError, IndexError, KeyError):
        return payload | dict(reason="invalid-footprint-or-ground")


def tile(job):
    path, sha = job
    if digest(path) != sha:
        raise ValueError(path)
    with gzip.open(path) as f:
        d = json.load(f)
    if not d["metadata"]["referenceSystem"].endswith("/7415"):
        raise ValueError("Expected RD New + NAP")
    t = d["transform"]
    rd = np.array(d["vertices"]) * t["scale"] + t["translate"]
    x, y = utm.transform(*rd[:, :2].T)
    # Right-handed world axes before shard-local translation.
    v = np.column_stack([x, rd[:, 2], -y])
    rows = []
    for k, o in d["CityObjects"].items():
        if o["type"] != "Building":
            continue
        if not re.fullmatch(r"NL\.IMBAG\.Pand\.[0-9]{16}", k):
            raise ValueError(k)
        p = compile_building(o, d["CityObjects"], v)
        outline = p.get("outline", [[[0, 0]]])[0]
        X, Z = zip(*outline)
        rows.append(
            (
                k[-16:],
                min(X),
                max(X),
                min(Z),
                max(Z),
                p.get("lod", p.get("reason")),
                zlib.compress(
                    json.dumps(p, separators=(",", ":"), allow_nan=False).encode(), 1
                ),
            )
        )
    return rows


def _is_active_osm_building(tags):
    b = str(tags.get("building", "")).strip().lower()
    if not b or b in ABSENT_OSM_BUILDINGS:
        return False
    if tags.get("construction") == "building":
        return False
    for k in ABSENT_OSM_BUILDINGS:
        if k != "no" and tags.get(k) == "yes":
            return False
    return True


def prepare(root, index, out, workers):
    started = time.perf_counter()
    manifest = json.loads((root / "manifest.json").read_text())
    if manifest["release"] != BASE:
        raise ValueError("Unexpected release")
    tmp = out.with_suffix(".partial")
    if out.exists() or tmp.exists():
        raise FileExistsError(out)
    with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True)) as src:
        osm = dict(src.execute("select key,value from metadata"))
        counts = Counter()
        for table in ("ways", "relations"):
            for (tags,) in src.execute(
                f"""select tags_json from {table} where tags_json like '%"ref:bag"%'"""
            ):
                t = json.loads(tags)
                # Count only active building hosts globally; building:part members sharing their
                # parent host's ref:bag are validated locally in BagProvider.ts.
                if _is_active_osm_building(t):
                    counts.update(extract_bag_refs(t.get("ref:bag", "")))
    with closing(sqlite3.connect(tmp)) as db:
        db.executescript(
            """create table buildings(id text primary key,x real,Xmax real,z real,Zmax real,status text,payload blob);
        create index extent on buildings(x,Xmax,z,Zmax);
        create table ambiguous(id text primary key);
        create table metadata(info text);"""
        )
        db.executemany(
            "insert into ambiguous values(?)", [(k,) for k, n in counts.items() if n > 1]
        )
        jobs = [
            (root / pathlib.Path(t["cj_download"]).name, t["cj_sha256"])
            for t in manifest["tiles"]
        ]
        with concurrent.futures.ProcessPoolExecutor(workers) as pool:
            for i, rows in enumerate(pool.map(tile, jobs)):
                db.executemany(
                    """insert into buildings values(?,?,?,?,?,?,?) on conflict(id) do update set status='duplicate',payload=null""",
                    rows,
                )
                db.commit()
                print(i + 1, len(rows), flush=True)
        info = dict(
            format=1,
            preparePolicy=PREPARE_POLICY,
            osm=osm["source_sha256"],
            manifest=manifest,
            transform=utm.description,
            axes="E,H-NAP_ground,-N",
            compiler=digest(pathlib.Path(__file__)),
        )
        db.execute("insert into metadata values(?)", (json.dumps(info),))
        db.commit()
        print(
            db.execute("select status,count(*) from buildings group by status").fetchall(),
            time.perf_counter() - started,
        )
    tmp.rename(out)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    for arg in ("cache", "index", "output"):
        p.add_argument(arg, type=pathlib.Path)
    p.add_argument("--workers", type=int, default=3)
    a = p.parse_args()
    prepare(a.cache, a.index.resolve(), a.output, a.workers)
