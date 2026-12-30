import { getStore } from '@netlify/blobs';
import {
  safeDecode,
  normalizeTombstones,
  mergeTombstones,
  removeTombstone,
  filterByTombstones,
  mergeTrips,
  mergeReports,
  normalizeDB,
  getTemplateDB,
  getSafeExt,
  getContentType
} from './_lib/db.mjs';

const DATA_STORE_NAME = 'agenda-vibra-data';
const BACKUPS_STORE_NAME = 'agenda-vibra-backups';
const UPLOADS_STORE_NAME = 'agenda-vibra-uploads';
const DB_KEY = 'database';
const MAX_BACKUPS = 30;
const MAX_UPLOAD_BYTES = Math.floor(4.5 * 1024 * 1024); // Limite seguro para Netlify Functions (~6 MB bruto)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

function sendJSON(status, data, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

function getStores() {
  return {
    dataStore: getStore({ name: DATA_STORE_NAME, consistency: 'strong' }),
    backupsStore: getStore({ name: BACKUPS_STORE_NAME, consistency: 'strong' }),
    uploadsStore: getStore({ name: UPLOADS_STORE_NAME, consistency: 'strong' })
  };
}

async function readDB(dataStore) {
  const existing = await dataStore.get(DB_KEY, { type: 'json' });
  if (existing && typeof existing === 'object') {
    return normalizeDB(existing);
  }
  const seeded = getTemplateDB();
  await dataStore.setJSON(DB_KEY, seeded);
  return seeded;
}

async function writeDB(dataStore, backupsStore, data) {
  const normalized = normalizeDB(data);
  normalized.lastUpdated = new Date().toISOString();
  await dataStore.setJSON(DB_KEY, normalized);

  // Salvar snapshot rotativo de backup no Netlify Blobs
  try {
    const ts = normalized.lastUpdated.replace(/[:.]/g, '-');
    await backupsStore.setJSON(`database-${ts}.json`, normalized);
    const listed = await backupsStore.list({ prefix: 'database-' });
    const keys = (listed?.blobs || []).map(b => b.key).sort();
    while (keys.length > MAX_BACKUPS) {
      const oldest = keys.shift();
      await backupsStore.delete(oldest);
    }
  } catch (err) {
    console.warn('[BACKUP WARNING]', err?.message || err);
  }

  return normalized;
}

async function parseJsonBody(req) {
  const text = await req.text();
  if (!text) return {};
  return JSON.parse(text);
}

function syncReportMonths(db) {
  const tripMap = new Map((db.trips || []).map(t => [t.id, t]));
  if (Array.isArray(db.reports)) {
    db.reports = db.reports.map(r => {
      const tid = r.tripId || r.id;
      const t = tripMap.get(tid);
      if (t && t.startDate) {
        return { ...r, month: t.startDate.slice(0, 7) };
      }
      return r;
    });
  }
}

async function findUploadKey(uploadsStore, relPath) {
  const cleanRel = String(relPath || '').replace(/^[/\\]+/, '');
  if (!cleanRel || cleanRel.includes('..')) return null;

  // 1. Caminho exato
  const exact = await uploadsStore.getMetadata(cleanRel);
  if (exact) return { key: cleanRel, metadata: exact.metadata || {} };

  // 2. Fallback por nome exato ou prefixo de ID em qualquer mês
  const baseName = cleanRel.split('/').pop() || cleanRel;
  const baseId = baseName.split('.')[0];
  const listed = await uploadsStore.list();
  for (const blob of listed?.blobs || []) {
    const blobBase = blob.key.split('/').pop() || blob.key;
    if (
      blob.key === cleanRel ||
      blobBase === baseName ||
      (baseId && (blobBase === baseId || blobBase.startsWith(baseId + '.')))
    ) {
      const meta = await uploadsStore.getMetadata(blob.key);
      return { key: blob.key, metadata: meta?.metadata || {} };
    }
  }

  return null;
}

export async function handleRequest(req, storesOverride = null) {
  try {
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS_HEADERS,
          'Access-Control-Max-Age': '86400'
        }
      });
    }

    const reqUrl = new URL(req.url);
    const pathname = safeDecode(reqUrl.pathname);
    const { dataStore, backupsStore, uploadsStore } = storesOverride || getStores();

    // ===================== API ENDPOINTS =====================
    if (method === 'GET' && pathname === '/api/info') {
      return sendJSON(200, {
        mode: 'netlify',
        host: reqUrl.host,
        links: {
          byHostname: reqUrl.origin,
          byIp: reqUrl.origin
        }
      });
    }

    if (method === 'GET' && pathname === '/api/data') {
      const db = await readDB(dataStore);
      return sendJSON(200, db);
    }

    if (method === 'POST' && pathname === '/api/trip') {
      let trip;
      try {
        trip = await parseJsonBody(req);
      } catch {
        return sendJSON(400, { success: false, error: 'JSON inválido.' });
      }
      if (!trip || !trip.id || !trip.title) {
        return sendJSON(400, { success: false, error: 'Dados da viagem incompletos (id e título são obrigatórios).' });
      }
      if (!trip.updatedAt) trip.updatedAt = new Date().toISOString();

      const db = await readDB(dataStore);
      db.deletedTrips = removeTombstone(db.deletedTrips, trip.id);
      db.trips = mergeTrips(db.trips || [], [trip], db.deletedTrips);
      syncReportMonths(db);

      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, { success: true, trip, count: saved.trips.length, lastUpdated: saved.lastUpdated });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/trip/')) {
      const targetId = safeDecode(pathname.slice('/api/trip/'.length)).trim();
      if (!targetId) {
        return sendJSON(400, { success: false, error: 'ID da viagem obrigatório.' });
      }
      const db = await readDB(dataStore);
      const nowIso = new Date().toISOString();
      db.trips = (db.trips || []).filter(t => t.id !== targetId);
      db.reports = (db.reports || []).filter(r => r.tripId !== targetId && r.id !== targetId);
      db.deletedTrips = mergeTombstones(db.deletedTrips, [{ id: targetId, deletedAt: nowIso }]);
      db.deletedReports = mergeTombstones(db.deletedReports, [{ id: targetId, deletedAt: nowIso }]);

      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, {
        success: true,
        count: saved.trips.length,
        lastUpdated: saved.lastUpdated,
        deletedTrips: saved.deletedTrips
      });
    }

    if (method === 'POST' && pathname === '/api/trips') {
      let body;
      try {
        body = await parseJsonBody(req);
      } catch {
        return sendJSON(400, { success: false, error: 'JSON inválido.' });
      }
      const incoming = Array.isArray(body) ? body : (body?.trips || []);
      const incomingDeleted = Array.isArray(body?.deletedTrips) ? body.deletedTrips : [];
      const db = await readDB(dataStore);
      if (incomingDeleted.length > 0) {
        db.deletedTrips = mergeTombstones(db.deletedTrips, incomingDeleted);
      }
      db.trips = mergeTrips(db.trips || [], incoming, db.deletedTrips);
      syncReportMonths(db);

      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, { success: true, count: saved.trips.length, lastUpdated: saved.lastUpdated });
    }

    if (method === 'PUT' && pathname === '/api/trips/replace') {
      let body;
      try {
        body = await parseJsonBody(req);
      } catch {
        return sendJSON(400, { success: false, error: 'JSON inválido.' });
      }
      const incoming = Array.isArray(body) ? body : (body?.trips || []);
      const incomingDeleted = Array.isArray(body?.deletedTrips) ? body.deletedTrips : [];
      const db = await readDB(dataStore);
      const nowIso = new Date().toISOString();

      const validIncoming = incoming.filter(t => t && t.id && t.title);
      const incomingIds = new Set(validIncoming.map(t => t.id));
      const removedFromDb = (db.trips || [])
        .filter(t => t && t.id && !incomingIds.has(t.id))
        .map(t => ({ id: t.id, deletedAt: nowIso }));

      db.deletedTrips = mergeTombstones(db.deletedTrips, [...incomingDeleted, ...removedFromDb]);
      db.trips = filterByTombstones(validIncoming, db.deletedTrips, t => t.id, t => t.updatedAt);

      const validIds = new Set(db.trips.map(t => t.id));
      db.reports = (db.reports || []).filter(r => validIds.has(r.tripId || r.id));

      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, {
        success: true,
        count: saved.trips.length,
        lastUpdated: saved.lastUpdated,
        deletedTrips: saved.deletedTrips
      });
    }

    if (method === 'GET' && pathname === '/api/reports') {
      const db = await readDB(dataStore);
      return sendJSON(200, { success: true, reports: db.reports || [] });
    }

    if (method === 'POST' && pathname === '/api/report') {
      let rep;
      try {
        rep = await parseJsonBody(req);
      } catch {
        return sendJSON(400, { success: false, error: 'JSON inválido.' });
      }
      if (!rep || (!rep.tripId && !rep.id)) {
        return sendJSON(400, { success: false, error: 'tripId obrigatório' });
      }
      const tripId = rep.tripId || rep.id;
      const attachedTrip = rep.trip && rep.trip.id === tripId && rep.trip.title ? rep.trip : null;
      delete rep.trip;
      rep.id = tripId;
      rep.tripId = tripId;
      if (!rep.updatedAt) rep.updatedAt = new Date().toISOString();

      const db = await readDB(dataStore);
      if (attachedTrip) {
        if (!attachedTrip.updatedAt) attachedTrip.updatedAt = rep.updatedAt;
        db.deletedTrips = removeTombstone(db.deletedTrips, tripId);
        db.trips = mergeTrips(db.trips || [], [attachedTrip], db.deletedTrips);
      }
      db.deletedReports = removeTombstone(db.deletedReports, tripId);

      const tripMap = new Map((db.trips || []).map(t => [t.id, t]));
      const t = tripMap.get(tripId);
      if (t && t.startDate) {
        rep.month = t.startDate.slice(0, 7);
      } else if (!rep.month) {
        rep.month = rep.updatedAt.slice(0, 7);
      }

      db.reports = mergeReports(db.reports || [], [rep], db.deletedReports);
      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, { success: true, report: rep, count: saved.reports.length, lastUpdated: saved.lastUpdated });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/report/')) {
      const targetId = safeDecode(pathname.slice('/api/report/'.length)).trim();
      const db = await readDB(dataStore);
      const nowIso = new Date().toISOString();
      db.reports = (db.reports || []).filter(r => r.tripId !== targetId && r.id !== targetId);
      db.deletedReports = mergeTombstones(db.deletedReports, [{ id: targetId, deletedAt: nowIso }]);

      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, { success: true, count: saved.reports.length, lastUpdated: saved.lastUpdated });
    }

    if (method === 'POST' && pathname === '/api/reports') {
      let body;
      try {
        body = await parseJsonBody(req);
      } catch {
        return sendJSON(400, { success: false, error: 'JSON inválido.' });
      }
      const rawReports = Array.isArray(body) ? body : (body?.reports || []);
      const incomingDeletedReports = Array.isArray(body?.deletedReports) ? body.deletedReports : [];
      const db = await readDB(dataStore);
      if (incomingDeletedReports.length > 0) {
        db.deletedReports = mergeTombstones(db.deletedReports, incomingDeletedReports);
      }

      const tripMap = new Map((db.trips || []).map(t => [t.id, t]));
      const cleanIncoming = rawReports
        .filter(r => r && tripMap.has(r.tripId || r.id))
        .map(r => {
          const tid = r.tripId || r.id;
          const t = tripMap.get(tid);
          const month = (t && t.startDate)
            ? t.startDate.slice(0, 7)
            : (r.month || (r.updatedAt ? r.updatedAt.slice(0, 7) : new Date().toISOString().slice(0, 7)));
          return { ...r, id: tid, tripId: tid, month };
        });

      db.reports = mergeReports(db.reports || [], cleanIncoming, db.deletedReports);
      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, { success: true, count: saved.reports.length, lastUpdated: saved.lastUpdated });
    }

    if (method === 'POST' && pathname === '/api/sync') {
      let body;
      try {
        body = await parseJsonBody(req);
      } catch {
        return sendJSON(400, { success: false, error: 'JSON inválido.' });
      }
      const db = await readDB(dataStore);
      if (Array.isArray(body?.deletedTrips) && body.deletedTrips.length > 0) {
        db.deletedTrips = mergeTombstones(db.deletedTrips, body.deletedTrips);
      }
      if (Array.isArray(body?.deletedReports) && body.deletedReports.length > 0) {
        db.deletedReports = mergeTombstones(db.deletedReports, body.deletedReports);
      }
      if (Array.isArray(body?.trips) && body.trips.length > 0) {
        db.trips = mergeTrips(db.trips || [], body.trips, db.deletedTrips);
      } else {
        db.trips = filterByTombstones(db.trips || [], db.deletedTrips, t => t.id, t => t.updatedAt);
      }
      if (Array.isArray(body?.reports) && body.reports.length > 0) {
        const tripMap = new Map((db.trips || []).map(t => [t.id, t]));
        const formatted = body.reports
          .filter(r => r && tripMap.has(r.tripId || r.id))
          .map(r => {
            const tid = r.tripId || r.id;
            const t = tripMap.get(tid);
            const month = (t && t.startDate)
              ? t.startDate.slice(0, 7)
              : (r.month || (r.updatedAt ? r.updatedAt.slice(0, 7) : new Date().toISOString().slice(0, 7)));
            return { ...r, id: tid, tripId: tid, month };
          });
        db.reports = mergeReports(db.reports || [], formatted, db.deletedReports);
      } else {
        const validIds = new Set((db.trips || []).map(t => t.id));
        db.reports = filterByTombstones(
          (db.reports || []).filter(r => validIds.has(r.tripId || r.id)),
          db.deletedReports,
          r => r.tripId || r.id,
          r => r.updatedAt
        );
      }

      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, { success: true, db: saved });
    }

    if (method === 'GET' && pathname === '/api/backup/export') {
      const db = await readDB(dataStore);
      const exportData = {
        sistema: 'Agenda Vibra',
        versao: '2.0',
        dataExportacao: new Date().toISOString(),
        totalViagens: db.trips.length,
        totalRelatorios: db.reports.length,
        trips: db.trips,
        reports: db.reports
      };
      const filename = `backup-agenda-vibra-${new Date().toISOString().slice(0, 10)}.json`;
      return new Response(JSON.stringify(exportData, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-cache',
          ...CORS_HEADERS
        }
      });
    }

    if (method === 'POST' && pathname === '/api/backup/import') {
      let body;
      try {
        body = await parseJsonBody(req);
      } catch {
        return sendJSON(400, { success: false, error: 'JSON inválido.' });
      }
      const incomingTrips = Array.isArray(body?.trips) ? body.trips : [];
      const incomingReports = Array.isArray(body?.reports) ? body.reports : [];
      if (incomingTrips.length === 0 && incomingReports.length === 0) {
        return sendJSON(400, { success: false, error: 'O arquivo de backup não contém viagens ou relatórios válidos.' });
      }

      const db = await readDB(dataStore);
      const importedTripIds = new Set(incomingTrips.map(t => t && t.id).filter(Boolean));
      const importedReportIds = new Set(incomingReports.map(r => r && (r.tripId || r.id)).filter(Boolean));
      db.deletedTrips = normalizeTombstones(db.deletedTrips).filter(d => !importedTripIds.has(d.id));
      db.deletedReports = normalizeTombstones(db.deletedReports).filter(d => !importedReportIds.has(d.id));
      db.trips = mergeTrips(db.trips || [], incomingTrips, db.deletedTrips);
      db.reports = mergeReports(db.reports || [], incomingReports, db.deletedReports);

      const saved = await writeDB(dataStore, backupsStore, db);
      return sendJSON(200, {
        success: true,
        message: 'Backup restaurado com sucesso!',
        tripsCount: saved.trips.length,
        reportsCount: saved.reports.length
      });
    }

    if (method === 'GET' && pathname === '/api/stats') {
      const db = await readDB(dataStore);
      let backupCount = 0;
      try {
        const listed = await backupsStore.list({ prefix: 'database-' });
        backupCount = (listed?.blobs || []).length;
      } catch {}
      return sendJSON(200, {
        success: true,
        trips: db.trips.length,
        reports: db.reports.length,
        backups: backupCount,
        lastUpdated: db.lastUpdated
      });
    }

    if (method === 'POST' && pathname === '/api/upload') {
      const originalName = reqUrl.searchParams.get('name') || 'arquivo';
      const originalType = reqUrl.searchParams.get('type') || 'application/octet-stream';
      const requestedId = String(reqUrl.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
      let month = reqUrl.searchParams.get('month');
      if (!month || !/^\d{4}-\d{2}$/.test(month)) {
        const now = new Date();
        month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      }

      const buf = await req.arrayBuffer();
      if (buf.byteLength > MAX_UPLOAD_BYTES) {
        return sendJSON(413, {
          success: false,
          error: 'Arquivo maior que o limite online de 4,5 MB do Netlify.'
        });
      }

      const ext = getSafeExt(originalName, originalType);
      const fileId = requestedId || ('file_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
      const safeName = fileId + ext;
      const key = `${month}/${safeName}`;

      await uploadsStore.set(key, buf, {
        metadata: {
          name: originalName,
          type: originalType,
          size: buf.byteLength,
          month
        }
      });

      return sendJSON(200, {
        id: fileId,
        name: originalName,
        type: originalType,
        size: buf.byteLength,
        month,
        url: `/uploads/${key}`
      });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/upload/')) {
      const rawTarget = safeDecode(pathname.slice('/api/upload/'.length)).replace(/^[/\\]+/, '');
      const found = await findUploadKey(uploadsStore, rawTarget);
      if (found) {
        await uploadsStore.delete(found.key);
      }
      return sendJSON(200, { success: true });
    }

    // ===================== UPLOADS ESTÁTICOS =====================
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/uploads/')) {
      const relPath = pathname.slice('/uploads/'.length);
      const found = await findUploadKey(uploadsStore, relPath);
      if (!found) {
        return new Response('Arquivo não encontrado', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS }
        });
      }

      const downloadName = reqUrl.searchParams.get('filename');
      const contentType = getContentType(found.key, found.metadata?.type);
      const headers = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=86400',
        ...CORS_HEADERS
      };

      if (downloadName) {
        const asciiFallback = String(downloadName).replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
        headers['Content-Disposition'] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
      } else {
        headers['Content-Disposition'] = 'inline';
      }

      if (method === 'HEAD') {
        if (found.metadata?.size != null) headers['Content-Length'] = String(found.metadata.size);
        return new Response(null, { status: 200, headers });
      }

      const data = await uploadsStore.get(found.key, { type: 'arrayBuffer' });
      if (!data) {
        return new Response('Arquivo não encontrado', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS }
        });
      }

      const bytes = new Uint8Array(data);
      const rangeHeader = req.headers.get('range');
      if (rangeHeader && bytes.byteLength > 0) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
        if (match) {
          const start = match[1] ? parseInt(match[1], 10) : 0;
          const end = match[2] ? Math.min(parseInt(match[2], 10), bytes.byteLength - 1) : bytes.byteLength - 1;
          if (!Number.isNaN(start) && !Number.isNaN(end) && start <= end && start < bytes.byteLength) {
            const slice = bytes.subarray(start, end + 1);
            return new Response(slice, {
              status: 206,
              headers: {
                ...headers,
                'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
                'Content-Length': String(slice.byteLength)
              }
            });
          }
          return new Response(null, {
            status: 416,
            headers: {
              'Content-Range': `bytes */${bytes.byteLength}`,
              ...CORS_HEADERS
            }
          });
        }
      }

      headers['Content-Length'] = String(bytes.byteLength);
      return new Response(bytes, { status: 200, headers });
    }

    return sendJSON(404, { success: false, error: 'Endpoint não encontrado.' });
  } catch (err) {
    console.error('[NETLIFY API ERROR]', err);
    return sendJSON(500, { success: false, error: err?.message || 'Erro interno do servidor.' });
  }
}

export default async function handler(req) {
  return handleRequest(req);
}

export const config = {
  path: ['/api/*', '/uploads/*']
};
