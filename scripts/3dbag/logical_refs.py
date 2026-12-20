"""Pure-stdlib logical OSM building owner and ref:bag ambiguity resolution (TKT-056).

Shared by prepare.py and screen.py (plan-v4) so repeated ref:bag claims across a
type=building relation + outline members, or a type=multipolygon relation + outer ways,
collapse to a single logical owner instead of being falsely flagged as ambiguous.
"""

from collections import Counter, defaultdict
import json
import re

ABSENT_OSM_BUILDINGS = frozenset(
    (
        "no",
        "demolished",
        "razed",
        "removed",
        "destroyed",
        "proposed",
        "planned",
        "construction",
    )
)


def normalize_bag_ref(raw):
    """Normalize a single OSM ref:bag value to a 16-digit BAG identifier, or None."""
    if raw is None:
        return None
    s = str(raw).strip()
    if s.startswith("NL.IMBAG.Pand."):
        s = s[len("NL.IMBAG.Pand.") :]
    if re.fullmatch(r"[0-9]{16}", s):
        return s
    # Dutch municipality codes < 1000 (including all of Overijssel) start with '0'; editors
    # occasionally strip the leading zero from a 16-digit Pand ID (positions 5-6 == '10').
    if re.fullmatch(r"[1-9][0-9]{2}10[0-9]{10}", s):
        return "0" + s
    return None


def extract_bag_refs(raw):
    """Extract normalized 16-digit BAG IDs from a raw OSM ref:bag tag (including multi-ID tags)."""
    if raw is None:
        return set()
    s = str(raw)
    out = set(re.findall(r"(?<!\d)[0-9]{16}(?!\d)", s))
    for part in re.split(r"[;,|\s]+", s):
        norm = normalize_bag_ref(part)
        if norm:
            out.add(norm)
    return out


def _is_absent_osm_building(tags):
    b = str(tags.get("building", "")).strip().lower()
    if b in ABSENT_OSM_BUILDINGS:
        return True
    if tags.get("construction") == "building":
        return True
    for k in ABSENT_OSM_BUILDINGS:
        if k != "no" and tags.get(k) == "yes":
            return True
    return False


def _is_active_osm_building(tags):
    b = str(tags.get("building", "")).strip().lower()
    if not b:
        return False
    return not _is_absent_osm_building(tags)


def compute_logical_ambiguous_bag_refs(osm_conn):
    """Return sorted 16-digit BAG IDs claimed by >1 distinct logical OSM building owner.

    Collapses repeated claims belonging to the same logical building owner:
      - type=building relation + its outline members (ways or multipolygon relations)
      - type=multipolygon building relation + its outer way members
    """
    parent = {}

    def find(node):
        while parent.get(node, node) != node:
            parent[node] = parent.get(parent[node], parent[node])
            node = parent[node]
        return node

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    active_nodes = set()
    refs_by_node = defaultdict(set)

    has_relations = bool(
        osm_conn.execute(
            "select 1 from sqlite_master where type='table' and name='relations'"
        ).fetchone()
    )

    building_rels = []
    multipolygon_rels = {}
    referenced_way_ids = set()
    referenced_rel_ids = set()

    if has_relations:
        for rid, members_json, tags_json in osm_conn.execute(
            "select id, members_json, tags_json from relations where tags_json is not null"
        ):
            t = json.loads(tags_json)
            rtype = t.get("type")
            if rtype == "building" and not _is_absent_osm_building(t):
                members = json.loads(members_json) if members_json else []
                building_rels.append((rid, t, members))
                for m in members:
                    if m.get("role") == "outline":
                        if m.get("type") == "way":
                            referenced_way_ids.add(int(m["ref"]))
                        elif m.get("type") == "relation":
                            referenced_rel_ids.add(int(m["ref"]))
            elif rtype == "multipolygon":
                if _is_active_osm_building(t) or "ref:bag" in t or rid in referenced_rel_ids:
                    members = json.loads(members_json) if members_json else []
                    multipolygon_rels[rid] = (t, members)

        # Second pass in case a type=building relation referenced a multipolygon declared earlier
        if referenced_rel_ids:
            missing_rids = [r for r in referenced_rel_ids if r not in multipolygon_rels]
            for rid in missing_rids:
                row = osm_conn.execute(
                    "select members_json, tags_json from relations where id=?", (rid,)
                ).fetchone()
                if row and row[1]:
                    t = json.loads(row[1])
                    if t.get("type") == "multipolygon" and not _is_absent_osm_building(t):
                        members = json.loads(row[0]) if row[0] else []
                        multipolygon_rels[rid] = (t, members)

        for rid, (t, members) in multipolygon_rels.items():
            if _is_active_osm_building(t) or rid in referenced_rel_ids:
                for m in members:
                    if m.get("type") == "way" and (not m.get("role") or m.get("role") == "outer"):
                        referenced_way_ids.add(int(m["ref"]))

    # Load all ways with ref:bag and any ways referenced as building outlines/outers
    way_refs = {}
    for wid, tags_json in osm_conn.execute(
        """select id, tags_json from ways where tags_json like '%"ref:bag"%'"""
    ):
        t = json.loads(tags_json)
        extracted = extract_bag_refs(t.get("ref:bag", ""))
        if not extracted:
            continue
        way_refs[wid] = extracted
        if _is_active_osm_building(t):
            node = ("way", wid)
            active_nodes.add(node)
            refs_by_node[node].update(extracted)
        elif wid in referenced_way_ids:
            node = ("way", wid)
            refs_by_node[node].update(extracted)

    # Register active multipolygons and union with their outer ways
    for rid, (t, members) in multipolygon_rels.items():
        if not (_is_active_osm_building(t) or rid in referenced_rel_ids):
            continue
        rnode = ("relation", rid)
        active_nodes.add(rnode)
        refs_by_node[rnode].update(extract_bag_refs(t.get("ref:bag", "")))
        for m in members:
            if m.get("type") == "way" and (not m.get("role") or m.get("role") == "outer"):
                wnode = ("way", int(m["ref"]))
                union(rnode, wnode)

    # Register type=building relations and union with outline members unless outlines
    # carry distinct individual ref:bag IDs and the relation itself has none.
    for rid, t, members in building_rels:
        rnode = ("relation", rid)
        rel_refs = extract_bag_refs(t.get("ref:bag", ""))
        outline_nodes = []
        for m in members:
            if m.get("role") == "outline" and m.get("type") in ("way", "relation"):
                outline_nodes.append((m["type"], int(m["ref"])))
        if not outline_nodes and not _is_active_osm_building(t):
            continue
        if rel_refs or _is_active_osm_building(t) or outline_nodes:
            active_nodes.add(rnode)
            refs_by_node[rnode].update(rel_refs)
        distinct_outline_refs = set()
        for onode in outline_nodes:
            distinct_outline_refs.update(refs_by_node.get(onode, ()))
        if rel_refs or len(distinct_outline_refs) <= 1:
            for onode in outline_nodes:
                union(rnode, onode)

    # Aggregate distinct refs per connected logical owner component
    group_refs = defaultdict(set)
    group_active = set()
    all_nodes = set(active_nodes) | set(refs_by_node.keys())
    for node in active_nodes:
        group_active.add(find(node))
    for node in all_nodes:
        root = find(node)
        if root in group_active and node in refs_by_node:
            group_refs[root].update(refs_by_node[node])

    counts = Counter()
    for refs in group_refs.values():
        counts.update(refs)

    return sorted(ref for ref, n in counts.items() if n > 1)
