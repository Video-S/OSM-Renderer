"""Re-evaluate cached TKT-054 API shells, without changing production inputs."""

from prepare import *
import sys

root = pathlib.Path(sys.argv[1])
counts = Counter()
observations = Counter()
for site in sorted(root.glob("*.rows.json")):
    name = site.name.split(".")[0]
    rows = {
        r["refs"][0]: r
        for r in json.loads(site.read_text())
        if r["decision"] in ("invalid22", "unsupportedShell", "quality")
    }
    for page in json.loads((root / (name + ".manifest")).read_text()):
        path = root / page["file"]
        check(digest(path) == page["sha256"])
        d = json.loads(path.read_text())
        t = d["metadata"]["transform"]
        for f in d["features"]:
            key = f["id"]
            if key[-16:] not in rows:
                continue
            r = rows[key[-16:]]
            o = f["CityObjects"][key]
            rd = np.array(f["vertices"]) * t["scale"] + t["translate"]
            x, y = utm.transform(*rd[:, :2].T)
            v = np.column_stack([x, rd[:, 2], -y])
            p = compile_building(o, f["CityObjects"], v)
            counts[r["decision"] + " -> " + str(p.get("lod", p.get("reason")))] += 1
            if r["decision"] == "unsupportedShell":
                for child in o["children"]:
                    for g in f["CityObjects"][child]["geometry"]:
                        if g["lod"] != "2.2":
                            continue
                        for face, i in zip(
                            g["boundaries"][0], g["semantics"]["values"][0]
                        ):
                            kind = g["semantics"]["surfaces"][i]["type"]
                            if kind == "WallSurface":
                                continue
                            tri = triangulate([v[ring] for ring in face])
                            n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
                            for normal in n:
                                if (
                                    normal[1] * (1 if kind == "RoofSurface" else -1)
                                    <= 0
                                ):
                                    observations[
                                        kind
                                        + (
                                            " near vertical"
                                            if abs(normal[1]) / np.linalg.norm(normal)
                                            < 0.01
                                            else " reversed"
                                        )
                                    ] += 1
print(
    json.dumps(
        dict(
            sites=[p.name.split(".")[0] for p in sorted(root.glob("*.rows.json"))],
            shells=counts,
            triangles=observations,
        ),
        indent=2,
    )
)
