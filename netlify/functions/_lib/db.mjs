import fs from 'node:fs';
import path from 'node:path';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.heic': 'image/heic',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.rtf': 'application/rtf',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.eml': 'message/rfc822',
  '.msg': 'application/vnd.ms-outlook',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

export const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/heic': '.heic',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/zip': '.zip',
  'application/msword': '.doc',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx'
};

export function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function normalizeTombstones(list) {
  const map = new Map();
  (Array.isArray(list) ? list : []).forEach(item => {
    const id = typeof item === 'string' ? item : item && item.id;
    if (!id) return;
    const deletedAt = (typeof item === 'object' && item.deletedAt) ? item.deletedAt : new Date(0).toISOString();
    const prev = map.get(id);
    if (!prev || new Date(deletedAt).getTime() >= new Date(prev.deletedAt).getTime()) {
      map.set(id, { id, deletedAt });
    }
  });
  return Array.from(map.values());
}

export function mergeTombstones(existing, incoming) {
  return normalizeTombstones([...(existing || []), ...(incoming || [])]);
}

export function removeTombstone(list, id) {
  return (Array.isArray(list) ? list : []).filter(item => (typeof item === 'string' ? item : item && item.id) !== id);
}

export function filterByTombstones(items, tombstones, getId, getTime) {
  const tombMap = new Map();
  normalizeTombstones(tombstones).forEach(t => {
    tombMap.set(t.id, new Date(t.deletedAt).getTime());
  });
  return (Array.isArray(items) ? items : []).filter(item => {
    const id = getId(item);
    if (!id) return false;
    const delTime = tombMap.get(id);
    if (delTime === undefined) return true;
    const itemTime = new Date(getTime(item) || 0).getTime();
    return itemTime > delTime;
  });
}

export function mergeTrips(existing, incoming, deletedTrips = []) {
  const map = new Map();
  (existing || []).forEach(t => {
    if (t && t.id) map.set(t.id, { ...t });
  });
  (incoming || []).forEach(t => {
    if (t && t.id) {
      const old = map.get(t.id);
      if (!old) {
        map.set(t.id, { ...t });
      } else {
        const oldTime = new Date(old.updatedAt || old.startDate || 0).getTime();
        const newTime = new Date(t.updatedAt || t.startDate || 0).getTime();
        if (newTime >= oldTime) {
          map.set(t.id, { ...old, ...t });
        }
      }
    }
  });
  return filterByTombstones(Array.from(map.values()), deletedTrips, t => t.id, t => t.updatedAt);
}

export function mergeReports(existing, incoming, deletedReports = []) {
  const map = new Map();
  (existing || []).forEach(r => {
    if (r && (r.tripId || r.id)) {
      const key = r.tripId || r.id;
      map.set(key, { ...r, id: key, tripId: key });
    }
  });
  (incoming || []).forEach(r => {
    if (r && (r.tripId || r.id)) {
      const key = r.tripId || r.id;
      const cleanR = { ...r, id: key, tripId: key };
      const old = map.get(key);
      if (!old) {
        map.set(key, cleanR);
      } else {
        const oldTime = new Date(old.updatedAt || 0).getTime();
        const newTime = new Date(cleanR.updatedAt || 0).getTime();
        if (newTime >= oldTime) {
          map.set(key, { ...old, ...cleanR });
        }
      }
    }
  });
  return filterByTombstones(Array.from(map.values()), deletedReports, r => r.tripId || r.id, r => r.updatedAt);
}

export function normalizeDB(raw) {
  const db = (raw && typeof raw === 'object')
    ? { ...raw }
    : { trips: [], reports: [], deletedTrips: [], deletedReports: [], lastUpdated: new Date().toISOString() };

  if (!Array.isArray(db.trips)) db.trips = [];
  if (!Array.isArray(db.reports)) db.reports = [];
  db.deletedTrips = normalizeTombstones(db.deletedTrips);
  db.deletedReports = normalizeTombstones(db.deletedReports);

  db.trips = filterByTombstones(db.trips, db.deletedTrips, t => t.id, t => t.updatedAt);
  db.reports = filterByTombstones(db.reports, db.deletedReports, r => r.tripId || r.id, r => r.updatedAt);

  const validTripIds = new Set(db.trips.map(t => t.id));
  db.reports = db.reports.filter(r => validTripIds.has(r.tripId || r.id));

  if (!db.lastUpdated) db.lastUpdated = new Date().toISOString();
  return db;
}

export function getTemplateDB() {
  const candidates = [
    path.join(process.cwd(), 'data', 'database.template.json'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', '..', 'data', 'database.template.json')
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return normalizeDB(parsed);
      }
    } catch {
      // ignora e tenta o próximo caminho
    }
  }
  return normalizeDB({
    trips: [],
    reports: [],
    deletedTrips: [],
    deletedReports: [],
    lastUpdated: new Date().toISOString()
  });
}

export function getSafeExt(originalName, originalType) {
  const dotIdx = String(originalName || '').lastIndexOf('.');
  const rawExt = dotIdx >= 0 ? String(originalName).slice(dotIdx).replace(/[^a-zA-Z0-9.]/g, '') : '';
  const mimeKey = String(originalType || '').split(';')[0].trim().toLowerCase();
  return rawExt || EXT_BY_MIME[mimeKey] || '';
}

export function getContentType(key, metaType) {
  if (metaType && metaType !== 'application/octet-stream') return metaType;
  const dotIdx = String(key || '').lastIndexOf('.');
  const ext = dotIdx >= 0 ? String(key).slice(dotIdx).toLowerCase() : '';
  return MIME_TYPES[ext] || metaType || 'application/octet-stream';
}
