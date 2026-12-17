"""Cross-check unmatched single IDs against the item API, without spatial matching."""

import concurrent.futures, json, pathlib, subprocess, sys

root = pathlib.Path(sys.argv[1])


def lookup(k):
    path = root / (k + ".lookup")
    if not path.exists():
        url = "https://api.3dbag.nl/collections/pand/items/NL.IMBAG.Pand." + k
        code = subprocess.check_output(
            [
                "curl",
                "-sS",
                "--retry",
                "3",
                "-o",
                str(path.with_suffix(".response")),
                "-w",
                "%{http_code}",
                url,
            ]
        ).decode()
        if code not in ("200", "404"):
            raise ValueError(code)
        path.write_text(code)
    return path.read_text()


keys = sorted(
    {
        r["refs"][0]
        for s in json.loads((root / "sites.json").read_text())
        for r in json.loads((root / (s + ".rows.json")).read_text())
        if r["decision"] == "absent"
    }
)
with concurrent.futures.ThreadPoolExecutor(3) as pool:
    (root / "lookup.json").write_text(
        json.dumps(dict(zip(keys, pool.map(lookup, keys))), indent=2)
    )
