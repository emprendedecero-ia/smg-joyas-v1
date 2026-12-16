// Backup completo de la base: catálogo, fotos subidas, pedidos y sus ítems.
// Genera un archivo JSON con todas las tablas y sus IDs originales.
//
// Uso:
//   DATABASE_URL="postgresql://..." node scripts/backup.mjs
//   BACKUP_DIR=/otra/carpeta DATABASE_URL="..." node scripts/backup.mjs
//
// El archivo se guarda en ./backups/backup-AAAA-MM-DD-HHmm.json.
// La carpeta backups/ está en .gitignore: no se sube al repositorio.
import fs from 'fs';
import path from 'path';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Falta DATABASE_URL. Ej: DATABASE_URL="postgresql://..." node scripts/backup.mjs');
  process.exit(1);
}

// Orden de dependencias: primero las tablas padre.
const TABLES = ['categories', 'products', 'product_images', 'orders', 'order_items'];

function stamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

const client = new pg.Client({ connectionString: DATABASE_URL });
const outDir = process.env.BACKUP_DIR || path.resolve('backups');

try {
  await client.connect();

  const dump = {
    version: 1,
    createdAt: new Date().toISOString(),
    tables: {},
  };

  for (const table of TABLES) {
    const { rows, fields } = await client.query(`SELECT * FROM ${table} ORDER BY 1`);
    dump.tables[table] = {
      columns: fields.map((field) => field.name),
      rows: rows.map((row) => {
        const out = { ...row };
        // BYTEA (fotos) viaja como base64 para que el JSON sea legible y estable.
        if (table === 'product_images' && Buffer.isBuffer(out.data)) {
          out.data = out.data.toString('base64');
        }
        return out;
      }),
    };
    console.log(`${table}: ${rows.length} filas`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `backup-${stamp()}.json`);
  fs.writeFileSync(file, JSON.stringify(dump), 'utf8');

  const size = fs.statSync(file).size;
  console.log(`\n✅ Backup guardado: ${file}`);
  console.log(`   Tamaño: ${(size / 1024 / 1024).toFixed(2)} MB`);
  console.log('   Guardá ese archivo fuera de la compu (Drive, pendrive, etc.).');
} catch (error) {
  console.error('❌ Error en el backup:', error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
