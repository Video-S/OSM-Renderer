"""Run from the checkout. All instrumentation lives in a disposable copy."""

import json, pathlib, shutil, subprocess, sys, tempfile
from acquire import sites, acquire

here = pathlib.Path(__file__).resolve().parent
repo = here.parent.parent


def patch(path, before, after):
    s = path.read_text()
    if s.count(before) != 1:
        raise RuntimeError(f"Unexpected source at {path}: {before}")
    path.write_text(s.replace(before, after))


def run(root, index, flags):
    root.mkdir(exist_ok=True, parents=True)
    (root / "sites.json").write_text(json.dumps(sites))
    with tempfile.TemporaryDirectory(dir=repo, prefix=".tkt054-") as tmp:
        stage = pathlib.Path(tmp)
        shutil.copytree(repo / "src", stage / "src")
        for script in here.glob("*.mjs"):
            shutil.copy(script, stage)
        world = stage / "src/world"
        patch(
            world / "LocalGeoJsonProvider.ts",
            "buildings = resolveBuildings(buildings,",
            "globalThis.outlines = buildings; buildings = resolveBuildings(buildings,",
        )

        def node(script, *args):
            subprocess.run(
                ["node", "--import", "tsx", script, root, *args], cwd=stage, check=True
            )

        node("extract.mjs", index, *flags)
        if "--extract" in flags:
            return
        acquire(root)
        from study import evaluate

        evaluate(root)
        node("bake.mjs", "baseline")
        builder = world / "GeometryBuilder.ts"
        patch(
            builder,
            "const shell = supports",
            "const imported = globalThis.importedShell(bldg.id); const shell = imported ?? (supports",
        )
        patch(builder, ".translate(0,base,0);", ".translate(0,base,0));")
        patch(
            builder,
            "if (hidden) omitSharedWalls",
            "if (!imported && hidden) omitSharedWalls",
        )
        patch(
            builder,
            "const pitched = pitchRoof",
            "const pitched = imported ?? pitchRoof",
        )
        patch(
            builder,
            "...(plan ? {'_3d:height'",
            "...(imported ? {'_3d:height':'3DBAG','_3d:roof':'LoD2.2'} : plan ? {'_3d:height'",
        )
        node("bake.mjs", "candidate")
        subprocess.run(
            [
                "node",
                "-e",
                "require('esbuild').buildSync({entryPoints:[process.argv[1]],bundle:true,outfile:process.argv[2]})",
                str(stage / "viewer.mjs"),
                str(root / "viewer.js"),
            ],
            cwd=repo,
            check=True,
        )
        shutil.copy(here / "index.html", root)


if __name__ == "__main__":
    run(
        pathlib.Path(sys.argv[1]).resolve(),
        pathlib.Path(sys.argv[2]).resolve(),
        sys.argv[3:],
    )
