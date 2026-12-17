"""Cache verified 3DBAG CityJSON tiles covering a UTM32 study box."""

import argparse, concurrent.futures, hashlib, json, pathlib, subprocess, datetime
import fiona
from pyproj import Transformer

BASE = "https://3dbag.fsn1.your-objectstorage.com/v20250903/"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fetch(url, path, sha=None):
    if not url.startswith(BASE):
        raise ValueError(url)
    if not path.exists():
        tmp = path.with_suffix(".partial")
        subprocess.run(["curl", "-fsSL", "--retry", "4", url, "-o", tmp], check=True)
        if sha and digest(tmp) != sha:
            raise ValueError(f"Checksum failed: {url}")
        tmp.replace(path)
    if sha and digest(path) != sha:
        raise ValueError(f"Bad cache: {path}")
    return path


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("cache", type=pathlib.Path)
    p.add_argument(
        "--cached-subset",
        action="store_true",
        help="Use only cached tiles, explicitly record omissions",
    )
    p.add_argument(
        "--bounds", type=float, nargs=4, default=[347136, 5783552, 359424, 5795840]
    )
    p.add_argument(
        "--replay",
        type=pathlib.Path,
        help="Fetch exactly the tile list from a recorded manifest",
    )
    args = p.parse_args()
    root = args.cache
    root.mkdir(exist_ok=True, parents=True)
    index = fetch(BASE + "tile_index.fgb", root / "index.fgb")
    x, y, X, Y = args.bounds
    bbox = Transformer.from_crs(25832, 28992, always_xy=True).transform_bounds(
        x - 250, y - 250, X + 250, Y + 250
    )
    with fiona.open(index) as f:
        tiles = sorted(
            [dict(t.properties) for t in f.filter(bbox=bbox)],
            key=lambda t: t["tile_id"],
        )
    if not tiles:
        raise ValueError("No tiles")

    def get(t):
        path = fetch(
            t["cj_download"], root / pathlib.Path(t["cj_download"]).name, t["cj_sha256"]
        )
        print(path.name, path.stat().st_size, flush=True)

    print(len(tiles), bbox, flush=True)
    missing = []
    if args.replay:
        if args.cached_subset:
            raise ValueError("Choose replay or cached subset")
        selected = json.loads(args.replay.read_text())
        if (
            selected["release"] != BASE
            or selected["indexSha"] != digest(index)
            or selected["bounds"] != args.bounds
            or sorted(
                selected["tiles"] + selected["missing"], key=lambda t: t["tile_id"]
            )
            != tiles
        ):
            raise ValueError("Release, bounds or tile index changed")
        tiles, missing = selected["tiles"], selected["missing"]
    if args.cached_subset:
        missing = [
            t
            for t in tiles
            if not (root / pathlib.Path(t["cj_download"]).name).exists()
        ]
        tiles = [t for t in tiles if t not in missing]
        if not tiles:
            raise ValueError("Empty cache")
    with concurrent.futures.ThreadPoolExecutor(5) as pool:
        list(pool.map(get, tiles))
    (root / "manifest.json").write_text(
        json.dumps(
            dict(
                release=BASE,
                indexSha=digest(index),
                bounds=args.bounds,
                tiles=tiles,
                missing=missing,
                verifiedUTC=datetime.datetime.now(datetime.timezone.utc).isoformat(),
            ),
            indent=2,
        )
    )
