// Copies every row from one PostgreSQL database to another, for example from Neon to the
// PostgreSQL server on this laptop. Ids and times stay exactly the same.
//
//   1. In .env: DATABASE_URL      = the database to copy TO (the local one)
//               FROM_DATABASE_URL = the database to copy FROM (Neon)
//   2. npx prisma migrate deploy      (makes the tables in the local database)
//   3. npm run db:copy
//
// It only copies into an empty database, so no row can be skipped because its id is taken.
const { PrismaClient, Prisma } = require('@prisma/client');

const fromUrl = process.env.FROM_DATABASE_URL;
const toUrl = process.env.DATABASE_URL;
const where = (url) => { try { const u = new URL(url); return `${u.hostname}:${u.port || 5432}${u.pathname}`; } catch { return '?'; } };

// Parents before the rows that point to them
const TABLES = [
  { model: 'device', key: 'id' },
  { model: 'sensor', key: 'id', json: ['calibration'] },
  { model: 'pumpCommand', key: 'id', serial: 'pump_commands' },
  { model: 'irrigation', key: 'id', serial: 'irrigations' },
  { model: 'prediction', key: 'id', serial: 'predictions' },
  { model: 'alert', key: 'id', serial: 'alerts' },
  { model: 'reading', key: 'id', serial: 'readings' },
];
const PAGE = 5000;

async function main() {
  if (!fromUrl || !toUrl) throw new Error('Set FROM_DATABASE_URL (copy from) and DATABASE_URL (copy to) in .env');
  if (where(fromUrl) === where(toUrl)) throw new Error('FROM_DATABASE_URL and DATABASE_URL are the same database');
  const from = new PrismaClient({ datasourceUrl: fromUrl });
  const to = new PrismaClient({ datasourceUrl: toUrl });
  console.log(`From ${where(fromUrl)}\nTo   ${where(toUrl)}\n`);
  try {
    for (const t of TABLES) {
      if (await to[t.model].count()) throw new Error(`The local table of ${t.model} already has rows. Copy only into an empty database.`);
    }
    for (const t of TABLES) {
      let copied = 0;
      for (let last; ;) {
        const rows = await from[t.model].findMany({
          where: last === undefined ? undefined : { [t.key]: { gt: last } },
          orderBy: { [t.key]: 'asc' },
          take: PAGE,
        });
        if (!rows.length) break;
        // A JSON column that is empty must be written as a database NULL
        const data = rows.map((r) => {
          const row = { ...r };
          for (const k of [...(t.json ?? []), ...(t.model === 'device' ? ['config'] : [])]) if (row[k] === null) row[k] = Prisma.DbNull;
          return row;
        });
        copied += (await to[t.model].createMany({ data })).count;
        last = rows.at(-1)[t.key];
        if (process.stdout.isTTY) process.stdout.write(`\r${t.model}: ${copied}`);
      }
      // New rows get the next free id
      if (t.serial) {
        await to.$executeRawUnsafe(
          `SELECT setval(pg_get_serial_sequence('"${t.serial}"', 'id'), COALESCE((SELECT MAX(id) FROM "${t.serial}"), 1), (SELECT MAX(id) FROM "${t.serial}") IS NOT NULL)`,
        );
      }
      const [a, b] = await Promise.all([from[t.model].count(), to[t.model].count()]);
      console.log(`${process.stdout.isTTY ? '\r' : ''}${t.model}: ${b} of ${a} rows${a === b ? '' : '  <- new rows arrived while copying, run it again into an empty database'}`);
    }
  } finally {
    await Promise.all([from.$disconnect(), to.$disconnect()]);
  }
}

main().catch((e) => {
  console.error(`\n${e.message}`);
  process.exit(1);
});
