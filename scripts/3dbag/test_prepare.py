import unittest
import numpy as np
from prepare import triangulate, shell, utm, compile_building


class Study(unittest.TestCase):
    def test_control(self):
        # RD false origin (Amersfoort) projected into UTM32, metre tolerance.
        np.testing.assert_allclose(
            utm.transform(155000, 463000), [252878.45, 5784453.21], atol=1, rtol=0
        )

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
        obj = dict(
            geometry=[dict(lod="0", boundaries=[[[0, 1, 2, 3]]])],
            children=["part"],
            attributes=dict(
                b3_h_maaiveld=27,
                b3_pw_onvoldoende=False,
                b3_pw_selectie_reden="PREFERRED_AND_LATEST",
                b3_kwaliteitsindicator=True,
                b3_val3dity_lod22="[101]",
                b3_val3dity_lod13="[]",
                b3_val3dity_lod12="[]",
            ),
        )
        objects = {
            "part": dict(
                geometry=[solid | dict(lod=lod) for lod in ["1.2", "1.3", "2.2"]]
            )
        }
        self.assertEqual(compile_building(obj, objects, vertices)["lod"], "1.3")
        obj["attributes"]["b3_val3dity_lod13"] = "[102]"
        self.assertEqual(compile_building(obj, objects, vertices)["lod"], "1.2")
        obj["attributes"]["b3_pw_onvoldoende"] = True
        self.assertEqual(compile_building(obj, objects, vertices)["reason"], "quality")
        types[1]["type"] = "Unknown"
        with self.assertRaises(ValueError):
            shell([solid], vertices, 27)


if __name__ == "__main__":
    unittest.main()
