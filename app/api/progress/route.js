import { neon } from '@neondatabase/serverless';

export const runtime = 'nodejs';

const BASELINE_BAB = 2;
const BASELINE_SUBBAB = 1;
const BASELINE_MEETING = 2;

function getSql() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL belum tersedia.');
  return neon(process.env.DATABASE_URL);
}
function json(data, status = 200) { return Response.json(data, { status }); }
function nextTeachingMeeting(row) {
  const last = Number(row?.pertemuan_terakhir || 0);
  return Math.max(BASELINE_MEETING + 1, last + 1);
}
function payload(task, row, meeting, progressStatus, extra = {}) {
  return {
    task_id: task.task_id,
    sekolah: task.sekolah,
    mapel: task.mapel,
    kelas: task.kelas,
    pertemuan_berikutnya: meeting,
    target_bab: `Bab ${BASELINE_BAB}`,
    target_subbab: `Subab ${BASELINE_SUBBAB}`,
    progress_status: progressStatus,
    bab_sebelumnya: row?.bab_terakhir || '',
    subbab_sebelumnya: row?.subbab_terakhir || '',
    halaman_akhir_sebelumnya: Number(row?.halaman_akhir || 0),
    materi_terakhir: row?.materi_terakhir || '',
    status_progress: row?.status || 'new',
    requires_book: Boolean(task.requires_book),
    requires_kbc: Boolean(task.requires_kbc),
    requires_lintas_disiplin: Boolean(task.requires_lintas_disiplin),
    ...extra,
  };
}

