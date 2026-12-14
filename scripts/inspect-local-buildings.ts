import { DatabaseSync } from 'node:sqlite';
import { resolveOverijsselIndexPath } from '../src/server/osm/overijsselConfig';
import { OverijsselOsmStore } from '../src/server/osm/OverijsselOsmStore';
import { roofTypes } from '../src/world/BuildingVolumes';

// Read-only inspection of the same index used for the candidate. Include
// relation roles and raw tags, before osmtogeojson changes the representation.
const file = process.argv[2] ?? resolveOverijsselIndexPath();
const store = new OverijsselOsmStore(file);
store.close();
const db = new DatabaseSync(file, { readOnly: true });
try {
  for (const type of ['way', 'relation']) {
    const table = type + 's',
      index = type + '_rtree';
    const columns =
      `t.id,(r.min_lon+r.max_lon)/2 lon,(r.min_lat+r.max_lat)/2 lat,t.tags_json` +
      (type === 'relation' ? ',t.members_json' : '');
    const from = `FROM ${table} t JOIN ${index} r ON t.id=r.id`;
    const ids =
      type === 'way' ? [46662188, 46662191, 46662193] : [3635466, 6376709, 6379169, 6379170, 6379171];
    for (const id of ids)
      console.log(type, id, db.prepare(`SELECT ${columns} ${from} WHERE t.id=?`).get(id) ?? 'absent');
    console.log(type, 'province raw shape frequencies');
    console.table(
      db
        .prepare(
          `SELECT json_extract(tags_json,'$."roof:shape"') shape,count(*) n FROM ${table}
 WHERE tags_json LIKE '%"roof:shape"%' AND (json_extract(tags_json,'$.building') IS NOT NULL OR json_extract(tags_json,'$."building:part"') IS NOT NULL)
 GROUP BY shape ORDER BY n DESC`,
        )
        .all(),
    );
    const examples = new Set(['ordinary', 'elevated', ...roofTypes]);
    if (type === 'relation') examples.add('courtyard');
    for (const row of db
      .prepare(
        `SELECT ${columns} ${from}
 WHERE r.min_lon>=6.75 AND r.max_lon<=6.94 AND r.min_lat>=52.19 AND r.max_lat<=52.30
 AND t.tags_json LIKE '%"building%' ORDER BY t.id`,
      )
      .iterate()) {
      const t = JSON.parse(String(row.tags_json));
      if (!t.building && !t['building:part']) continue;
      const keys = [t['roof:shape'] ?? 'ordinary'];
      if (t['building:part'] && (Number(t.min_height) > 0 || Number(t['building:min_level']) > 0))
        keys.push('elevated');
      if (
        type === 'relation' &&
        t.type === 'multipolygon' &&
        JSON.parse(String(row.members_json)).some((m: { role: string }) => m.role === 'inner')
      )
        keys.push('courtyard');
      for (const k of keys) if (examples.delete(k)) console.log(type, k, row);
      if (!examples.size) break;
    }
  }
} finally {
  db.close();
}
