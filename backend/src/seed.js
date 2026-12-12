import fs from 'fs';
import path from 'path';
import XLSX from 'xlsx';
import { pool, query } from './db.js';

const MAX_PER_ITEM = 1000;

export function slugify(name) {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// El catálogo vive en bijou.xlsx (cod interno, precios redondeados, costo).
// precios.xlsx se dejó de usar: es un listado viejo que generaba duplicados.
const EXCEL_FILENAMES = ['bijou.xlsx'];

export function resolveExcelPath() {
  // El directorio actual tiene prioridad sobre el padre: evita que un archivo
  // suelto en la carpeta superior (p.ej. precios.xlsx) tape al catálogo vigente.
  const candidates = [
    process.env.EXCEL_PATH,
    ...EXCEL_FILENAMES.map((name) => `/app/${name}`),
    ...EXCEL_FILENAMES.map((name) => path.resolve(process.cwd(), name)),
    ...EXCEL_FILENAMES.map((name) => path.resolve(process.cwd(), `../${name}`)),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new Error('No se encontró bijou.xlsx');
}

function resolveAssetsDir() {
  const candidates = [
    process.env.ASSETS_DIR,
    '/app/products-assets',
    path.resolve(process.cwd(), 'products-assets'),
    path.resolve(process.cwd(), '../products-assets'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  return null;
}

function imageForReference(assetsDir, reference) {
  if (!assetsDir) return null;
  const filename = `${reference}.png`;
  return fs.existsSync(path.join(assetsDir, filename)) ? filename : null;
}

// Normaliza el nombre de una columna: minúsculas, sin acentos y con un solo
// espacio. Así "Cod interno", "COD INTERNO" y "cod_interno" son lo mismo.
function normalizeColumn(key) {
  return String(key)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Devuelve el valor de la primera columna que exista con ese nombre.
function pick(row, ...names) {
  for (const name of names) {
    const value = row[name];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

// Devuelve (o crea) la categoría. Busca por slug además de por nombre para no
// chocar con la restricción única categories_slug_key cuando cambia la
// mayúscula o la tilde ("ANILLOS" vs "Anillos").
export async function ensureCategory(client, name) {
  const clean = String(name || '').trim() || 'SIN CATEGORIA';
  const slug = slugify(clean);

  const { rows: existing } = await client.query(
    'SELECT id FROM categories WHERE slug = $1 OR name = $2 LIMIT 1',
    [slug, clean]
  );
  if (existing[0]) return existing[0].id;

  const { rows: inserted } = await client.query(
    'INSERT INTO categories (name, slug) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id',
    [clean, slug]
  );
  if (inserted[0]) return inserted[0].id;

  const { rows: again } = await client.query(
    'SELECT id FROM categories WHERE slug = $1 OR name = $2 LIMIT 1',
    [slug, clean]
  );
  return again[0].id;
}

// Parsea las filas de una hoja Excel (XLSX) al formato interno de productos.
// Formato esperado: Cod interno, Categoria, Descripción, Costo, REDONDEO
// MAYORISTA, REDONDEO MINORISTA, REDONDEO ML, Stock viaje, Stock oficina,
// Activo. Los nombres no distinguen mayúsculas, tildes ni espacios.
export function parseProductRows(rows, assetsDir) {
  return rows
    .map((rawRow) => {
      const row = {};
      for (const [key, value] of Object.entries(rawRow)) row[normalizeColumn(key)] = value;

      const reference = String(pick(row, 'cod interno', 'producto') ?? '').trim();
      if (!reference) return null;

      const category = String(pick(row, 'categoria') ?? '').trim() || 'SIN CATEGORIA';
      const description = String(pick(row, 'descripcion') ?? '').trim();
      const stock = Math.max(0, Math.floor(Number(pick(row, 'stock viaje', 'stock') ?? 0)));
      const cost = Number(pick(row, 'costo') ?? 0) || 0;
      // Se usa el precio REDONDEADO (ej. "REDONDEO MAYORISTA") que es el que
      // se muestra en la página, con el precio original como respaldo.
      const priceWholesale = Number(pick(row, 'redondeo mayorista', 'precio mayorista') ?? 0) || 0;
      const priceRetail = Number(pick(row, 'redondeo minorista', 'precio minorista') ?? 0) || 0;
      const priceMl = Number(pick(row, 'redondeo ml', 'precio ml') ?? 0) || 0;

      // Stock de oficina: solo se toca si el archivo trae la columna; si no,
      // se conserva el valor actual de la base (null = no modificar).
      const rawStockOficina = pick(row, 'stock oficina', 'stock casa');
      const stockCasa = rawStockOficina !== undefined && rawStockOficina !== ''
        ? Math.max(0, Math.floor(Number(rawStockOficina) || 0))
        : null;

      // Activo: SÍ/NO (o 1/0/true/false). Sin la columna, no se modifica.
      const rawActive = pick(row, 'activo');
      let active = null;
      if (rawActive !== undefined && rawActive !== '') {
        const value = String(rawActive).trim().toLowerCase();
        active = !['no', 'n', 'false', '0'].includes(value);
      }

      return {
        reference,
        category,
        description,
        stock,
        stockCasa,
        cost,
        priceWholesale,
        priceRetail,
        priceMl,
        active,
        imagePath: imageForReference(assetsDir, reference),
      };
    })
    .filter(Boolean);
}

export function parseProductsFromExcel(excelPath, assetsDir) {
  const workbook = XLSX.readFile(excelPath);
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
  return parseProductRows(rows, assetsDir);
}

export async function seedDatabase() {
  // Si la base ya tiene productos, no hace falta el Excel: el seed se omite
  // sin exigir que bijou.xlsx exista (relevante en deploys donde el archivo
  // no viajó con la imagen o se actualizó la base en otro entorno).
  const { rows: existing } = await query('SELECT COUNT(*)::int AS count FROM products');
  if (existing[0].count > 0) {
    console.log(`Seed omitido: ya hay ${existing[0].count} productos en la base.`);
    return;
  }

  const excelPath = resolveExcelPath();
  const assetsDir = resolveAssetsDir();
  const products = parseProductsFromExcel(excelPath, assetsDir);

  console.log(`Importando ${products.length} productos desde ${excelPath}...`);

  for (const product of products) {
    const categoryId = await ensureCategory({ query }, product.category);

    await query(
      `INSERT INTO products (
        reference, category_id, description, stock, stock_casa, cost,
        price_wholesale, price_retail, price_ml, image_path, active
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (reference) DO UPDATE SET
        category_id = EXCLUDED.category_id,
        description = EXCLUDED.description,
        stock = EXCLUDED.stock,
        stock_casa = EXCLUDED.stock_casa,
        cost = EXCLUDED.cost,
        price_wholesale = EXCLUDED.price_wholesale,
        price_retail = EXCLUDED.price_retail,
        price_ml = EXCLUDED.price_ml,
        -- No pisa la foto subida desde el panel (image_path = 'db:<id>').
        image_path = COALESCE(EXCLUDED.image_path, products.image_path),
        active = EXCLUDED.active,
        updated_at = NOW()`,
      [
        product.reference,
        categoryId,
        product.description,
        product.stock,
        product.stockCasa ?? 0,
        product.cost,
        product.priceWholesale,
        product.priceRetail,
        product.priceMl,
        product.imagePath,
        product.active ?? true,
      ]
    );
  }

  console.log('Seed completado.');
}

export { MAX_PER_ITEM };

import { fileURLToPath } from 'url';

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  seedDatabase()
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
