import { neon } from '@neondatabase/serverless';
import { after } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

const env = (n) => typeof process.env[n] === 'string' ? process.env[n].trim() : '';
const DAY_NAMES = ['Minggu','Senin','Selasa','Rabu','Kamis','Jumat','Sabtu'];
const STALE_LOCK_MINUTES = 10;

function jakartaNow() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const date = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
  return { tanggal: `${values.year}-${values.month}-${values.day}`, hari: DAY_NAMES[date.getUTCDay()] };
}

function formatTime(v) {
  const s = String(v ?? '').trim();
  if (!s) return '-';
  const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : s.slice(0, 5);
}

async function sendMessage(chatId, text) {
  const token = env('TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN belum tersedia.');
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }), cache: 'no-store'
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d?.ok !== true) throw new Error(`Telegram sendMessage gagal: ${d?.description || `HTTP ${r.status}`}`);
  return d.result;
}

function originFrom(request) {
  const host = request.headers.get('host');
  const proto = request.headers.get('x-forwarded-proto') || 'https';
  return host ? `${proto}://${host}` : `https://${env('VERCEL_URL')}`;
}

async function runPipeline(origin, tanggal, mode = 'normal') {
  const secret = env('CRON_SECRET');
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-cache' };
  if (secret) headers.authorization = `Bearer ${secret}`;
  const response = await fetch(`${origin}/api/cron/daily-pipeline?manual=${Date.now()}`, {
    method: 'GET', headers, cache: 'no-store'
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.reason || `Daily pipeline HTTP ${response.status}`);
  return data;
}

async function ensureRunTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS pipeline_runs (
      tanggal DATE PRIMARY KEY,
      status TEXT NOT NULL,
      tasks JSONB,
      documents JSONB,
      publisher JSONB,
      reason TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

async function resendStoredRun(origin, chatId, tanggal, run) {
  const documents = Array.isArray(run.documents) ? run.documents : [];
  const tasks = Array.isArray(run.tasks) ? run.tasks : [];
  if (!documents.length) {
    await sendMessage(chatId, `📋 Hasil ${tanggal} tercatat sudah generate, tetapi tidak ada dokumen tersimpan untuk dikirim ulang.`);
    return;
  }
  await sendMessage(chatId, `📤 Hasil ${tanggal} sudah pernah digenerate.\nTidak membuat konten baru.\nMengirim ulang ${documents.length} dokumen...`);
  const response = await fetch(`${origin}/api/publisher?manual_resend=${Date.now()}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' },
    body: JSON.stringify({ tanggal, documents, tasks }), cache: 'no-store'
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.status !== 'success') throw new Error(data?.reason || `Publisher HTTP ${response.status}`);
}

export async function POST(request) {
  try {
    const update = await request.json().catch(() => ({}));
    const message = update?.message;
    const chatId = message?.chat?.id;
    const text = String(message?.text || '').trim();
    if (!chatId) return Response.json({ ok: true, ignored: true });

    const allowedChatId = env('TELEGRAM_CHAT_ID');
    if (allowedChatId && String(chatId) !== String(allowedChatId)) return Response.json({ ok: true, ignored: true });

    const command = text.split(/\s+/)[0].toLowerCase().split('@')[0];
    const isTest = command === '/test_progress' || command === '/testprogres' || command === '/test-progress';

    if (command === '/hari_ini' || command === 'hari_ini' || isTest) {
      const databaseUrl = env('DATABASE_URL');
      if (!databaseUrl) throw new Error('DATABASE_URL belum tersedia.');
      const sql = neon(databaseUrl);
      const { tanggal } = jakartaNow();
      await ensureRunTable(sql);
      const origin = originFrom(request);
      const existing = await sql`
        SELECT status, tasks, documents, publisher, reason, updated_at
        FROM pipeline_runs
        WHERE tanggal = ${tanggal}
        LIMIT 1
      `;
      const run = existing[0];

      // /hari_ini menjaga idempotensi berdasarkan tanggal.
      if (!isTest && run?.status === 'running') {
        const updatedAt = new Date(run.updated_at).getTime();
        const ageMinutes = Number.isFinite(updatedAt) ? (Date.now() - updatedAt) / 60000 : Infinity;
        if (ageMinutes < STALE_LOCK_MINUTES) {
          await sendMessage(chatId, `⏳ Generate ${tanggal} masih berjalan (${Math.max(0, Math.round(ageMinutes * 10) / 10)} menit).\nTidak menjalankan pipeline baru.`);
          return Response.json({ ok: true, command: '/hari_ini', tanggal, action: 'already_running' });
        }
        await sendMessage(chatId, `♻️ Lock generate ${tanggal} sudah stale (${Math.round(ageMinutes)} menit).\nMemulihkan dan menjalankan pipeline baru...`);
      }

      if (!isTest && run?.status === 'success') {
        after(async () => {
          try { await resendStoredRun(origin, chatId, tanggal, run); }
          catch (error) {
            console.error('Manual resend error:', error);
            try { await sendMessage(chatId, `❌ Gagal mengirim ulang hasil ${tanggal}: ${error instanceof Error ? error.message : 'error'}`); } catch {}
          }
        });
        return Response.json({ ok: true, command: '/hari_ini', tanggal, action: 'resend_existing' });
      }

      if (isTest) {
        await sendMessage(chatId, `🧪 TEST PROGRES ${tanggal} dimulai.\nDatabase progres tetap dibaca.\nRun lama tidak menjadi penghalang.\nPipeline yang sama dijalankan ulang untuk pengujian...`);
      } else {
        await sendMessage(chatId, `🔄 Generate hari ini dimulai.\n📅 ${tanggal}\nPipeline dijalankan sekarang...`);
      }

      after(async () => {
        try {
          const result = await runPipeline(origin, tanggal, isTest ? 'test_progress' : 'normal');
          if (result?.status === 'running') throw new Error(result?.reason || 'Pipeline masih berjalan.');
          if (result?.status !== 'success') throw new Error(result?.reason || 'Pipeline gagal.');
          const summary = result?.summary || {};
          const prefix = isTest ? '🧪 TEST PROGRES' : '✅ Generate';
          try {
            await sendMessage(chatId, `${prefix} ${tanggal} selesai.\n📚 Task: ${summary.tasks ?? 0}\n📄 Dokumen: ${summary.documents_generated ?? 0}\n📤 Terkirim: ${summary.documents_sent ?? 0}`);
          } catch {}
        } catch (error) {
          console.error(`${isTest ? 'Test progress' : 'Manual pipeline'} error:`, error);
          try { await sendMessage(chatId, `❌ ${isTest ? 'Test progres' : 'Generate hari ini'} ${tanggal} gagal:\n${error instanceof Error ? error.message : 'error'}`); } catch {}
        }
      });
      return Response.json({ ok: true, command: isTest ? '/test_progress' : '/hari_ini', tanggal, action: isTest ? 'test_generate' : 'generate' });
    }

    if (command !== '/jadwal') return Response.json({ ok: true, ignored: true });

    const databaseUrl = env('DATABASE_URL');
    if (!databaseUrl) throw new Error('DATABASE_URL belum tersedia.');
    const sql = neon(databaseUrl);
    const { tanggal, hari } = jakartaNow();
    const rows = await sql`
      SELECT sekolah, jam_mulai, jam_selesai, mapel, kelas, jenis_kegiatan, catatan
      FROM jadwal
      WHERE hari = ${hari} AND aktif = TRUE
      ORDER BY jam_mulai ASC NULLS LAST, id ASC
    `;

    const lines = ['📅 YAUMITEACH — JADWAL HARI INI', `${hari}, ${tanggal.split('-').reverse().join('/')}`, ''];
    if (!rows.length) {
      lines.push('Tidak ada jadwal mengajar hari ini.');
    } else {
      let lastSchool = '';
      for (const row of rows) {
        if (row.sekolah !== lastSchool) {
          if (lastSchool) lines.push('');
          lines.push(`🏫 ${row.sekolah}`);
          lastSchool = row.sekolah;
        }
        const start = formatTime(row.jam_mulai), end = formatTime(row.jam_selesai);
        const jam = start === '-' && end === '-' ? '-' : `${start}-${end}`;
        const isPiket = String(row.mapel || '').toLowerCase() === 'guru piket';
        const isEks = String(row.jenis_kegiatan || '').toLowerCase().includes('ekstrakurikuler');
        const icon = isPiket ? '📋' : isEks ? '🎨' : '📚';
        const kelas = row.kelas && row.kelas !== '-' ? ` Kelas ${row.kelas}` : '';
        lines.push(`${icon} ${jam} — ${row.mapel}${kelas}`);
        if (row.catatan) lines.push(`   ${row.catatan}`);
      }
    }

    await sendMessage(chatId, lines.join('\n'));
    return Response.json({ ok: true, command: '/jadwal', tanggal, hari, total: rows.length });
  } catch (error) {
    console.error('Telegram webhook error:', error);
    return Response.json({ ok: true }, { status: 200 });
  }
}
