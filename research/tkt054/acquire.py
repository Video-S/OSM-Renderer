"""Small, cached API samples. Keep raw responses outside git."""

import hashlib, json, pathlib, sys, subprocess, time
from pyproj import Transformer

sites = dict(
    station=(6.8897, 52.2224),
    centre=(6.8950, 52.2203),
    residential=(6.798, 52.278),
    industry=(6.774, 52.251),
    historic=(6.9001, 52.4081),
    rural=(6.824, 52.347),
    fields=(6.839, 52.351),
    village=(6.911, 52.249),
    farm=(6.8655, 52.2548),
    heritage=(6.8583, 52.3509),
    factory=(6.8066, 52.2077),
)
rd = Transformer.from_crs(4326, 28992, always_xy=True)


def bounds(site):
    x, y = map(round, rd.transform(*sites[site]))
    return x - 155, y - 155, x + 155, y + 155


def acquire(root):
    root.mkdir(exist_ok=True, parents=True)
    for site in sites:
        url = (
            "https://api.3dbag.nl/collections/pand/items?bbox="
            + ",".join(map(str, bounds(site)))
            + "&limit=1000"
        )
        pages = []
        while url:
            assert url.startswith("https://api.3dbag.nl/") and len(pages) < 30
            path = root / f"{site}-{len(pages)}.json"
            if not path.exists():
                t = time.perf_counter()
                raw = subprocess.check_output(["curl", "-fsS", "--retry", "4", url])
                json.loads(raw)
                path.write_bytes(raw)
                print(site, len(raw), time.perf_counter() - t, flush=True)
            raw = path.read_bytes()
            data = json.loads(raw)
            pages.append(
                dict(
                    file=path.name,
                    url=url,
                    sha256=hashlib.sha256(raw).hexdigest(),
                    bytes=len(raw),
                    matched=data["numberMatched"],
                    returned=len(data["features"]),
                )
            )
            url = next((x["href"] for x in data["links"] if x["rel"] == "next"), None)
        (root / f"{site}.manifest").write_text(json.dumps(pages))
        print(site, len(pages), sum(p["returned"] for p in pages), flush=True)


if __name__ == "__main__":
    acquire(pathlib.Path(sys.argv[1]))
