"""Conservative exact-key pilot. Coordinates in metres throughout."""

import hashlib, json, re, time
from collections import Counter, defaultdict
import mapbox_earcut as ear
import numpy as np
from pyproj import Transformer
from shapely.geometry import Polygon, box
from shapely.ops import unary_union
from acquire import sites, bounds

utm = Transformer.from_crs(28992, 25832, always_xy=True)
lods = ("1.2", "1.3", "2.2")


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
                check((n[:, 1] * (1 if kind == "RoofSurface" else -1) > 0).all())
            out[kind].extend(tri.reshape(-1).round(5).tolist())
        check(len(types) == 3)
    check(max(out["RoofSurface"][1::3]) > 0)
    return out


def read_bag(root, site, E, N):
    pages = json.loads((root / f"{site}.manifest").read_text())
    bag = defaultdict(list)
    for page in pages:
        raw = (root / page["file"]).read_bytes()
        check(hashlib.sha256(raw).hexdigest() == page["sha256"])
        d = json.loads(raw)
        check(d["metadata"]["metadata"]["referenceSystem"].endswith("/7415"))
        t = d["metadata"]["transform"]
        for f in d["features"]:
            key = f["id"]
            check(re.fullmatch(r"NL\.IMBAG\.Pand\.\d{16}", key))
            obj = f["CityObjects"][key]
            a = obj["attributes"]
            rd = np.array(f["vertices"]) * t["scale"] + t["translate"]
            x, y = utm.transform(*rd[:, :2].T)
            v = np.column_stack([x - E, rd[:, 2], N - y])
            polys = []
            for g in obj["geometry"]:
                if g["lod"] == "0":
                    for face in g["boundaries"]:
                        rings = [v[r][:, [0, 2]] for r in face]
                        polys.append(Polygon(rings[0], rings[1:]))
            poly = unary_union(polys)
            check(poly.is_valid and poly.area > 0)
            available = []
            valid = []
            mesh = None
            for lod in lods:
                solids = [
                    g
                    for k in obj.get("children", [])
                    for g in f["CityObjects"][k]["geometry"]
                    if g["lod"] == lod
                ]
                if not solids:
                    continue
                available.append(lod)
                if a.get("b3_val3dity_lod" + lod.replace(".", "")) not in ("[]", []):
                    continue
                valid.append(lod)
                if lod == "2.2":
                    try:
                        mesh = shell(solids, v, a["b3_h_maaiveld"])
                    except (ValueError, TypeError, IndexError, KeyError):
                        pass
            bag[key[-16:]].append((poly, a, available, valid, mesh))
    return bag, pages


def refs(b):
    return [
        s.strip()
        for s in str(b["osmTags"].get("ref:bag", "")).split(";")
        if re.fullmatch("[0-9]{16}", s.strip())
    ]


def stats(xs):
    if not xs:
        return None
    return dict(
        zip(
            ("min", "p50", "p95", "max"),
            np.percentile(xs, [0, 50, 95, 100]).round(5).tolist(),
        )
    )


def reason(keys, counts, bag, simple):
    if not keys:
        return "noValidRef"
    if len(keys) != 1:
        return "multipleRefs"
    k = keys[0]
    if counts[k] != 1:
        return "sharedRef"
    if not bag.get(k):
        return "absent"
    if len(bag[k]) != 1:
        return "duplicateBag"
    if not simple:
        return "complexOSM"
    return "exact"


def summarize(rows):
    area = sum(r["area"] for r in rows)

    def coverage(rs):
        m = sum(r["area"] for r in rs)
        return dict(
            n=len(rs),
            area=round(m, 2),
            percent=round(100 * len(rs) / max(1, len(rows)), 2),
            areaPercent=round(100 * m / area, 2) if area else None,
        )

    return dict(
        logical=len(rows),
        area=round(area, 2),
        withValidRef=sum(bool(r["refs"]) for r in rows),
        absentStartYears=Counter(
            r["startYear"] for r in rows if r["decision"] == "absent"
        ),
        absentSourceYears=Counter(
            r["sourceYear"] for r in rows if r["decision"] == "absent"
        ),
        missingTag=sum(r["missing"] for r in rows),
        identity=Counter(r["identity"] for r in rows),
        decision=Counter(r["decision"] for r in rows),
        types=Counter(r["type"] for r in rows),
        relations=sum(r["id"].startswith("relation/") for r in rows),
        grouped=sum(r["group"] for r in rows),
        orphanOrAmbiguous=sum(r["part"] for r in rows),
        exact=coverage([r for r in rows if "iou" in r]),
        imported=coverage([r for r in rows if r["decision"] == "import"]),
        pitched=coverage(
            [r for r in rows if r["decision"] == "import" and r["sloped"]]
        ),
        **{
            l: {
                k: coverage([r for r in rows if l in r.get(k, [])])
                for k in ("available", "valid")
            }
            for l in lods
        },
        **{
            k: stats([r[k] for r in rows if r.get(k) != None])
            for k in ("iou", "offset", "areaDelta", "rmse")
        },
    )


