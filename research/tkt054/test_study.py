import unittest, sys, pathlib, json
import numpy as np
from study import refs, reason, triangulate, shell, utm


class Study(unittest.TestCase):
    def test_control(self):
        # RD false origin (Amersfoort) projected into UTM32, metre tolerance.
        np.testing.assert_allclose(
            utm.transform(155000, 463000), [252878.45, 5784453.21], atol=1, rtol=0
        )

    def test_identity(self):
        k = "0153100000261851"
        self.assertEqual(refs({"osmTags": {"ref:bag": k}}), [k])
        self.assertEqual(refs({"osmTags": {"ref:bag": k[1:]}}), [])
        for keys, n, bag, simple, want in [
            ([], 1, {}, True, "noValidRef"),
            ([k], 1, {}, True, "absent"),
            ([k, k], 1, {}, True, "multipleRefs"),
            ([k], 2, {k: [1]}, True, "sharedRef"),
            ([k], 1, {k: [1, 2]}, True, "duplicateBag"),
            ([k], 1, {k: [1]}, False, "complexOSM"),
            ([k], 1, {k: [1]}, True, "exact"),
        ]:
            self.assertEqual(reason(keys, {k: n}, bag, simple), want)

    def test_hole_and_winding(self):
        r = np.array([[0.0, 0, 0], [0, 0, 4], [4, 0, 4], [4, 0, 0]])
        hole = r / 2 + [1, 0, 1]
        tri = triangulate([r, hole[::-1]])
        n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        self.assertTrue((n[:, 1] > 0).all())
        self.assertAlmostEqual(n[:, 1].sum() / 2, 12)
        np.testing.assert_equal(tri, triangulate([r, hole[::-1]]))
        r[0, 0] = np.nan
        with self.assertRaises(ValueError):
            triangulate([r])

    def test_classes(self):
        v = np.array([[0.0, 0, 0], [0, 0, 4], [4, 0, 4], [4, 0, 0]])
        vertices = np.vstack([v, v + [0, 3, 0]]) + [0, 27, 0]
        types = [{"type": k + "Surface"} for k in ("Roof", "Wall", "Ground")]
        faces = [[[4, 5, 6, 7]], [[3, 2, 1, 0]]] + [
            [[i, (i + 1) % 4, (i + 1) % 4 + 4, i + 4]] for i in range(4)
        ]
        solid = dict(
            type="Solid",
            boundaries=[faces],
            semantics=dict(surfaces=types, values=[[0, 2, 1, 1, 1, 1]]),
        )
        s = shell([solid], vertices, 27)
        self.assertEqual(set(s["RoofSurface"][1::3]), {3})
        self.assertEqual(len(s["WallSurface"]), 72)
        types[1]["type"] = "Unknown"
        with self.assertRaises(ValueError):
            shell([solid], vertices, 27)


if __name__ == "__main__":
    if len(sys.argv) > 1:
        root = pathlib.Path(sys.argv.pop())
        for mode in ("baseline", "candidate"):
            data = json.loads((root / (mode + ".json")).read_text())
            expected = json.loads(
                (
                    pathlib.Path(__file__).parent / "results" / (mode + ".json")
                ).read_text()
            )
            assert data["sha256"] == expected["sha256"], (
                mode + " changed, check source versions"
            )
        assert data["total"]["crossingImports"] > 0
    unittest.main()
