/**
 * Agenda Vibra - Servidor Local para Intranet da Empresa
 * 100% puro Node.js sem dependências externas (sem necessidade de npm install).
 * Sistema de Persistência Imune a Commits do Git com Múltiplas Camadas de Redundância.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'database.json');
const DB_TEMPLATE_FILE = path.join(DATA_DIR, 'database.template.json');
const TRIPS_FILE = path.join(DATA_DIR, 'trips.json');
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const LOG_FILE = path.join(DATA_DIR, 'activity.log');
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const ASSETS_DIR = path.join(ROOT, 'assets');

// Garantir diretórios necessários
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Registro em log de auditoria permanente (texto legível e imutável)
function logActivity(action, details) {
  try {
    const now = new Date().toISOString();
    const strDetails = typeof details === 'object' ? JSON.stringify(details) : String(details);
    const line = `[${now}] [${action}] ${strDetails}\n`;
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (err) {
    console.error('[LOG ERROR]', err.message);
  }
}

// Mescla listas de tombstones ({ id, deletedAt }) mantendo o registro mais recente por id
function normalizeTombstones(list) {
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

function mergeTombstones(existing, incoming) {
  return normalizeTombstones([...(existing || []), ...(incoming || [])]);
}

function removeTombstone(list, id) {
  return (Array.isArray(list) ? list : []).filter(item => (typeof item === 'string' ? item : item && item.id) !== id);
}

function filterByTombstones(items, tombstones, getId, getTime) {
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

// Mescla listas de viagens com segurança (preserva existentes e atualiza as mais recentes por id)
function mergeTrips(existing, incoming, deletedTrips = []) {
  const map = new Map();
  (existing || []).forEach(t => {
    if (t && t.id) {
      map.set(t.id, { ...t });
    }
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

// Mescla listas de relatórios de forma segura (preserva relatórios existentes e atualiza os mais recentes)
function mergeReports(existing, incoming, deletedReports = []) {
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

// Ler viagens do arquivo dedicado trips.json
function readTripsFromFile() {
  try {
    if (fs.existsSync(TRIPS_FILE)) {
      const raw = fs.readFileSync(TRIPS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.trips)) return parsed.trips;
    }
  } catch (err) {
    console.error('[ERRO] Falha ao ler trips.json:', err.message);
  }
  return null;
}

// Ler viagens do último backup válido
function readLatestBackupTrips() {
  try {
    if (!fs.existsSync(BACKUPS_DIR)) return null;
    const files = fs.readdirSync(BACKUPS_DIR)
      .filter(f => f.startsWith('trips-') && f.endsWith('.json'))
      .sort()
      .reverse();
    for (const f of files) {
      try {
        const raw = fs.readFileSync(path.join(BACKUPS_DIR, f), 'utf8');
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : (parsed.trips || null);
        if (Array.isArray(list) && list.length > 0) {
          console.log(`[BACKUP] Viagens restauradas do backup: ${f} (${list.length} viagens)`);
          return list;
        }
      } catch (_) {}
    }
  } catch (err) {
    console.error('[ERRO] Falha ao verificar backups de viagens:', err.message);
  }
  return null;
}

// Escrita segura de arquivo (atômica via arquivo temporário + fallback para travas do Windows/OneDrive)
function writeFileSafe(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
      fs.writeFileSync(filePath, content, 'utf8');
    }
    return true;
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

// Salvar viagens em trips.json e gerar backup rotativo
function saveTripsWithBackup(tripsList) {
  try {
    const cleanList = Array.isArray(tripsList) ? tripsList : [];
    const payload = JSON.stringify(cleanList, null, 2);
    writeFileSafe(TRIPS_FILE, payload);

    if (cleanList.length > 0) {
      const now = new Date();
      const ts = now.toISOString().replace(/[:.]/g, '-');
      const backupFile = path.join(BACKUPS_DIR, `trips-${ts}.json`);
      writeFileSafe(backupFile, payload);

      try {
        const files = fs.readdirSync(BACKUPS_DIR)
          .filter(f => f.startsWith('trips-') && f.endsWith('.json'))
          .sort();
        while (files.length > 50) {
          const toDelete = files.shift();
          fs.unlinkSync(path.join(BACKUPS_DIR, toDelete));
        }
      } catch (_) {}
    }
    return true;
  } catch (err) {
    console.error('[ERRO] Falha ao gravar backup de viagens:', err.message);
    return false;
  }
}

// Ler relatórios do arquivo dedicado reports.json
function readReportsFromFile() {
  try {
    if (fs.existsSync(REPORTS_FILE)) {
      const raw = fs.readFileSync(REPORTS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.reports)) return parsed.reports;
    }
  } catch (err) {
    console.error('[ERRO] Falha ao ler reports.json:', err.message);
  }
  return null;
}

// Ler relatórios do último backup válido
function readLatestBackupReports() {
  try {
    if (!fs.existsSync(BACKUPS_DIR)) return null;
    const files = fs.readdirSync(BACKUPS_DIR)
      .filter(f => f.startsWith('reports-') && f.endsWith('.json'))
      .sort()
      .reverse();
    for (const f of files) {
      try {
        const raw = fs.readFileSync(path.join(BACKUPS_DIR, f), 'utf8');
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : (parsed.reports || null);
        if (Array.isArray(list) && list.length > 0) {
          console.log(`[BACKUP] Relatórios restaurados do backup: ${f} (${list.length} relatórios)`);
          return list;
        }
      } catch (_) {}
    }
  } catch (err) {
    console.error('[ERRO] Falha ao verificar backups de relatórios:', err.message);
  }
  return null;
}

// Salvar relatórios em reports.json e gerar backup rotativo
function saveReportsWithBackup(reportsList) {
  try {
    const cleanList = Array.isArray(reportsList) ? reportsList : [];
    const payload = JSON.stringify(cleanList, null, 2);
    writeFileSafe(REPORTS_FILE, payload);

    if (cleanList.length > 0) {
      const now = new Date();
      const ts = now.toISOString().replace(/[:.]/g, '-');
      const backupFile = path.join(BACKUPS_DIR, `reports-${ts}.json`);
      writeFileSafe(backupFile, payload);

      try {
        const files = fs.readdirSync(BACKUPS_DIR)
          .filter(f => f.startsWith('reports-') && f.endsWith('.json'))
          .sort();
        while (files.length > 50) {
          const toDelete = files.shift();
          fs.unlinkSync(path.join(BACKUPS_DIR, toDelete));
        }
      } catch (_) {}
    }
    return true;
  } catch (err) {
    console.error('[ERRO] Falha ao gravar backup de relatórios:', err.message);
    return false;
  }
}

// Garantir banco de dados JSON com recuperação automática e multi-camada
function readDB() {
  let db = null;
  let dbFileValid = false;
  // 1. Tentar ler DB_FILE principal
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        db = parsed;
        dbFileValid = true;
      }
    }
  } catch (err) {
    console.error('[ERRO] Falha ao ler database.json:', err.message);
  }

  const fromTripsFile = readTripsFromFile();
  const tripsFileValid = Array.isArray(fromTripsFile);
  const fromReportsFile = readReportsFromFile();
  const reportsFileValid = Array.isArray(fromReportsFile);

  // 2. Se DB_FILE não existir ou estiver corrompido (e trips.json também não existir), tenta template
  if (!dbFileValid && !tripsFileValid) {
    try {
      if (fs.existsSync(DB_TEMPLATE_FILE)) {
        const raw = fs.readFileSync(DB_TEMPLATE_FILE, 'utf8');
        db = JSON.parse(raw);
        console.log('[INIT] database.json inicializado a partir de database.template.json');
      }
    } catch (_) {}
  }

  if (!db || typeof db !== 'object') {
    db = { trips: [], reports: [], deletedTrips: [], deletedReports: [], lastUpdated: new Date().toISOString() };
  }
  if (!Array.isArray(db.trips)) db.trips = [];
  if (!Array.isArray(db.reports)) db.reports = [];
  db.deletedTrips = normalizeTombstones(db.deletedTrips);
  db.deletedReports = normalizeTombstones(db.deletedReports);

  // 3. Proteção e recuperação de VIAGENS (sem ressuscitar viagens excluídas)
  if (tripsFileValid && fromTripsFile.length > 0) {
    db.trips = mergeTrips(db.trips, fromTripsFile, db.deletedTrips);
  } else if (!dbFileValid && !tripsFileValid && db.trips.length === 0) {
    const fromBackupTrips = readLatestBackupTrips();
    if (fromBackupTrips && fromBackupTrips.length > 0) {
      db.trips = filterByTombstones(fromBackupTrips, db.deletedTrips, t => t.id, t => t.updatedAt);
      console.log(`[RECUPERAÇÃO] ${db.trips.length} viagens restauradas do backup`);
    }
  } else {
    db.trips = filterByTombstones(db.trips, db.deletedTrips, t => t.id, t => t.updatedAt);
  }

  // 4. Proteção e recuperação de RELATÓRIOS (sem ressuscitar relatórios excluídos)
  if (reportsFileValid && fromReportsFile.length > 0) {
    db.reports = mergeReports(db.reports, fromReportsFile, db.deletedReports);
  } else if (!dbFileValid && !reportsFileValid && db.reports.length === 0) {
    const fromBackup = readLatestBackupReports();
    if (fromBackup && fromBackup.length > 0) {
      db.reports = filterByTombstones(fromBackup, db.deletedReports, r => r.tripId || r.id, r => r.updatedAt);
      console.log(`[RECUPERAÇÃO] ${db.reports.length} relatórios restaurados do backup`);
    }
  } else {
    db.reports = filterByTombstones(db.reports, db.deletedReports, r => r.tripId || r.id, r => r.updatedAt);
  }

  // Remove relatórios órfãos se a viagem correspondente não existir
  if (Array.isArray(db.trips) && Array.isArray(db.reports)) {
    const validTripIds = new Set(db.trips.map(t => t.id));
    db.reports = db.reports.filter(r => validTripIds.has(r.tripId || r.id));
  }

  return db;
}

function writeDB(data) {
  try {
    data.lastUpdated = new Date().toISOString();
    const payload = JSON.stringify(data, null, 2);
    writeFileSafe(DB_FILE, payload);
    if (Array.isArray(data.trips)) {
      saveTripsWithBackup(data.trips);
    }
    if (Array.isArray(data.reports)) {
      saveReportsWithBackup(data.reports);
    }

    // Salvar backup consolidado periódico
    try {
      const now = new Date();
      const ts = now.toISOString().replace(/[:.]/g, '-');
      const backupFile = path.join(BACKUPS_DIR, `database-${ts}.json`);
      writeFileSafe(backupFile, payload);
      const files = fs.readdirSync(BACKUPS_DIR)
        .filter(f => f.startsWith('database-') && f.endsWith('.json'))
        .sort();
      while (files.length > 30) {
        fs.unlinkSync(path.join(BACKUPS_DIR, files.shift()));
      }
    } catch (_) {}

    return true;
  } catch (err) {
    console.error('[ERRO] Falha ao gravar database.json:', err.message);
    return false;
  }
}

// Inicializar e garantir persistência inicial em disco
const initialDB = readDB();
writeDB(initialDB);

const MIME_TYPES = {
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

const EXT_BY_MIME = {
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

function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > 50 * 1024 * 1024) { // 50MB max body limit for JSON
        settled = true;
        return reject(new Error('Payload too large'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) return resolve({});
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(body));
      } catch (e) {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJSON(res, status, data) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify(data));
}

function serveStatic(req, res, filePath, downloadName = null) {
  const safePath = path.normalize(filePath);
  if (!safePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end('Acesso proibido');
  }

  fs.stat(safePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Arquivo não encontrado');
    }

    const ext = path.extname(safePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400'
    };

    if (downloadName) {
      const asciiFallback = String(downloadName).replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      headers['Content-Disposition'] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
    } else {
      headers['Content-Disposition'] = 'inline';
    }

    const rangeHeader = req.headers && req.headers.range;
    if (rangeHeader && stats.size > 0 && req.method !== 'HEAD') {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(parseInt(match[2], 10), stats.size - 1) : stats.size - 1;
        if (!Number.isNaN(start) && !Number.isNaN(end) && start <= end && start < stats.size) {
          headers['Content-Range'] = `bytes ${start}-${end}/${stats.size}`;
          headers['Content-Length'] = (end - start) + 1;
          res.writeHead(206, headers);
          const stream = fs.createReadStream(safePath, { start, end });
          stream.on('error', () => {
            if (!res.writableEnded) res.end();
          });
          return stream.pipe(res);
        }
        res.writeHead(416, { 'Content-Range': `bytes */${stats.size}`, 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }
    }

    headers['Content-Length'] = stats.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      return res.end();
    }
    const stream = fs.createReadStream(safePath);
    stream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
  // CORS Preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400'
    });
    return res.end();
  }

  let reqUrl;
  try {
    reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    return sendJSON(res, 400, { success: false, error: 'URL inválida.' });
  }
  const pathname = safeDecode(reqUrl.pathname);

  // ===================== API ENDPOINTS =====================
  // 0. Informações de rede e links de acesso da equipe
  if (req.method === 'GET' && pathname === '/api/info') {
    const hostname = os.hostname();
    const ips = getNetworkAddresses();
    return sendJSON(res, 200, {
      hostname,
      port: PORT,
      ips,
      links: {
        byHostname: `http://${hostname}:${PORT}`,
        byIp: ips.length > 0 ? `http://${ips[0].ip}:${PORT}` : `http://localhost:${PORT}`
      }
    });
  }

  // 1. Obter todos os dados (viagens e relatórios)
  if (req.method === 'GET' && pathname === '/api/data') {
    const db = readDB();
    return sendJSON(res, 200, db);
  }

  // 2a. Salvar viagem individual com segurança e backup imediato
  if (req.method === 'POST' && pathname === '/api/trip') {
    try {
      const trip = await parseBody(req);
      if (!trip || !trip.id || !trip.title) {
        return sendJSON(res, 400, { success: false, error: 'Dados da viagem incompletos (id e título são obrigatórios).' });
      }
      if (!trip.updatedAt) {
        trip.updatedAt = new Date().toISOString();
      }

      const db = readDB();
      db.deletedTrips = removeTombstone(db.deletedTrips, trip.id);
      db.trips = mergeTrips(db.trips || [], [trip], db.deletedTrips);

      // Ajustar mês do relatório vinculado se a data da viagem mudou
      if (trip.startDate && Array.isArray(db.reports)) {
        db.reports = db.reports.map(r => {
          const tid = r.tripId || r.id;
          if (tid === trip.id) {
            return { ...r, month: trip.startDate.slice(0, 7) };
          }
          return r;
        });
      }

      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar viagem no disco do servidor.' });
      }

      logActivity('SALVAR_VIAGEM', { id: trip.id, title: trip.title, owner: trip.owner, startDate: trip.startDate, endDate: trip.endDate });
      return sendJSON(res, 200, { success: true, trip, count: db.trips.length, lastUpdated: db.lastUpdated });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 2b. Excluir viagem individualmente (com tombstone persistente)
  if (req.method === 'DELETE' && pathname.startsWith('/api/trip/')) {
    try {
      const targetId = safeDecode(pathname.replace('/api/trip/', '')).trim();
      if (!targetId) {
        return sendJSON(res, 400, { success: false, error: 'ID da viagem obrigatório.' });
      }
      const db = readDB();
      const initialCount = db.trips.length;
      const nowIso = new Date().toISOString();
      db.trips = (db.trips || []).filter(t => t.id !== targetId);
      // Remove também o relatório vinculado se existir e registra tombstones
      db.reports = (db.reports || []).filter(r => r.tripId !== targetId && r.id !== targetId);
      db.deletedTrips = mergeTombstones(db.deletedTrips, [{ id: targetId, deletedAt: nowIso }]);
      db.deletedReports = mergeTombstones(db.deletedReports, [{ id: targetId, deletedAt: nowIso }]);
      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar exclusão no disco do servidor.' });
      }

      logActivity('EXCLUIR_VIAGEM', { id: targetId, removed: initialCount !== db.trips.length });
      return sendJSON(res, 200, { success: true, count: db.trips.length, lastUpdated: db.lastUpdated, deletedTrips: db.deletedTrips });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 2c. Salvar/mesclar lista completa de viagens
  if (req.method === 'POST' && pathname === '/api/trips') {
    try {
      const body = await parseBody(req);
      const incoming = Array.isArray(body) ? body : (body.trips || []);
      const incomingDeleted = Array.isArray(body && body.deletedTrips) ? body.deletedTrips : [];
      const db = readDB();
      if (incomingDeleted.length > 0) {
        db.deletedTrips = mergeTombstones(db.deletedTrips, incomingDeleted);
      }
      db.trips = mergeTrips(db.trips || [], incoming, db.deletedTrips);

      // Ajustar mês dos relatórios se a data da viagem mudou
      const tripMap = new Map(db.trips.map(t => [t.id, t]));
      if (Array.isArray(db.reports)) {
        db.reports = db.reports.map(r => {
          const tid = r.tripId || r.id;
          const t = tripMap.get(tid);
          if (t && t.startDate) {
            r.month = t.startDate.slice(0, 7);
          }
          return r;
        });
      }

      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar viagens no disco do servidor.' });
      }
      logActivity('SINCRONIZAR_VIAGENS', { total: db.trips.length, incomingCount: incoming.length });
      return sendJSON(res, 200, { success: true, count: db.trips.length, lastUpdated: db.lastUpdated });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 2d. SUBSTITUIR completamente a lista de viagens (usado após exclusão para garantir persistência)
  if (req.method === 'PUT' && pathname === '/api/trips/replace') {
    try {
      const body = await parseBody(req);
      const incoming = Array.isArray(body) ? body : (body.trips || []);
      const incomingDeleted = Array.isArray(body && body.deletedTrips) ? body.deletedTrips : [];
      const db = readDB();
      const nowIso = new Date().toISOString();

      const validIncoming = incoming.filter(t => t && t.id && t.title);
      const incomingIds = new Set(validIncoming.map(t => t.id));
      const removedFromDb = (db.trips || [])
        .filter(t => t && t.id && !incomingIds.has(t.id))
        .map(t => ({ id: t.id, deletedAt: nowIso }));

      db.deletedTrips = mergeTombstones(db.deletedTrips, [...incomingDeleted, ...removedFromDb]);
      // Substituição completa — NÃO faz merge, respeita exclusões do cliente
      db.trips = filterByTombstones(validIncoming, db.deletedTrips, t => t.id, t => t.updatedAt);

      // Remove relatórios órfãos cujas viagens foram excluídas
      const validIds = new Set(db.trips.map(t => t.id));
      db.reports = (db.reports || []).filter(r => validIds.has(r.tripId || r.id));

      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar lista de viagens no disco do servidor.' });
      }
      logActivity('SUBSTITUIR_VIAGENS', { total: db.trips.length });
      return sendJSON(res, 200, { success: true, count: db.trips.length, lastUpdated: db.lastUpdated, deletedTrips: db.deletedTrips });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 3a. Obter todos os relatórios
  if (req.method === 'GET' && pathname === '/api/reports') {
    const db = readDB();
    return sendJSON(res, 200, { success: true, reports: db.reports || [] });
  }

  // 3b. Salvar relatório individual com backup imediato
  if (req.method === 'POST' && pathname === '/api/report') {
    try {
      const rep = await parseBody(req);
      if (!rep || (!rep.tripId && !rep.id)) {
        return sendJSON(res, 400, { success: false, error: 'tripId obrigatório' });
      }
      const tripId = rep.tripId || rep.id;
      const attachedTrip = rep.trip && rep.trip.id === tripId && rep.trip.title ? rep.trip : null;
      delete rep.trip;
      rep.id = tripId;
      rep.tripId = tripId;
      if (!rep.updatedAt) rep.updatedAt = new Date().toISOString();

      const db = readDB();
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
        rep.month = rep.updatedAt ? rep.updatedAt.slice(0, 7) : new Date().toISOString().slice(0, 7);
      }

      db.reports = mergeReports(db.reports || [], [rep], db.deletedReports);
      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar relatório no disco do servidor.' });
      }

      logActivity('SALVAR_RELATORIO', { tripId, author: rep.author, month: rep.month, hasPhotos: (rep.photos || []).length, hasAttachments: (rep.attachments || []).length });
      return sendJSON(res, 200, { success: true, report: rep, count: db.reports.length, lastUpdated: db.lastUpdated });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 3c. Excluir relatório individualmente
  if (req.method === 'DELETE' && pathname.startsWith('/api/report/')) {
    try {
      const targetId = safeDecode(pathname.replace('/api/report/', '')).trim();
      const db = readDB();
      const nowIso = new Date().toISOString();
      db.reports = (db.reports || []).filter(r => r.tripId !== targetId && r.id !== targetId);
      db.deletedReports = mergeTombstones(db.deletedReports, [{ id: targetId, deletedAt: nowIso }]);
      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar exclusão de relatório no servidor.' });
      }

      logActivity('EXCLUIR_RELATORIO', { tripId: targetId });
      return sendJSON(res, 200, { success: true, count: db.reports.length, lastUpdated: db.lastUpdated });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 3d. Salvar / mesclar lista de relatórios
  if (req.method === 'POST' && pathname === '/api/reports') {
    try {
      const body = await parseBody(req);
      const rawReports = Array.isArray(body) ? body : (body.reports || []);
      const incomingDeletedReports = Array.isArray(body && body.deletedReports) ? body.deletedReports : [];
      const db = readDB();
      if (incomingDeletedReports.length > 0) {
        db.deletedReports = mergeTombstones(db.deletedReports, incomingDeletedReports);
      }
      const tripMap = new Map((db.trips || []).map(t => [t.id, t]));
      const cleanIncoming = rawReports
        .filter(r => {
          const tid = r.tripId || r.id;
          return tripMap.has(tid);
        })
        .map(r => {
          const tid = r.tripId || r.id;
          const t = tripMap.get(tid);
          if (t && t.startDate) {
            r.month = t.startDate.slice(0, 7);
          } else if (!r.month) {
            r.month = r.updatedAt ? r.updatedAt.slice(0, 7) : new Date().toISOString().slice(0, 7);
          }
          return { ...r, id: tid, tripId: tid };
        });

      db.reports = mergeReports(db.reports || [], cleanIncoming, db.deletedReports);
      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar relatórios no disco do servidor.' });
      }

      logActivity('SINCRONIZAR_RELATORIOS', { total: db.reports.length, incomingCount: cleanIncoming.length });
      return sendJSON(res, 200, { success: true, count: db.reports.length, lastUpdated: db.lastUpdated });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 4. Sincronização completa (trips + reports + tombstones com mesclagem inteligente)
  if (req.method === 'POST' && pathname === '/api/sync') {
    try {
      const body = await parseBody(req);
      const db = readDB();
      if (Array.isArray(body.deletedTrips) && body.deletedTrips.length > 0) {
        db.deletedTrips = mergeTombstones(db.deletedTrips, body.deletedTrips);
      }
      if (Array.isArray(body.deletedReports) && body.deletedReports.length > 0) {
        db.deletedReports = mergeTombstones(db.deletedReports, body.deletedReports);
      }
      if (Array.isArray(body.trips) && body.trips.length > 0) {
        db.trips = mergeTrips(db.trips || [], body.trips, db.deletedTrips);
      } else {
        db.trips = filterByTombstones(db.trips || [], db.deletedTrips, t => t.id, t => t.updatedAt);
      }
      if (Array.isArray(body.reports) && body.reports.length > 0) {
        const tripMap = new Map((db.trips || []).map(t => [t.id, t]));
        const formatted = body.reports
          .filter(r => tripMap.has(r.tripId || r.id))
          .map(r => {
            const tid = r.tripId || r.id;
            const t = tripMap.get(tid);
            if (t && t.startDate) {
              r.month = t.startDate.slice(0, 7);
            } else if (!r.month) {
              r.month = r.updatedAt ? r.updatedAt.slice(0, 7) : new Date().toISOString().slice(0, 7);
            }
            return { ...r, id: tid, tripId: tid };
          });
        db.reports = mergeReports(db.reports || [], formatted, db.deletedReports);
      } else {
        const validIds = new Set((db.trips || []).map(t => t.id));
        db.reports = filterByTombstones((db.reports || []).filter(r => validIds.has(r.tripId || r.id)), db.deletedReports, r => r.tripId || r.id, r => r.updatedAt);
      }
      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao sincronizar dados no disco do servidor.' });
      }
      return sendJSON(res, 200, { success: true, db });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 5. Exportar backup consolidado completo para download
  if (req.method === 'GET' && pathname === '/api/backup/export') {
    const db = readDB();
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
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache'
    });
    return res.end(JSON.stringify(exportData, null, 2));
  }

  // 6. Restaurar dados a partir de arquivo de backup JSON
  if (req.method === 'POST' && pathname === '/api/backup/import') {
    try {
      const body = await parseBody(req);
      const incomingTrips = Array.isArray(body.trips) ? body.trips : [];
      const incomingReports = Array.isArray(body.reports) ? body.reports : [];

      if (incomingTrips.length === 0 && incomingReports.length === 0) {
        return sendJSON(res, 400, { success: false, error: 'O arquivo de backup não contém viagens ou relatórios válidos.' });
      }

      const db = readDB();
      const importedTripIds = new Set(incomingTrips.map(t => t && t.id).filter(Boolean));
      const importedReportIds = new Set(incomingReports.map(r => r && (r.tripId || r.id)).filter(Boolean));
      db.deletedTrips = (db.deletedTrips || []).filter(d => !importedTripIds.has(d.id));
      db.deletedReports = (db.deletedReports || []).filter(d => !importedReportIds.has(d.id));
      db.trips = mergeTrips(db.trips || [], incomingTrips, db.deletedTrips);
      db.reports = mergeReports(db.reports || [], incomingReports, db.deletedReports);
      if (!writeDB(db)) {
        return sendJSON(res, 500, { success: false, error: 'Falha ao gravar backup restaurado no disco.' });
      }

      logActivity('RESTAURAR_BACKUP', {
        viagensImportadas: incomingTrips.length,
        relatoriosImportados: incomingReports.length,
        totalViagens: db.trips.length,
        totalRelatorios: db.reports.length
      });

      return sendJSON(res, 200, {
        success: true,
        message: 'Backup restaurado com sucesso!',
        tripsCount: db.trips.length,
        reportsCount: db.reports.length
      });
    } catch (e) {
      return sendJSON(res, 500, { success: false, error: e.message });
    }
  }

  // 7. Estatísticas de saúde do armazenamento e backups
  if (req.method === 'GET' && pathname === '/api/stats') {
    const db = readDB();
    let backupCount = 0;
    try {
      if (fs.existsSync(BACKUPS_DIR)) {
        backupCount = fs.readdirSync(BACKUPS_DIR).filter(f => f.endsWith('.json')).length;
      }
    } catch (_) {}

    return sendJSON(res, 200, {
      success: true,
      trips: db.trips.length,
      reports: db.reports.length,
      backups: backupCount,
      lastUpdated: db.lastUpdated
    });
  }

  // 8. Upload de fotos e arquivos anexados organizados por mês
  if (req.method === 'POST' && pathname === '/api/upload') {
    const originalName = reqUrl.searchParams.get('name') || 'arquivo';
    const originalType = reqUrl.searchParams.get('type') || 'application/octet-stream';
    const requestedId = String(reqUrl.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    let month = reqUrl.searchParams.get('month'); // formato esperado: YYYY-MM
    if (!month || !/^\d{4}-\d{2}$/.test(month)) {
      const now = new Date();
      month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    // Cria a pasta do mês dentro de uploads se não existir
    const monthDir = path.join(UPLOADS_DIR, month);
    if (!fs.existsSync(monthDir)) {
      fs.mkdirSync(monthDir, { recursive: true });
    }

    const rawExt = path.extname(originalName).replace(/[^a-zA-Z0-9.]/g, '');
    const mimeKey = String(originalType || '').split(';')[0].trim().toLowerCase();
    const ext = rawExt || EXT_BY_MIME[mimeKey] || '';
    const fileId = requestedId || ('file_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
    const safeName = fileId + ext;
    const destPath = path.join(monthDir, safeName);

    const fileStream = fs.createWriteStream(destPath);
    let aborted = false;
    let uploadEnded = false;
    const cleanupIncomplete = () => {
      try { fileStream.destroy(); } catch (_) {}
      try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
    };

    req.on('end', () => {
      uploadEnded = true;
    });
    req.on('aborted', () => {
      aborted = true;
      cleanupIncomplete();
    });
    req.on('close', () => {
      if (!uploadEnded && !req.complete && !aborted && !res.headersSent) {
        aborted = true;
        cleanupIncomplete();
      }
    });
    req.on('error', err => {
      aborted = true;
      cleanupIncomplete();
      if (!res.headersSent) {
        sendJSON(res, 500, { success: false, error: err.message });
      }
    });

    req.pipe(fileStream);

    fileStream.on('finish', () => {
      if (aborted) return;
      try {
        const stats = fs.statSync(destPath);
        return sendJSON(res, 200, {
          id: fileId,
          name: originalName,
          type: originalType,
          size: stats.size,
          month: month,
          url: `/uploads/${month}/${safeName}`
        });
      } catch (err) {
        return sendJSON(res, 500, { success: false, error: err.message });
      }
    });

    fileStream.on('error', err => {
      cleanupIncomplete();
      if (!res.headersSent) {
        return sendJSON(res, 500, { success: false, error: err.message });
      }
    });
    return;
  }

  // 9. Excluir anexo (suporta busca no mês ou raiz de uploads)
  if (req.method === 'DELETE' && pathname.startsWith('/api/upload/')) {
    const rawTarget = safeDecode(pathname.replace('/api/upload/', '')).replace(/^[/\\]+/, '');
    const directPath = path.normalize(path.join(UPLOADS_DIR, rawTarget));
    if (directPath.startsWith(UPLOADS_DIR) && fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
      try { fs.unlinkSync(directPath); } catch (_) {}
      return sendJSON(res, 200, { success: true });
    }

    const baseTarget = path.basename(rawTarget);
    const findAndDelete = (dir) => {
      if (!fs.existsSync(dir)) return false;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (findAndDelete(full)) return true;
        } else if (entry.isFile()) {
          if (entry.name === baseTarget || entry.name.startsWith(baseTarget + '.')) {
            try { fs.unlinkSync(full); } catch (_) {}
            return true;
          }
        }
      }
      return false;
    };

    findAndDelete(UPLOADS_DIR);
    return sendJSON(res, 200, { success: true });
  }

  // ===================== ARQUIVOS ESTÁTICOS =====================
  // Pasta de uploads (suporta subpastas de mês ex: /uploads/2026-11/foto.png e raiz)
  if (pathname.startsWith('/uploads/')) {
    const relPath = pathname.replace('/uploads/', '');
    const cleanPath = path.normalize(path.join(UPLOADS_DIR, relPath));
    if (!cleanPath.startsWith(UPLOADS_DIR)) {
      res.writeHead(403);
      return res.end('Acesso proibido');
    }
    const downloadName = reqUrl.searchParams.get('filename');
    // 1. Caminho exato
    if (fs.existsSync(cleanPath) && fs.statSync(cleanPath).isFile()) {
      return serveStatic(req, res, cleanPath, downloadName);
    }
    // 2. Fallback: buscar o mesmo nome de arquivo na raiz de uploads
    const baseName = path.basename(relPath);
    const fallbackPath = path.join(UPLOADS_DIR, baseName);
    if (fs.existsSync(fallbackPath) && fs.statSync(fallbackPath).isFile()) {
      return serveStatic(req, res, fallbackPath, downloadName);
    }
    // 3. Fallback profundo: buscar em todas as subpastas por nome exato ou prefixo de id
    const baseId = baseName.split('.')[0]; // ex: file_1792764877428_r3l43s
    const findFile = (dir) => {
      if (!fs.existsSync(dir)) return null;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const found = findFile(full);
          if (found) return found;
        } else if (entry.isFile()) {
          if (entry.name === baseName || (baseId && (entry.name.startsWith(baseId + '.') || entry.name === baseId))) {
            return full;
          }
        }
      }
      return null;
    };
    const deepFound = findFile(UPLOADS_DIR);
    return serveStatic(req, res, deepFound || fallbackPath, downloadName);
  }

  // Pasta de assets
  if (pathname.startsWith('/assets/')) {
    const sub = pathname.replace('/assets/', '');
    return serveStatic(req, res, path.join(ASSETS_DIR, sub));
  }

  // Página principal
  if (pathname === '/' || pathname === '/index.html') {
    return serveStatic(req, res, path.join(ROOT, 'index.html'));
  }

  // Outros arquivos na raiz
  const directPath = path.join(ROOT, pathname);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
    return serveStatic(req, res, directPath);
  }

  // Rota padrão -> index.html
  return serveStatic(req, res, path.join(ROOT, 'index.html'));
  } catch (fatalErr) {
    console.error('[HTTP ERROR]', fatalErr);
    if (!res.headersSent && !res.writableEnded) {
      sendJSON(res, 500, { success: false, error: 'Erro interno do servidor.' });
    }
  }
});

