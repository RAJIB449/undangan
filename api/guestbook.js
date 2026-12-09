// Vercel Serverless Function untuk menghubungkan Undangan Digital ke Database Turso secara aman.
// Pastikan TURSO_DATABASE_URL dan TURSO_AUTH_TOKEN sudah diatur di Vercel Environment Variables.

function sanitizeText(val, maxLen = 100) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

async function executeTursoPipeline(statements) {
  const rawUrl = process.env.TURSO_DATABASE_URL || '';
  const authToken = process.env.TURSO_AUTH_TOKEN || '';

  if (!rawUrl || !authToken) {
    throw new Error('TURSO_DATABASE_URL atau TURSO_AUTH_TOKEN belum dikonfigurasi di Vercel.');
  }

  // Konversi skema libsql:// menjadi https:// untuk Turso HTTP Pipeline API (tanpa perlu npm install)
  const httpUrl = rawUrl.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '') + '/v2/pipeline';

  const response = await fetch(httpUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      requests: [
        ...statements.map((stmt) => ({ type: 'execute', stmt })),
        { type: 'close' }
      ]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Turso HTTP Error ${response.status}: ${errText}`);
  }

  return response.json();
}

function parseRows(resultEntry) {
  const res = resultEntry && resultEntry.response && resultEntry.response.result;
  if (!res || !Array.isArray(res.cols) || !Array.isArray(res.rows)) return [];
  const colNames = res.cols.map((c) => c.name);
  return res.rows.map((row) => {
    const obj = {};
    colNames.forEach((col, idx) => {
      const cell = row[idx];
      obj[col] = cell && cell.value !== undefined ? cell.value : null;
    });
    return obj;
  });
}

async function ensureTablesExist() {
  await executeTursoPipeline([
    {
      sql: `CREATE TABLE IF NOT EXISTS rsvp_responses (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        guest_count INTEGER NOT NULL DEFAULT 1,
        timestamp INTEGER NOT NULL
      )`
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS guest_wishes (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      )`
    }
  ]);
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  try {
    await ensureTablesExist();

    // GET: Ambil seluruh data RSVP & Ucapan dari Turso
    if (req.method === 'GET') {
      const data = await executeTursoPipeline([
        { sql: 'SELECT id, name, status, guest_count AS guestCount, timestamp FROM rsvp_responses ORDER BY timestamp DESC LIMIT 100' },
        { sql: 'SELECT id, sender, message, created_at AS createdAt, timestamp FROM guest_wishes ORDER BY timestamp DESC LIMIT 100' }
      ]);

      const rsvp = parseRows(data.results[0]).map((row) => ({
        ...row,
        guestCount: Number(row.guestCount) || 1,
        timestamp: Number(row.timestamp) || Date.now()
      }));

      const wishes = parseRows(data.results[1]).map((row) => ({
        ...row,
        timestamp: Number(row.timestamp) || Date.now()
      }));

      return res.status(200).json({ ok: true, rsvp, wishes });
    }

    // POST: Simpan RSVP baru atau Ucapan baru ke Turso
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const type = body.type;
      const now = Date.now();

      if (type === 'rsvp') {
        const name = sanitizeText(body.name, 80);
        const allowedStatuses = ['Hadir', 'Ragu-ragu', 'Tidak Hadir'];
        const status = allowedStatuses.includes(body.status) ? body.status : 'Hadir';
        const guestCount = Math.min(10, Math.max(1, parseInt(body.guestCount, 10) || 1));

        if (name.length < 2) {
          return res.status(400).json({ ok: false, error: 'Nama tamu minimal 2 karakter.' });
        }

        const id = sanitizeText(body.id, 60) || `rsvp-${now}`;
        await executeTursoPipeline([
          {
            sql: 'INSERT INTO rsvp_responses (id, name, status, guest_count, timestamp) VALUES (?, ?, ?, ?, ?)',
            args: [
              { type: 'text', value: id },
              { type: 'text', value: name },
              { type: 'text', value: status },
              { type: 'integer', value: String(guestCount) },
              { type: 'integer', value: String(now) }
            ]
          }
        ]);

        return res.status(201).json({ ok: true, record: { id, name, status, guestCount, timestamp: now } });
      }

      if (type === 'wish') {
        const sender = sanitizeText(body.sender, 70);
        const message = sanitizeText(body.message, 400);
        const createdAt = sanitizeText(body.createdAt, 30) || 'Baru saja';

        if (sender.length < 2 || message.length < 4) {
          return res.status(400).json({ ok: false, error: 'Nama atau ucapan terlalu pendek.' });
        }

        const id = sanitizeText(body.id, 60) || `wish-${now}`;
        await executeTursoPipeline([
          {
            sql: 'INSERT INTO guest_wishes (id, sender, message, created_at, timestamp) VALUES (?, ?, ?, ?, ?)',
            args: [
              { type: 'text', value: id },
              { type: 'text', value: sender },
              { type: 'text', value: message },
              { type: 'text', value: createdAt },
              { type: 'integer', value: String(now) }
            ]
          }
        ]);

        return res.status(201).json({ ok: true, record: { id, sender, message, createdAt, timestamp: now } });
      }

      return res.status(400).json({ ok: false, error: 'Tipe payload tidak valid.' });
    }

    return res.status(405).json({ ok: false, error: 'Method tidak diizinkan.' });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: error && error.message ? error.message : 'Terjadi kesalahan pada server Turso.'
    });
  }
}