async function ensureContentProgress(sql) {
  await sql`CREATE TABLE IF NOT EXISTS content_progress (
    id BIGSERIAL PRIMARY KEY,
    sekolah TEXT NOT NULL,
    mapel TEXT NOT NULL,
    kelas TEXT NOT NULL,
    bab_ke INTEGER,
    bab TEXT,
    subbab_ke INTEGER,
    subbab TEXT,
    pertemuan_ke INTEGER,
    status TEXT NOT NULL DEFAULT 'generated',
    source TEXT NOT NULL DEFAULT 'yaumiteach',
    document_id TEXT,
    file_name TEXT,
    halaman_mulai INTEGER,
    halaman_selesai INTEGER,
    pipeline_run_id TEXT,
    metadata JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (sekolah,mapel,kelas,bab_ke,subbab_ke,pertemuan_ke)
  )`;
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const sql = getSql();
    await ensureContentProgress(sql);
    const taskId = body.task_id ? String(body.task_id) : null;
    const tanggal = body.tanggal ? String(body.tanggal) : null;
    if (!taskId && !tanggal) return json({ agent: 'progress_manager', status: 'error', reason: 'Kirim task_id atau tanggal.' }, 400);

    const tasks = taskId
      ? await sql`SELECT * FROM tasks WHERE task_id = ${taskId} LIMIT 1`
      : await sql`SELECT * FROM tasks WHERE tanggal = ${tanggal} AND status IN ('pending','progress_ready') ORDER BY jam_mulai NULLS LAST, task_id`;

    if (!tasks.length) {
      const diagnostics = tanggal
        ? await sql`SELECT (SELECT COUNT(*)::int FROM tasks) AS total_tasks, (SELECT COUNT(*)::int FROM tasks WHERE tanggal = ${tanggal}) AS matching_date_tasks, (SELECT COUNT(*)::int FROM tasks WHERE tanggal = ${tanggal} AND status = 'pending') AS pending_date_tasks, (SELECT COUNT(*)::int FROM tasks WHERE tanggal = ${tanggal} AND status = 'progress_ready') AS progress_ready_date_tasks, (SELECT COUNT(*)::int FROM progress) AS progress_rows, (SELECT COUNT(*)::int FROM content_progress) AS content_progress_rows`
        : await sql`SELECT (SELECT COUNT(*)::int FROM tasks) AS total_tasks, 0::int AS matching_date_tasks, 0::int AS pending_date_tasks, 0::int AS progress_ready_date_tasks, (SELECT COUNT(*)::int FROM progress) AS progress_rows, (SELECT COUNT(*)::int FROM content_progress) AS content_progress_rows`;
      return json({ agent: 'progress_manager', status: 'no_tasks', tanggal, tasks: [], diagnostics: diagnostics[0], reason: 'Tidak ada task yang siap diproses untuk tanggal tersebut.' });
    }

    const results = [];
    for (const task of tasks) {
      if (task.status === 'progress_ready' && task.pertemuan_berikutnya !== null) {
        const currentMeeting = Number(task.pertemuan_berikutnya || 0);
        const normalizedMeeting = Math.max(BASELINE_MEETING + 1, currentMeeting);
        if (normalizedMeeting !== currentMeeting) {
          await sql`UPDATE tasks SET pertemuan_berikutnya=${normalizedMeeting}, progress_status='existing', status='progress_ready', updated_at=NOW() WHERE task_id=${task.task_id}`;
        }
        results.push(payload(task, null, normalizedMeeting, task.progress_status || 'existing', { status_progress: 'reused', idempotent: true, baseline_applied: normalizedMeeting !== currentMeeting }));
        continue;
      }

      if (task.jenis_kegiatan === 'Tugas Tambahan' || task.mapel === 'Guru Piket') {
        await sql`UPDATE tasks SET progress_status='not_required', status='progress_ready', updated_at=NOW() WHERE task_id=${task.task_id}`;
        results.push({ task_id: task.task_id, progress_status: 'not_required', pertemuan_berikutnya: null, target_bab: null, target_subbab: null, sekolah: task.sekolah, mapel: task.mapel, kelas: task.kelas, catatan: 'Guru Piket tidak membutuhkan progres pembelajaran.' });
        continue;
      }

      const kelas = task.kelas || '-';
      const progressRows = await sql`SELECT * FROM progress WHERE sekolah=${task.sekolah} AND mapel=${task.mapel} AND kelas=${task.jenis_kegiatan === 'Ekstrakurikuler' ? '-' : kelas} LIMIT 1`;
      let row = progressRows[0] || null;

      if (!row) {
        // Buat baseline eksplisit supaya Content Generator lama yang membaca tabel
        // progress juga tidak pernah kembali ke Pertemuan 1.
        await sql`INSERT INTO progress (sekolah,mapel,kelas,bab_terakhir,subbab_terakhir,pertemuan_terakhir,status,updated_at)
          VALUES (${task.sekolah},${task.mapel},${task.jenis_kegiatan === 'Ekstrakurikuler' ? '-' : kelas},${`Bab ${BASELINE_BAB}`},${`Subab ${BASELINE_BAB}`},${BASELINE_MEETING},'existing',NOW())
          ON CONFLICT DO NOTHING`;
        row = (await sql`SELECT * FROM progress WHERE sekolah=${task.sekolah} AND mapel=${task.mapel} AND kelas=${task.jenis_kegiatan === 'Ekstrakurikuler' ? '-' : kelas} LIMIT 1`)[0] || { pertemuan_terakhir: BASELINE_MEETING, bab_terakhir: `Bab ${BASELINE_BAB}`, subbab_terakhir: `Subab ${BASELINE_BAB}` };
      } else {
        const lastMeeting = Number(row.pertemuan_terakhir || 0);
        if (lastMeeting < BASELINE_MEETING) {
          await sql`UPDATE progress SET pertemuan_terakhir=${BASELINE_MEETING}, bab_terakhir=${`Bab ${BASELINE_BAB}`}, subbab_terakhir=${`Subab ${BASELINE_BAB}`}, updated_at=NOW()
            WHERE sekolah=${task.sekolah} AND mapel=${task.mapel} AND kelas=${task.jenis_kegiatan === 'Ekstrakurikuler' ? '-' : kelas}`;
          row = { ...row, pertemuan_terakhir: BASELINE_MEETING, bab_terakhir: `Bab ${BASELINE_BAB}`, subbab_terakhir: `Subab ${BASELINE_BAB}` };
        }
      }

      const nextMeeting = nextTeachingMeeting(row);
      const progressStatus = 'existing';
      await sql`UPDATE tasks SET pertemuan_berikutnya=${nextMeeting}, progress_status=${progressStatus}, status='progress_ready', updated_at=NOW() WHERE task_id=${task.task_id}`;
      results.push(payload(task, row, nextMeeting, progressStatus));
    }

    return json({ agent: 'progress_manager', status: 'success', tanggal: tanggal || tasks[0]?.tanggal, tasks: results, baseline_bab: BASELINE_BAB, baseline_subbab: BASELINE_SUBBAB, baseline_meeting: BASELINE_MEETING });
  } catch (error) {
    console.error('Progress Manager error:', error);
    return json({ agent: 'progress_manager', status: 'error', reason: error instanceof Error ? error.message : 'Unknown error' }, 500);
  }
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const tanggal = searchParams.get('tanggal');
    const sql = getSql();
    await ensureContentProgress(sql);
    const rows = tanggal
      ? await sql`SELECT t.task_id,t.tanggal,t.sekolah,t.mapel,t.kelas,t.pertemuan_berikutnya,t.progress_status,t.status,p.bab_terakhir,p.subbab_terakhir,p.halaman_akhir,p.materi_terakhir,p.tanggal_terakhir,p.status AS progress_status_sheet FROM tasks t LEFT JOIN progress p ON p.sekolah=t.sekolah AND p.mapel=t.mapel AND p.kelas=t.kelas WHERE t.tanggal=${tanggal} ORDER BY t.jam_mulai NULLS LAST,t.task_id`
      : await sql`SELECT * FROM progress ORDER BY sekolah,mapel,kelas`;
    return json({ agent: 'progress_manager', status: 'success', tanggal, data: rows, baseline_bab: BASELINE_BAB, baseline_subbab: BASELINE_SUBBAB, baseline_meeting: BASELINE_MEETING });
  } catch (error) {
    return json({ agent: 'progress_manager', status: 'error', reason: error instanceof Error ? error.message : 'Unknown error' }, 500);
  }
}
