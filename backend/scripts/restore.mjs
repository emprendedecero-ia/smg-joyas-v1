// Restaura la base desde un backup JSON creado por scripts/backup.mjs.
//
// ⚠️  BORRA los datos actuales (catálogo, fotos y pedidos) y deja la base
// exactamente como el archivo de backup. No se puede deshacer.
//
// Uso:
//   DATABASE_URL="postgresql://..." CONFIRM=1 node scripts/restore.mjs backups/backup-2026-12-12-1010.json
//
// Antes de restaurar, hacé un backup del estado actual.
import fs from 'fs';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
const file = process.argv[2];

if (!DATABASE_URL) {
  console.error('Falta DATABASE_URL. Ej: DATABASE_URL="postgresql://..." node scripts/restore.mjs <archivo.json>');
  process.exit(1);
}
if (!file) {
  console.error('Falta el archivo. Ej: node scripts/restore.mjs backups/backup-2026-12-12-1010.json');
  process.exit(1);
}
if (process.env.CONFIRM !== '1') {
  console.error('⚠️  Esto borra el catálogo, las fotos y los pedidos actuales.');
  console.error('   Si estás seguro, agregá CONFIRM=1 al comando.');
  process.exit(1);
}

const dump = JSON.parse(fs.readFileSync(file, 'utf8'));
if (!dump.tables || dump.version !== 1) {
  console.error('El archivo no es un backup válido (versión 1).');
  process.exit(1);
}

const TABLES = ['categories', 'products', 'product_images', 'orders', 'order_items'];

const client = new pg.Client({ connectionString: DATABASE_URL });

try {
  await client.connect();
  await client.query('BEGIN');

  await client.query(
    'TRUNCATE order_items, orders, product_images, products, categories RESTART IDENTITY CASCADE'
  );

  for (const table of TABLES) {
    const data = dump.tables[table];
    if (!data) continue;

    const columns = data.columns;
    const rowToValues = (row) =>
      columns.map((column) => {
        const value = row[column];
        if (value === null || value === undefined) return null;
        // Fotos: el JSON trae base64 y pg lo convierte a BYTEA.
        if (table === 'product_images' && column === 'data') {
          return Buffer.from(value, 'base64');
        }
        return value;
      });

    // Inserta de a lotes: 634 productos de a uno contra Neon tarda minutos.
    const CHUNK = 100;
    for (let start = 0; start < data.rows.length; start += CHUNK) {
      const chunk = data.rows.slice(start, start + CHUNK);
      const placeholders = chunk
        .map(
          (_, rowIndex) =>
            `(${columns.map((__, colIndex) => `$${rowIndex * columns.length + colIndex + 1}`).join(', ')})`
        )
        .join(', ');
      const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}`;
      await client.query(sql, chunk.flatMap(rowToValues));
    }

    // Deja el contador de IDs arriba del último ID restaurado.
    const hasId = columns.includes('id');
    if (hasId) {
      await client.query(
        `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 1), true)`,
        [table]
      );
    }

    console.log(`${table}: ${data.rows.length} filas restauradas`);
  }

  await client.query('COMMIT');

  const { rows } = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM products) AS products,
      (SELECT COUNT(*)::int FROM orders) AS orders,
      (SELECT COUNT(*)::int FROM product_images) AS images
  `);
  console.log(
    `\n✅ Restore completo. Productos: ${rows[0].products} · Pedidos: ${rows[0].orders} · Fotos en base: ${rows[0].images}`
  );
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('❌ Error en el restore (se deshizo todo):', error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
