import pg from 'pg';

const target = process.env.CHAT_DATABASE_URL;
if (!target) throw new Error('CHAT_DATABASE_URL is required');
let maintenance;
try { maintenance = new URL(target); }
catch { throw new Error('Invalid CHAT_DATABASE_URL'); }
const database = decodeURIComponent(maintenance.pathname.slice(1));
if (database !== 'npc_chat') throw new Error('Expected CHAT_DATABASE_URL to select npc_chat');

const options = { connectionTimeoutMillis: 5000, statement_timeout: 10000 };
const probe = new pg.Client({ ...options, connectionString: target });
let create = false;
try {
  await probe.connect();
  await probe.query('SELECT 1');
} catch (error) {
  if (error.code !== '3D000') throw new Error('Could not connect to npc_chat');
  create = true;
} finally {
  await probe.end();
}
if (create) {
  maintenance.pathname = '/postgres';
  const admin = new pg.Client({ ...options, connectionString: maintenance.toString() });
  try {
    await admin.connect();
    await admin.query('SELECT pg_advisory_lock(480200,4)');
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname='npc_chat'");
    if (!rowCount) await admin.query('CREATE DATABASE npc_chat');
  } catch {
    throw new Error('Could not provision npc_chat. The database owner needs CREATEDB for initial provisioning.');
  } finally {
    await admin.end();
  }
}
