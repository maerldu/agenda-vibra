const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

if (fs.existsSync(DIST)) {
  fs.rmSync(DIST, { recursive: true, force: true });
}
fs.mkdirSync(DIST, { recursive: true });

// Publica apenas os arquivos estáticos do site (nunca expõe server.js, data/ ou scripts internos)
const indexSrc = path.join(ROOT, 'index.html');
if (!fs.existsSync(indexSrc)) {
  throw new Error('index.html não encontrado na raiz do projeto.');
}
fs.copyFileSync(indexSrc, path.join(DIST, 'index.html'));

const assetsSrc = path.join(ROOT, 'assets');
if (fs.existsSync(assetsSrc)) {
  copyRecursive(assetsSrc, path.join(DIST, 'assets'));
}

const assetCount = fs.existsSync(path.join(DIST, 'assets'))
  ? fs.readdirSync(path.join(DIST, 'assets')).length
  : 0;

console.log(`[build-netlify] Publicado em dist/: index.html + ${assetCount} arquivo(s) em assets/.`);
