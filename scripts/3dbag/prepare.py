"""Compile a pinned CityJSON cache to a local, immutable SQLite lookup."""

import argparse, concurrent.futures, gzip, hashlib, json, os, pathlib, re, sqlite3, time, zlib
from collections import Counter, defaultdict
import mapbox_earcut as ear
import numpy as np
from pyproj import Transformer
from shapely.geometry import Polygon
from download import digest, BASE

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
        if k.startswith(
            (
                "b3_val3dity",
                "b3_rmse",
                "b3_kwaliteits",
                "b3_pw_",
                "b3_bag_bag_overlap",
                "b3_h_maaiveld",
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
        if (
            a.get("b3_pw_onvoldoende") is not False
            or a.get("b3_bag_bag_overlap") not in (0, None)
            or a.get("b3_pw_selectie_reden")
            not in (
                "PREFERRED_AND_LATEST",
                "LATEST_WITH_SUFFICIENT_COVERAGE",
                "PREFERRED_BUT_NOT_LATEST",
            )
        ):
            return payload | dict(reason="quality")
        for lod in reversed(lods):
            key = lod.replace(".", "")
            if a.get("b3_val3dity_lod" + key) not in ("[]", []):
                attempts[lod] = "source-invalid"
                continue
            if (
                a.get("b3_kwaliteitsindicator") is not True
                and attempts.get("2.2") != "source-invalid"
            ):
                return payload | dict(reason="quality")
            try:
                solids = [
                    g
                    for k in o["children"]
                    for g in objects[k]["geometry"]
                    if g["lod"] == lod
                ]
                mesh = shell(solids, v, ground)
                ys = [y for pos in mesh.values() for y in pos[1::3]]
                check(
                    min(ys) >= -0.05
                    and max(ys) < 1000
                    and max(abs(y) for y in mesh["GroundSurface"][1::3]) < 0.05
                )
                return payload | dict(lod=lod, mesh=mesh, height=max(ys))
            except (ValueError, TypeError, IndexError, KeyError) as err:
                attempts[lod] = str(err)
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


def prepare(root, index, out, workers):
    started = time.perf_counter()
    manifest = json.loads((root / "manifest.json").read_text())
    if manifest["release"] != BASE:
        raise ValueError("Unexpected release")
    tmp = out.with_suffix(".partial")
    if out.exists() or tmp.exists():
        raise FileExistsError(out)
    src = sqlite3.connect(index.as_uri() + "?mode=ro", uri=True)
    osm = dict(src.execute("select key,value from metadata"))
    db = sqlite3.connect(tmp)
    db.executescript(
        """create table buildings(id text primary key,x real,Xmax real,z real,Zmax real,status text,payload blob);
    create index extent on buildings(x,Xmax,z,Zmax);
    create table ambiguous(id text primary key);
    create table metadata(info text);"""
    )
    counts = Counter()
    for table in ("ways", "relations"):
        for (tags,) in src.execute(
            f"""select tags_json from {table} where tags_json like '%"ref:bag"%'"""
        ):
            t = json.loads(tags)
            if t.get("building") or t.get("building:part"):
                counts.update(
                    set(
                        re.findall(r"(?<!\d)[0-9]{16}(?!\d)", str(t.get("ref:bag", "")))
                    )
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
    db.close()
    tmp.rename(out)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    for arg in ("cache", "index", "output"):
        p.add_argument(arg, type=pathlib.Path)
    p.add_argument("--workers", type=int, default=3)
    a = p.parse_args()
    prepare(a.cache, a.index.resolve(), a.output, a.workers)
