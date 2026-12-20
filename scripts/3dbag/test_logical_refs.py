"""Pure-stdlib unit tests for logical OSM ref:bag owner collapsing and ambiguity resolution."""

import json
import sqlite3
import unittest

from logical_refs import (
    _is_active_osm_building,
    compute_logical_ambiguous_bag_refs,
    extract_bag_refs,
    normalize_bag_ref,
)


def _create_osm_db():
    conn = sqlite3.connect(":memory:")
    conn.executescript(
        """
        create table ways(id integer primary key, refs_json text, tags_json text);
        create table relations(id integer primary key, members_json text, tags_json text);
        """
    )
    return conn


class LogicalRefsTests(unittest.TestCase):
    def test_normalization(self):
        self.assertEqual(normalize_bag_ref("0153100000100001"), "0153100000100001")
        self.assertEqual(normalize_bag_ref("NL.IMBAG.Pand.0153100000100001"), "0153100000100001")
        self.assertEqual(normalize_bag_ref("153100000100001"), "0153100000100001")
        self.assertEqual(
            extract_bag_refs("153100000100001;NL.IMBAG.Pand.0153100000100002"),
            {"0153100000100001", "0153100000100002"},
        )
        self.assertTrue(_is_active_osm_building({"building": "church"}))
        self.assertFalse(_is_active_osm_building({"building": "demolished"}))

    def test_collapses_same_owner_claims_across_relations_and_outers(self):
        conn = _create_osm_db()
        ref_bldg_rel = "0153100000200001"
        ref_mp_outer = "0153100000200002"
        ref_mp_both = "0153100000200003"
        ref_dup = "0153100000200004"

        # 1. type=building relation AND its outline way repeat the SAME ref:bag -> NOT ambiguous
        conn.execute(
            "insert into ways values(?,?,?)",
            (101, "[]", json.dumps({"building": "commercial", "ref:bag": ref_bldg_rel})),
        )
        conn.execute(
            "insert into relations values(?,?,?)",
            (
                901,
                json.dumps([{"type": "way", "ref": 101, "role": "outline"}]),
                json.dumps({"type": "building", "ref:bag": ref_bldg_rel}),
            ),
        )

        # 2. Sole ref:bag on multipolygon outer way (no ref:bag on relation) -> NOT ambiguous
        conn.execute(
            "insert into ways values(?,?,?)",
            (201, "[]", json.dumps({"building": "commercial", "ref:bag": ref_mp_outer})),
        )
        conn.execute(
            "insert into relations values(?,?,?)",
            (
                902,
                json.dumps([{"type": "way", "ref": 201, "role": "outer"}]),
                json.dumps({"type": "multipolygon", "building": "commercial"}),
            ),
        )

        # 3. Multipolygon relation AND its outer way BOTH carry same ref:bag -> NOT ambiguous
        conn.execute(
            "insert into ways values(?,?,?)",
            (301, "[]", json.dumps({"building": "apartments", "ref:bag": ref_mp_both})),
        )
        conn.execute(
            "insert into relations values(?,?,?)",
            (
                903,
                json.dumps([{"type": "way", "ref": 301, "role": "outer"}]),
                json.dumps({"type": "multipolygon", "building": "apartments", "ref:bag": ref_mp_both}),
            ),
        )

        # 4. Two genuinely distinct logical buildings claiming same ref:bag -> AMBIGUOUS
        conn.execute(
            "insert into ways values(?,?,?)",
            (401, "[]", json.dumps({"building": "house", "ref:bag": ref_dup})),
        )
        conn.execute(
            "insert into ways values(?,?,?)",
            (402, "[]", json.dumps({"building": "house", "ref:bag": ref_dup})),
        )

        # 5. Demolished building sharing ref with active building -> NOT ambiguous
        conn.execute(
            "insert into ways values(?,?,?)",
            (501, "[]", json.dumps({"building": "demolished", "ref:bag": ref_mp_outer})),
        )

        amb = compute_logical_ambiguous_bag_refs(conn)
        self.assertEqual(amb, [ref_dup])
        conn.close()


if __name__ == "__main__":
    unittest.main()
