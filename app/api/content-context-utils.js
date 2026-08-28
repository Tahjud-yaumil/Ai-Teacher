import { neon } from '@neondatabase/serverless';

export const env = (n) => typeof process.env[n] === 'string' ? process.env[n].trim() : '';
export const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
export const norm = (v) => clean(v).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
export const tokenize = (v) => norm(v).split(' ').filter(Boolean);

export function db() {
  const candidates = [
    ['DATABASE_URL', env('DATABASE_URL')],
    ['POSTGRES_PRISMA_URL', env('POSTGRES_PRISMA_URL')],
    ['POSTGRES_URL', env('POSTGRES_URL')],
    ['POSTGRES_URL_NON_POOLING', env('POSTGRES_URL_NON_POOLING')],
    ['POSTGRES_URL_NO_SSL', env('POSTGRES_URL_NO_SSL')],
    ['DATABASE_URL_UNPOOLED', env('DATABASE_URL_UNPOOLED')],
  ];
  const found = candidates.find(([, value]) => value);
  if (found) return neon(found[1]);
  throw new Error('DATABASE_URL/POSTGRES_URL tidak tersedia di environment Vercel.');
}

export function parseNumber(v, fallback = null) {
  const m = String(v ?? '').match(/\d+/);
  return m ? Number(m[0]) : fallback;
}

export function classKey(v) {
  const s = norm(v).replace(/kelas\s*/g, '').trim();
  const roman = s.match(/\b(i{1,3}|iv|v|vi|vii|viii|ix|x)\b/);
  if (roman) return roman[1];
  const n = s.match(/\b([789]|10)\b/);
  return n ? n[1] : s;
}

export function scoreBookMatch(book, task) {
  const wantedSchool = norm(task.sekolah);
  const wantedMapel = norm(task.mapel);
  const wantedClass = classKey(task.kelas);
  const candidates = [
    { value: book.sekolah, weight: 40, match: norm(book.sekolah) === wantedSchool },
    { value: book.mapel, weight: 35, match: norm(book.mapel) === wantedMapel },
    { value: book.kelas, weight: 25, match: classKey(book.kelas) === wantedClass },
  ];
  return candidates.reduce((sum, x) => sum + (x.match ? x.weight : 0), 0);
}

export function chooseBook(rows, task) {
  return [...rows]
    .map(book => ({ book, score: scoreBookMatch(book, task) }))
    .sort((a, b) => b.score - a.score || String(b.book.created_at || '').localeCompare(String(a.book.created_at || '')))[0] || null;
}

export function contextValidity({ context = '', pages = [], contamination = 0, minCharacters = 200 }) {
  return {
    valid: context.length >= minCharacters && pages.length > 0 && contamination === 0,
    reason: context.length < minCharacters
      ? `Context terlalu pendek (${context.length} karakter).`
      : pages.length === 0
        ? 'Tidak ada halaman sumber yang terpilih.'
        : contamination > 0
          ? `Context mengandung ${contamination} halaman terindikasi tercampur unit lain.`
          : null,
  };
}
