import unittest
import numpy as np
from prepare import (
    triangulate,
    shell,
    utm,
    compile_building,
    normalize_bag_ref,
    extract_bag_refs,
    _is_active_osm_building,
)


def _make_building_fixture(height=3.0, attrs_override=None):
    v = np.array([[0.0, 0, 0], [0, 0, 4], [4, 0, 4], [4, 0, 0]])
    vertices = np.vstack([v, v + [0, height, 0]]) + [0, 27, 0]
    types = [{"type": k + "Surface"} for k in ("Roof", "Wall", "Ground")]
    faces = [[[4, 5, 6, 7]], [[3, 2, 1, 0]]] + [
        [[i, (i + 1) % 4, (i + 1) % 4 + 4, i + 4]] for i in range(4)
    ]
    solid = dict(
        type="Solid",
        boundaries=[faces],
        semantics=dict(surfaces=types, values=[[0, 2, 1, 1, 1, 1]]),
    )
    attrs = dict(
        b3_h_maaiveld=27,
        b3_pw_onvoldoende=False,
        b3_pw_selectie_reden="PREFERRED_AND_LATEST",
        b3_kwaliteitsindicator=True,
        b3_bag_bag_overlap=0.0,
        b3_val3dity_lod22="[]",
        b3_val3dity_lod13="[]",
        b3_val3dity_lod12="[]",
    )
    if attrs_override:
        attrs.update(attrs_override)
    obj = dict(
        geometry=[dict(lod="0", boundaries=[[[0, 1, 2, 3]]])],
        children=["part"],
        attributes=attrs,
    )
    objects = {
        "part": dict(geometry=[solid | dict(lod=lod) for lod in ["1.2", "1.3", "2.2"]])
    }
    return obj, objects, vertices, solid, types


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
        obj, objects, vertices, solid, types = _make_building_fixture(
            height=3.0, attrs_override=dict(b3_val3dity_lod22="[101]")
        )
        s = shell([solid], vertices, 27)
        self.assertEqual(set(s["RoofSurface"][1::3]), {3})
        self.assertEqual(len(s["WallSurface"]), 72)
        self.assertEqual(compile_building(obj, objects, vertices)["lod"], "1.3")
        obj["attributes"]["b3_val3dity_lod13"] = "[102]"
        self.assertEqual(compile_building(obj, objects, vertices)["lod"], "1.2")
        obj["attributes"]["b3_pw_onvoldoende"] = True
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["reason"], "quality")
        self.assertEqual(res["qualityDetail"], "insufficient-pointcloud")
        types[1]["type"] = "Unknown"
        with self.assertRaises(ValueError):
            shell([solid], vertices, 27)

    def test_quality_lower_lod_recovery_and_hard_rejections(self):
        # 1. b3_kwaliteitsindicator=False on valid LoD 2.2 -> safely falls back to LoD 1.3 (not hard quality reject).
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0, attrs_override=dict(b3_kwaliteitsindicator=False, b3_rmse_lod13=0.4)
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["lod"], "1.3")
        self.assertEqual(res["qualityFallback"], "quality-indicator-lower-lod")
        self.assertEqual(res["attempts"]["2.2"], "quality-indicator")

        # 2. Tiny <=0.05 m² BAG overlap flipping b3_kwaliteitsindicator=False -> retains LoD 2.2 (screen.py verifies pairwise).
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(
                b3_kwaliteitsindicator=False, b3_bag_bag_overlap=0.02, b3_rmse_lod22=0.3
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["lod"], "2.2")
        self.assertEqual(res["qualityFallback"], "tiny-bag-overlap")

        # 3. Genuine >0.05 m² BAG overlap -> hard rejected.
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0, attrs_override=dict(b3_bag_bag_overlap=0.25)
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["reason"], "quality")
        self.assertEqual(res["qualityDetail"], "bag-overlap")

        # 4. Partial coverage with b3_pw_onvoldoende=False -> skips LoD 2.2, recovers valid LoD 1.3.
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(
                b3_pw_selectie_reden="HIGHEST_YET_INSUFFICIENT_COVERAGE",
                b3_kwaliteitsindicator=False,
                b3_rmse_lod13=0.6,
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["lod"], "1.3")
        self.assertEqual(res["qualityFallback"], "partial-coverage-lower-lod")
        self.assertEqual(res["attempts"]["2.2"], "partial-coverage")

        # 5. Partial coverage with high RMSE or low collapsed height or glass roof -> rejected!
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(
                b3_pw_selectie_reden="HIGHEST_YET_INSUFFICIENT_COVERAGE",
                b3_kwaliteitsindicator=False,
                b3_rmse_lod13=2.5,
                b3_rmse_lod12=2.5,
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["reason"], "quality")
        self.assertEqual(res["qualityDetail"], "partial-coverage-no-valid-lower-lod")

        obj, objects, vertices, _, _ = _make_building_fixture(
            height=0.8,
            attrs_override=dict(
                b3_pw_selectie_reden="HIGHEST_YET_INSUFFICIENT_COVERAGE",
                b3_kwaliteitsindicator=False,
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["reason"], "quality")

        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(
                b3_pw_selectie_reden="HIGHEST_YET_INSUFFICIENT_COVERAGE",
                b3_kwaliteitsindicator=False,
                b3_is_glas_dak=True,
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["reason"], "quality")
        self.assertEqual(res["qualityDetail"], "partial-coverage-glass-roof")

        # 6. Outdated point cloud -> always hard rejected (both with and without leading underscore)!
        for outdated_reason in ("LATEST_BUT_OUTDATED", "_LATEST_BUT_OUTDATED"):
            obj, objects, vertices, _, _ = _make_building_fixture(
                height=4.0,
                attrs_override=dict(
                    b3_pw_selectie_reden=outdated_reason, b3_kwaliteitsindicator=False
                ),
            )
            res = compile_building(obj, objects, vertices)
            self.assertEqual(res["reason"], "quality")
            self.assertEqual(res["qualityDetail"], "outdated-pointcloud")

    def test_pw_selection_reason_classification_v3(self):
        from prepare import PREPARE_POLICY

        self.assertEqual(PREPARE_POLICY, "prepare-v3")

        # 1. Canonical `_LATEST` with sufficient coverage & b3_kwaliteitsindicator=True -> LoD 2.2.
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(
                b3_pw_selectie_reden="_LATEST",
                b3_pw_onvoldoende=False,
                b3_kwaliteitsindicator=True,
                b3_bag_bag_overlap=0.0,
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["lod"], "2.2")
        self.assertNotIn("qualityFallback", res)

        # 2. `_LATEST` does NOT bypass b3_kwaliteitsindicator=False -> guarded LoD 1.3 fallback only.
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(
                b3_pw_selectie_reden="_LATEST",
                b3_pw_onvoldoende=False,
                b3_kwaliteitsindicator=False,
                b3_bag_bag_overlap=0.0,
                b3_rmse_lod13=0.4,
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["lod"], "1.3")
        self.assertEqual(res["qualityFallback"], "quality-indicator-lower-lod")
        self.assertEqual(res["attempts"]["2.2"], "quality-indicator")

        # 3. `_LATEST` with insufficient point cloud or >0.05 m² overlap -> still hard rejected.
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(b3_pw_selectie_reden="_LATEST", b3_pw_onvoldoende=True),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["reason"], "quality")
        self.assertEqual(res["qualityDetail"], "insufficient-pointcloud")

        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(b3_pw_selectie_reden="_LATEST", b3_bag_bag_overlap=0.20),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["reason"], "quality")
        self.assertEqual(res["qualityDetail"], "bag-overlap")

        # 4. Canonical `_HIGHEST_YET_INSUFFICIENT_COVERAGE` -> skips LoD 2.2, recovers guarded LoD 1.3.
        obj, objects, vertices, _, _ = _make_building_fixture(
            height=4.0,
            attrs_override=dict(
                b3_pw_selectie_reden="_HIGHEST_YET_INSUFFICIENT_COVERAGE",
                b3_kwaliteitsindicator=False,
                b3_rmse_lod13=0.5,
            ),
        )
        res = compile_building(obj, objects, vertices)
        self.assertEqual(res["lod"], "1.3")
        self.assertEqual(res["qualityFallback"], "partial-coverage-lower-lod")
        self.assertEqual(res["attempts"]["2.2"], "partial-coverage")

        # 5. Explicit allowlist preserved: null, NONE, and unrecognized reasons stay rejected.
        for bad_reason in (None, "", "NONE", "UNRECOGNIZED_REASON"):
            obj, objects, vertices, _, _ = _make_building_fixture(
                height=4.0,
                attrs_override=dict(b3_pw_selectie_reden=bad_reason),
            )
            res = compile_building(obj, objects, vertices)
            self.assertEqual(res["reason"], "quality")
            self.assertEqual(res["qualityDetail"], f"pw-selection:{bad_reason}")

    def test_ref_normalization_and_active_building_filter(self):
        self.assertEqual(normalize_bag_ref("0153100000261851"), "0153100000261851")
        self.assertEqual(normalize_bag_ref(" 153100000261851 "), "0153100000261851")
        self.assertEqual(
            normalize_bag_ref("NL.IMBAG.Pand.0153100000261851"), "0153100000261851"
        )
        self.assertIsNone(normalize_bag_ref("0153100000261851;0153100000261852"))
        self.assertEqual(
            extract_bag_refs("153100000261851;0153100000261852"),
            {"0153100000261851", "0153100000261852"},
        )
        self.assertTrue(_is_active_osm_building({"building": "house"}))
        self.assertFalse(_is_active_osm_building({"building": "no"}))
        self.assertFalse(_is_active_osm_building({"building": "demolished"}))
        self.assertFalse(_is_active_osm_building({"building:part": "yes"}))


if __name__ == "__main__":
    unittest.main()