def evaluate(root):
    allrows = []
    results = {}
    importTime = 0
    started = time.perf_counter()
    for site in sites:
        d = json.loads((root / f"{site}.osm.json").read_text())
        E, N = d["originEasting"], d["originNorthing"]
        region = Polygon(
            [
                (x - E, N - y)
                for x, y in [
                    utm.transform(*p) for p in box(*bounds(site)).exterior.coords
                ]
            ]
        )
        t = time.perf_counter()
        bag, pages = read_bag(root, site, E, N)
        importTime += time.perf_counter() - t
        owners = defaultdict(list)
        grouped = {g["parent"] for g in d["groups"]}
        for b in d["all"]:
            if not b.get("parentId"):
                owners[b["sourceFeatureId"]].append(b)
        claims = Counter(k for bs in owners.values() for k in set(refs(bs[0])))
        outlines = {
            k: unary_union([Polygon(b["footprint"][0], b["footprint"][1:]) for b in bs])
            for k, bs in owners.items()
        }
        rows = []
        imports = {}
        chosen = set()
        for key, p in outlines.items():
            if not region.covers(p.centroid):
                continue
            chosen.add(key)
            bs = owners[key]
            b = bs[0]
            tags = b["osmTags"]
            keys = refs(b)
            part = tags.get("building:part", "no") != "no"
            simple = (
                not part
                and key not in grouped
                and len(bs) == 1
                and not b.get("isRoofOnly")
                and not b.get("minHeight")
                and b["buildingType"]
                not in ("roof", "carport", "canopy", "shelter", "grandstand")
                and not tags.get("_outlineRelations")
                and tags.get("ref:bag") in keys
            )
            identity = reason(keys, claims, bag, True)
            status = reason(keys, claims, bag, simple)
            row = dict(
                id=key,
                refs=keys,
                missing="ref:bag" not in tags,
                type=b["buildingType"],
                area=p.area,
                group=key in grouped,
                part=part,
                identity=identity,
                startYear=tags.get("start_date", "?")[:4],
                sourceYear=tags.get("source:date", "?")[:4],
            )
            if identity == "exact":
                q, a, available, valid, mesh = bag[keys[0]][0]
                iou = p.intersection(q).area / p.union(q).area
                row.update(
                    available=available,
                    valid=valid,
                    iou=iou,
                    offset=p.centroid.distance(q.centroid),
                    areaDelta=q.area - p.area,
                    rmse=a.get("b3_rmse_lod22"),
                    sloped=(a.get("b3_opp_dak_schuin") or 0) > 0,
                )
                if status == "exact":
                    if "2.2" not in valid:
                        status = "invalid22"
                    elif not mesh:
                        status = "unsupportedShell"
                    elif a.get("b3_kwaliteitsindicator") != True:
                        status = "quality"
                    elif iou < 0.9 or row["offset"] > 1:
                        status = "misaligned"
                    elif any(
                        other != key
                        and owners[other][0]["osmTags"].get("building:part", "no")
                        != "no"
                        and outlines[other].intersects(q)
                        and outlines[other].intersection(q).area > 0.05
                        for other in outlines
                    ):
                        status = "partConflict"
                    else:
                        status = "import"
                        imports[b["id"]] = mesh
            row["decision"] = status
            rows.append(row)
        local = [
            (k, v) for k, vs in bag.items() for v in vs if region.covers(v[0].centroid)
        ]
        result = summarize(rows)
        result.update(
            pages=pages,
            bagCentroids=len(local),
            bagNoClaim=sum(not claims[k] for k, v in local),
            repeatedKeys=sum(len(v) > 1 for v in bag.values()),
            sharedKeys=sum(n > 1 for n in claims.values()),
            pointYears=Counter(v[1].get("b3_pw_datum") for k, v in local),
            quality=Counter(str(v[1].get("b3_kwaliteitsindicator")) for k, v in local),
            sourceLOD={
                lod: dict(
                    available=sum(lod in v[2] for k, v in local),
                    valid=sum(lod in v[3] for k, v in local),
                )
                for lod in lods
            },
            groups=[g for g in d["groups"] if g["parent"] in chosen],
            station=[r for r in rows if r["type"] == "train_station"],
        )
        results[site] = result
        print(site, len(rows), result["decision"], flush=True)
        allrows.extend(rows)
        buildings = [
            b
            for b in d["buildings"]
            if (b.get("parentId") or b["sourceFeatureId"]) in chosen
        ]
        check(set(imports) <= set(b["id"] for b in buildings))
        for name, value in [
            ("rows", rows),
            ("shells", imports),
            ("selected", buildings),
        ]:
            (root / f"{site}.{name}.json").write_text(
                json.dumps(value, separators=(",", ":"))
            )
    check(len(set(r["id"] for r in allrows)) == len(allrows))
    (root / "coverage.json").write_text(
        json.dumps(
            dict(
                source=json.loads((root / "source.json").read_text()),
                importTransformTriangulationSeconds=importTime,
                seconds=time.perf_counter() - started,
                total=summarize(allrows),
                sites=results,
            ),
            indent=2,
        )
    )


if __name__ == "__main__":
    import sys, pathlib

    evaluate(pathlib.Path(sys.argv[1]))