const ERR_LOG_FILE = path.join(DATA_DIR, 'server.err.log');
function logServerError(kind, err) {
  try {
    const msg = `[${new Date().toISOString()}] [${kind}] ${err && err.stack ? err.stack : err}\n`;
    fs.appendFileSync(ERR_LOG_FILE, msg, 'utf8');
  } catch (_) {}
}
process.on('uncaughtException', err => {
  console.error('[uncaughtException]', err);
  logServerError('uncaughtException', err);
});
process.on('unhandledRejection', reason => {
  console.error('[unhandledRejection]', reason);
  logServerError('unhandledRejection', reason);
});

// Encontrar endereços IP da máquina
function getNetworkAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push({ iface: name, ip: net.address });
      }
    }
  }
  return addresses;
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`\n[AVISO] A porta ${PORT} já está em uso!`);
    console.log('O servidor Agenda Vibra já está rodando em segundo plano.');
    console.log(`Acesse normalmente pelo navegador: http://localhost:${PORT}\n`);
    process.exit(0);
  } else {
    console.error('\n[ERRO no servidor]:', err.message);
    process.exit(1);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const hostname = os.hostname();
  const ips = getNetworkAddresses();

  console.log('\n===============================================================');
  console.log('   AGENDA VIBRA - SERVIDOR LOCAL ATIVO COM SUCESSO!   ');
  console.log('===============================================================');
  console.log(' [1] Para acessar neste computador:');
  console.log(`     -> http://localhost:${PORT}`);
  console.log('\n [2] Para toda a equipe acessar na rede Vibra:');
  ips.forEach(i => {
    console.log(`     -> http://${i.ip}:${PORT}  (${i.iface})`);
  });
  console.log(`     -> http://${hostname}:${PORT}  (Nome do Computador)`);
  console.log('\n [3] Armazenamento com Redundância Ativa (Imune a Commits):');
  console.log(`     - Base principal: ${DB_FILE}`);
  console.log(`     - Viagens dedicadas: ${TRIPS_FILE}`);
  console.log(`     - Relatórios dedicados: ${REPORTS_FILE}`);
  console.log(`     - Backups automáticos: ${BACKUPS_DIR}`);
  console.log(`     - Histórico de auditoria: ${LOG_FILE}`);
  console.log(`     - Fotos e anexos: ${UPLOADS_DIR}`);
  console.log('===============================================================');
  console.log(' Mantenha esta janela aberta para o servidor continuar rodando.');
  console.log(' Pressione Ctrl + C para encerrar.\n');
});
