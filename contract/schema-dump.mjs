import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { withServer } from './environment.mjs';

function normalize(text) {
  // pg_dump emits a fresh restrict key on every run.
  return text.replace(/\r\n/g, '\n').split('\n')
    .filter(line => !/^--|^\\(?:un)?restrict\s/.test(line))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

async function dumpCatalog(database) {
  const client = new pg.Client({ connectionString: database, connectionTimeoutMillis: 5000 });
  const query = `
    WITH app_relations AS (
      SELECT c.oid, c.relname, c.relkind, n.nspname
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S')
    ), definitions AS (
      SELECT 'relation' AS kind, format('%I.%I',nspname,relname) AS name, relkind::text AS definition
      FROM app_relations
      UNION ALL
      SELECT 'column', format('%I.%I.%I',r.nspname,r.relname,a.attname),
        jsonb_build_array(row_number() OVER (PARTITION BY r.oid ORDER BY a.attnum),
          format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,
          pg_get_expr(d.adbin,d.adrelid))::text
      FROM app_relations r JOIN pg_attribute a ON a.attrelid=r.oid
      LEFT JOIN pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
      WHERE a.attnum>0 AND NOT a.attisdropped AND r.relkind<>'S'
      UNION ALL
      SELECT 'constraint', format('%I.%I.%I',r.nspname,r.relname,c.conname), pg_get_constraintdef(c.oid)
      FROM app_relations r JOIN pg_constraint c ON c.conrelid=r.oid
      UNION ALL
      SELECT 'index', format('%I.%I',schemaname,indexname), indexdef FROM pg_indexes WHERE schemaname='public'
      UNION ALL
      SELECT 'view', format('%I.%I',nspname,relname), pg_get_viewdef(oid) FROM app_relations WHERE relkind IN ('v','m')
      UNION ALL
      SELECT 'sequence', format('%I.%I',schemaname,sequencename),
        jsonb_build_array(data_type,start_value,min_value,max_value,increment_by,cycle,cache_size)::text
      FROM pg_sequences WHERE schemaname='public'
      UNION ALL
      SELECT 'routine', format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),
        pg_get_functiondef(p.oid)
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind<>'a'
      UNION ALL
      SELECT 'trigger', format('%I.%I.%I',r.nspname,r.relname,t.tgname), pg_get_triggerdef(t.oid)
      FROM app_relations r JOIN pg_trigger t ON t.tgrelid=r.oid WHERE NOT t.tgisinternal
    )
    SELECT * FROM definitions ORDER BY kind COLLATE "C", name COLLATE "C"`;
  try {
    await client.connect();
    const { rows } = await client.query(query);
    return rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  } finally {
    await client.end();
  }
}

async function dump(database, catalog) {
  if (catalog) return dumpCatalog(database);
  const url = new URL(database);
  const result = spawnSync(process.env.CONTRACT_PG_DUMP || 'pg_dump', [
    '--schema-only', '--no-owner', '--no-privileges', '--no-comments',
  ], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, LC_ALL: 'C', PGCONNECT_TIMEOUT: '5',
      PGHOST: url.hostname.replace(/^\[|\]$/g, ''), PGPORT: url.port || '5432',
      PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: url.pathname.slice(1),
    },
  });
  if (result.status === 0) return normalize(result.stdout);
  if (result.error?.code === 'ENOENT' || /server version mismatch|aborting because of server version/i.test(result.stderr ?? '')) {
    console.error('Using pg_catalog because pg_dump is missing or incompatible');
    return dumpCatalog(database);
  }
  throw new Error('pg_dump failed: ' + (result.error?.code ?? result.status));
}

try {
  if (process.argv[2] === '--compare' && process.argv.length === 5) {
    const [left, right] = await Promise.all(process.argv.slice(3).map(file => readFile(file, 'utf8')));
    const a = normalize(left).split('\n');
    const b = normalize(right).split('\n');
    const changed = Array.from({ length: Math.max(a.length, b.length) }, (_, index) => index).find(i => a[i] !== b[i]);
    assert.equal(changed, undefined, 'Schema difference at normalized line ' + (changed + 1));
    console.log('Schemas match');
  } else {
    const { values: { target, catalog } } = parseArgs({
      options: { target: { type: 'string' }, catalog: { type: 'boolean' } },
    });
    if (!['node', 'rust'].includes(target)) {
      throw new Error('Usage: schema-dump.mjs --target node|rust [--catalog] or --compare a.sql b.sql');
    }
    const schema = await withServer(target, ({ database }) => dump(database, catalog), { schemaOnly: true });
    process.stdout.write(schema);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
