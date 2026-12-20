const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const https = require('node:https');
const { spawn } = require('node:child_process');

// Keep the data directory stable so the Windows installer and the app use the exact same Java path.
app.setName('LedaxClient');
const ROOT = app.getPath('userData');
const JAVA_DIR = path.join(ROOT, 'runtime');
const DATA_FILE = path.join(ROOT, 'settings.json');
let win;
let preparedLaunch = null;

function ensureDirs() { fs.mkdirSync(ROOT, { recursive: true }); fs.mkdirSync(JAVA_DIR, { recursive: true }); }
function readData() {
  ensureDirs();
  const defaultGameDir = path.join(app.getPath('appData'), '.minecraft');
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const oldDefault = path.join(ROOT, 'minecraft');
    const savedDir = data.gameDir && path.resolve(data.gameDir) !== path.resolve(oldDefault) ? data.gameDir : defaultGameDir;
    return { nickname: 'Player', version: 'release', ram: 4, gameDir: defaultGameDir, theme: 'purple', avatar: 'L', ...data, gameDir: savedDir };
  } catch { return { nickname: 'Player', version: 'release', ram: 4, gameDir: defaultGameDir, theme: 'purple', avatar: 'L' }; }
}
function writeData(data) {
  ensureDirs();
  const temp = DATA_FILE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), 'utf8');
  try { fs.renameSync(temp, DATA_FILE); }
  catch (e) { try { fs.rmSync(DATA_FILE, { force: true }); } catch {} fs.renameSync(temp, DATA_FILE); }
  return data;
}
function requestJson(url, redirects = 0, retriedHost = false) {
  return new Promise((resolve, reject) => {
    if (redirects > 10) return reject(new Error('Слишком много перенаправлений при запросе сервера Minecraft.'));
    const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 LedaxClient/1.0', 'Accept': 'application/json, text/plain, */*', 'Cache-Control': 'no-cache' };
    const req = https.get(url, { headers }, res => {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) { res.resume(); return resolve(requestJson(new URL(res.headers.location, url).toString(), redirects + 1, retriedHost)); }
      let raw = ''; res.setEncoding('utf8'); res.on('data', d => raw += d); res.on('end', () => {
        if (res.statusCode !== 200) {
          const parsedUrl = new URL(url);
          const alternateHost = parsedUrl.hostname === 'piston-meta.mojang.com' ? 'launchermeta.mojang.com' : parsedUrl.hostname === 'launchermeta.mojang.com' ? 'piston-meta.mojang.com' : null;
          if (!retriedHost && alternateHost) {
            parsedUrl.hostname = alternateHost;
            return resolve(requestJson(parsedUrl.toString(), redirects, true));
          }
          const detail = raw.replace(/\s+/g, ' ').slice(0, 220);
          return reject(new Error(`Сервер Minecraft ${res.statusCode} (${parsedUrl.hostname})${detail ? ': ' + detail : ''}. Проверь дату и время Windows, VPN/прокси и доступ к серверам Mojang.`));
        }
        try { resolve(JSON.parse(raw)); } catch(e) { reject(new Error('Сервер Minecraft вернул некорректный JSON: ' + e.message)); }
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error('Истекло время ожидания ответа сервера Minecraft (20 секунд).')));
    req.on('error', reject);
  });
}

function requestJsonWithHeaders(urlString, headers = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('Слишком много перенаправлений API.'));
    let parsed; try { parsed = new URL(urlString); } catch { return reject(new Error('Некорректный URL API.')); }
    if (parsed.protocol !== 'https:') return reject(new Error('API разрешён только через HTTPS.'));
    const req = https.get(parsed, { headers: { 'User-Agent': 'LedaxClient/1.0 (Minecraft launcher)', 'Accept': 'application/json', ...headers } }, res => {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
        res.resume(); return resolve(requestJsonWithHeaders(new URL(res.headers.location, parsed).toString(), headers, redirects + 1));
      }
      let raw=''; res.setEncoding('utf8'); res.on('data', d => raw += d); res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let detail=''; try { detail=JSON.parse(raw).message || JSON.parse(raw).error || ''; } catch {}
          return reject(new Error(`API вернул HTTP ${res.statusCode}${detail ? ': '+detail : ''}.`));
        }
        try { resolve(JSON.parse(raw)); } catch { reject(new Error('API вернул некорректный JSON.')); }
      });
    });
    req.setTimeout(18000, () => req.destroy(new Error('Истекло время ожидания ответа каталога.')));
    req.on('error', reject);
  });
}
function catalogFolder(type, gameDir) {
  const names = { mods:'mods', packs:'resourcepacks', shaders:'shaderpacks', maps:'saves', datapacks:'datapacks' };
  if (!names[type]) throw new Error('Неизвестный тип дополнения.');
  return path.join(gameDir, names[type]);
}
function safeFileName(name) {
  const clean = String(name || 'download.bin').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\.+$/,'').slice(0,140);
  return clean || 'download.bin';
}
function modrinthType(type) { return ({mods:'mod',packs:'resourcepack',shaders:'shader',maps:'world',datapacks:'datapack'})[type] || 'mod'; }
function curseForgeClass(type) { return ({mods:6,packs:12,maps:17,shaders:6552,datapacks:6945})[type] || 6; }

function download(url, destination, onProgress, label = 'файл') {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { fs.rmSync(destination, { force: true }); } catch {}
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const get = (urlString, redirects = 0) => {
      if (redirects > 10) return fail(new Error(`Слишком много перенаправлений при скачивании ${label}.`));
      let parsed;
      try { parsed = new URL(urlString); } catch { return fail(new Error(`Неверная ссылка для скачивания ${label}.`)); }
      if (parsed.protocol !== 'https:') return fail(new Error(`Скачивание ${label} разрешено только через HTTPS.`));
      const req = https.get(parsed, { headers: { 'User-Agent': 'LedaxClient/1.0', 'Accept': 'application/octet-stream' } }, res => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          const next = new URL(res.headers.location, parsed).toString();
          res.resume();
          return get(next, redirects + 1);
        }
        if (res.statusCode !== 200) {
          const status = res.statusCode;
          res.resume();
          return fail(new Error(`Сервер загрузки вернул HTTP ${status} для ${label}. Проверь интернет и попробуй ещё раз.`));
        }
        const total = Number(res.headers['content-length'] || 0);
        let received = 0;
        const out = fs.createWriteStream(destination);
        res.on('data', chunk => {
          received += chunk.length;
          if (onProgress && total > 0) onProgress(Math.min(99, Math.round(received / total * 100)));
        });
        res.on('error', fail);
        res.on('aborted', () => fail(new Error(`Загрузка ${label} была прервана сервером.`)));
        out.on('error', fail);
        out.on('finish', () => {
          if (settled) return;
          out.close(() => {
            settled = true;
            resolve();
          });
        });
        res.pipe(out);
      });
      req.setTimeout(90000, () => req.destroy(new Error(`Сервер не передавал данные 90 секунд при скачивании ${label}. Проверь интернет, VPN или брандмауэр и повтори попытку.`)));
      req.on('error', fail);
    };
    get(url);
  });
}
function javaExe() {
  const executable = process.platform === 'win32' ? 'java.exe' : 'java';
  const found = findFile(JAVA_DIR, executable);
  if (!found) return null;
  // Reject unrelated files named java; the runtime executable must be in bin/.
  return path.basename(path.dirname(found)).toLowerCase() === 'bin' ? found : null;
}
function findFile(dir, suffix) {
  // Compare path segments, not a slash-sensitive string suffix: on Windows
  // Node returns paths containing backslashes (\), while suffix is POSIX.
  if (!fs.existsSync(dir)) return null;
  const wanted = suffix.replace(/\\/g, '/').toLowerCase();
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const nested = findFile(full, suffix);
      if (nested) return nested;
    } else if (ent.isFile()) {
      const rel = path.relative(dir, full).split(path.sep).join('/').toLowerCase();
      if (rel === wanted || (wanted.includes('/') && rel.endsWith('/' + wanted))) return full;
      if (!wanted.includes('/') && ent.name.toLowerCase() === wanted) return full;
    }
  }
  return null;
}
function createWindow() {
  win = new BrowserWindow({
    width: 1536, height: 980, minWidth: 1100, minHeight: 720,
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    backgroundColor: '#070711', title: 'Ledax Client',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
}
app.whenReady().then(() => { ensureDirs(); createWindow(); app.on('activate', () => { if (BrowserWindow.getAllWindows().length===0) createWindow(); }); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

ipcMain.on('window:minimize', () => { if (win) win.minimize(); });
ipcMain.on('window:close', () => { if (win) win.close(); });
ipcMain.on('window:toggle-maximize', () => { if (!win) return; if (win.isMaximized()) win.unmaximize(); else win.maximize(); });
ipcMain.handle('app:info', () => ({ platform: process.platform, root: ROOT, javaPath: javaExe(), settings: readData() }));
ipcMain.handle('settings:save', (_e, data) => writeData(data));
ipcMain.handle('dialog:folder', async () => {
  const result = await dialog.showOpenDialog(win, { properties:['openDirectory','createDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('open:path', async (_e, p) => {
  const target = path.resolve(p || ROOT);
  fs.mkdirSync(target, { recursive: true });
  const error = await shell.openPath(target);
  if (error) throw new Error('Не удалось открыть папку: ' + error + '\nПуть: ' + target);
  return target;
});
ipcMain.handle('open:url', async (_e, url) => { if (/^https:\/\/(www\.)?(minecraft\.net|help\.minecraft\.net|github\.com|minecraftskins\.com|ledaxclient\.com|modrinth\.com|curseforge\.com|t\.me|vk\.ru|www\.tiktok\.com)\//i.test(url)) await shell.openExternal(url); });
ipcMain.handle('dialog:image', async () => {
  const result = await dialog.showOpenDialog(win, { properties:['openFile'], filters:[{name:'Изображения',extensions:['png','jpg','jpeg','webp','gif']}] });
  if (result.canceled || !result.filePaths[0]) return null;
  const file = result.filePaths[0];
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png';
  return { path:file, dataUrl:'data:'+mime+';base64,'+fs.readFileSync(file).toString('base64') };
});
ipcMain.handle('window:fullscreen', () => { if (!win) return false; win.setFullScreen(!win.isFullScreen()); return win.isFullScreen(); });
ipcMain.handle('open:website', async () => { await shell.openExternal('https://LedaxClient.com'); });
function compareMcVersions(a, b) {
  const pa=String(a).split('.').map(x=>parseInt(x,10)||0), pb=String(b).split('.').map(x=>parseInt(x,10)||0);
  for(let i=0;i<Math.max(pa.length,pb.length);i++){const d=(pa[i]||0)-(pb[i]||0);if(d)return d;}return 0;
}
ipcMain.handle('versions:list', async () => {
  const manifest = await requestJson('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json');
  return { latest: manifest.latest, versions: manifest.versions.filter(v => v.type === 'release' && compareMcVersions(v.id, '1.7.3') >= 0).map(v => ({id:v.id,type:v.type,time:v.releaseTime})) };
});
ipcMain.handle('java:install', async (event) => {
  const sendProgress = (percent, text) => {
    try { if (!event.sender.isDestroyed()) event.sender.send('java:progress', { percent, text }); } catch {}
  };
  try {
    ensureDirs();
    const existing = javaExe();
    if (existing) {
      // Verify the runtime actually starts before reporting success.
      await new Promise((resolve, reject) => {
        const child = spawn(existing, ['-version'], { windowsHide: true });
        let output = '';
        child.stderr.on('data', d => output += d.toString());
        child.stdout.on('data', d => output += d.toString());
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(output || `Java завершилась с кодом ${code}`)));
      });
      return { ok: true, path: existing, message: 'Java уже установлена и успешно проверена.' };
    }

    const osMap = { win32: 'windows', darwin: 'mac', linux: 'linux' };
    const archMap = { x64: 'x64', arm64: 'aarch64' };
    const osName = osMap[process.platform], arch = archMap[process.arch];
    if (!osName || !arch) throw new Error(`Автоматическая установка Java не поддерживает систему ${process.platform}/${process.arch}. Нужна Windows/macOS/Linux x64 или ARM64.`);

    const isWindows = process.platform === 'win32';
    const archive = path.join(ROOT, isWindows ? 'java-runtime.zip' : 'java-runtime.tar.gz');
    const extractDir = path.join(JAVA_DIR, 'extract');
    fs.rmSync(archive, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });

    // Adoptium's official API redirects to its current Temurin 21 archive.
    const url = `https://api.adoptium.net/v3/binary/latest/21/ga/${osName}/${arch}/jre/hotspot/normal/eclipse`;
    sendProgress(1, 'Подключаемся к официальному серверу Eclipse Temurin…');
    await download(url, archive, percent => sendProgress(Math.max(2, Math.round(percent * 0.78)), 'Скачиваем Java 21 (Temurin JRE)…'));

    const stat = fs.statSync(archive);
    if (stat.size < 5 * 1024 * 1024) throw new Error(`Скачанный архив Java слишком маленький (${stat.size} байт). Возможно, сервер вернул страницу ошибки. Попробуй ещё раз или проверь интернет.`);
    if (isWindows) {
      const signature = fs.openSync(archive, 'r');
      const head = Buffer.alloc(2); fs.readSync(signature, head, 0, 2, 0); fs.closeSync(signature);
      if (head[0] !== 0x50 || head[1] !== 0x4b) throw new Error('Сервер не вернул ZIP-архив Java. Удали временный архив и повтори скачивание.');
    }

    sendProgress(82, 'Распаковываем Java 21…');
    const runExtractor = (command, args) => new Promise((resolve, reject) => {
      const child = spawn(command, args, { windowsHide: true });
      let err = '', out = '';
      child.stderr.on('data', d => err += d.toString());
      child.stdout.on('data', d => out += d.toString());
      child.on('error', e => reject(new Error(e.message)));
      child.on('close', code => code === 0 ? resolve() : reject(new Error(err || out || `Код ${code}`)));
    });
    if (isWindows) {
      // Windows 10/11 includes tar.exe; it handles ZIP reliably and avoids
      // PowerShell Expand-Archive issues on some localized Windows installs.
      try {
        await runExtractor('tar.exe', ['-xf', archive, '-C', extractDir]);
      } catch (tarError) {
        sendProgress(86, 'Пробуем альтернативную распаковку Java…');
        try {
          const ps = `try { Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force -ErrorAction Stop; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
          await runExtractor('powershell.exe', ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NonInteractive', '-Command', ps]);
        } catch (psError) {
          throw new Error(`Не удалось распаковать Java через tar.exe или PowerShell. tar: ${tarError.message}; PowerShell: ${psError.message}`);
        }
      }
    } else {
      await runExtractor('tar', ['-xzf', archive, '-C', extractDir]);
    }

    const executable = isWindows ? 'bin/java.exe' : 'bin/java';
    const found = findFile(extractDir, executable);
    if (!found) throw new Error('Архив распакован, но внутри не найден bin/java' + (isWindows ? '.exe' : '') + '. Удали папку runtime и попробуй снова.');

    const finalRoot = path.join(JAVA_DIR, 'java21');
    fs.rmSync(finalRoot, { recursive: true, force: true });
    fs.mkdirSync(finalRoot, { recursive: true });
    const extractedRoot = path.dirname(path.dirname(found));
    fs.cpSync(extractedRoot, finalRoot, { recursive: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });

    const installed = javaExe();
    if (!installed) throw new Error('Java скопирована, но исполняемый файл не найден после установки.');
    sendProgress(96, 'Проверяем установленную Java…');
    await new Promise((resolve, reject) => {
      const child = spawn(installed, ['-version'], { windowsHide: true });
      let output = '';
      child.stderr.on('data', d => output += d.toString());
      child.stdout.on('data', d => output += d.toString());
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(output || `Java не запустилась (код ${code}).`)));
    });
    sendProgress(100, 'Java 21 успешно установлена!');
    return { ok: true, path: installed, message: 'Java 21 (Temurin JRE) успешно скачана, распакована и проверена.' };
  } catch (e) {
    try { fs.rmSync(path.join(JAVA_DIR, 'extract'), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(ROOT, process.platform === 'win32' ? 'java-runtime.zip' : 'java-runtime.tar.gz'), { force: true }); } catch {}
    return { ok: false, message: `Не удалось установить Java 21.\n\nПричина: ${e.message}\n\nПроверь интернет и свободное место на диске, затем нажми «Скачать Java 21» ещё раз.` };
  }
});
function ruleAllows(rules, osName = 'windows', arch = process.arch, osVersion = os.release()) {
  if (!Array.isArray(rules) || !rules.length) return true;
  let allowed = false;
  for (const rule of rules) {
    const os = rule.os || {};
    let match = !os.name || os.name === osName;
    if (match && os.arch) {
      try { match = new RegExp(os.arch).test(arch === 'x64' ? 'x86_64' : arch); } catch { match = false; }
    }
    if (match && os.version) {
      try { match = new RegExp(os.version).test(osVersion || ''); } catch { match = false; }
    }
    // This launcher currently starts without Microsoft feature flags (offline mode).
    // Do not activate arguments that require authenticated/demo/custom-resolution flags.
    if (match && rule.features && Object.values(rule.features).some(Boolean)) match = false;
    if (match) allowed = rule.action === 'allow';
  }
  return allowed;
}
function expandArg(value, vars) {
  return String(value).replace(/\$\{([^}]+)\}/g, (all, key) => vars[key] ?? all);
}
function flattenArgs(args, vars, osName) {
  const out = [];
  for (const item of (args || [])) {
    if (typeof item === 'string') out.push(expandArg(item, vars));
    else if (item && ruleAllows(item.rules, osName, process.arch, os.release())) {
      const values = Array.isArray(item.value) ? item.value : [item.value];
      for (const value of values) out.push(expandArg(value, vars));
    }
  }
  return out;
}
function splitLegacyArgs(value) {
  const out = [];
  String(value || '').replace(/"([^"]*)"|'([^']*)'|\S+/g, token => {
    out.push(token.replace(/^['"]|['"]$/g, ''));
    return token;
  });
  return out;
}
function offlineUuid(name) {
  const crypto = require('node:crypto');
  const h = crypto.createHash('md5').update('OfflinePlayer:' + name, 'utf8').digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
function safeName(value) { return /^[A-Za-z0-9_]{3,16}$/.test(value || ''); }
function sha1File(file) {
  const crypto = require('node:crypto');
  const hash = crypto.createHash('sha1');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function isValidFile(file, expectedSha1) {
  try {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) return false;
    return !expectedSha1 || sha1File(file).toLowerCase() === String(expectedSha1).toLowerCase();
  } catch { return false; }
}
function safeJoin(base, relative) {
  const target = path.resolve(base, relative);
  const prefix = path.resolve(base) + path.sep;
  if (target !== path.resolve(base) && !target.startsWith(prefix)) throw new Error('Сервер Mojang передал небезопасный путь к файлу.');
  return target;
}
async function downloadVerified(url, dest, sha1, label) {
  if (isValidFile(dest, sha1)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = dest + '.ledax-download';
  fs.rmSync(temp, { force: true });
  try {
    await download(url, temp, null, label);
    if (!isValidFile(temp, sha1)) throw new Error(`Проверка целостности не пройдена для «${label}». Файл скачался неполностью или повреждён.`);
    fs.rmSync(dest, { force: true });
    fs.renameSync(temp, dest);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
}
async function runCommand(command, args, errorLabel) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', d => stderr += d.toString());
    child.on('error', e => reject(new Error(`${errorLabel}: ${e.message}`)));
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`${errorLabel} (код ${code}): ${stderr.slice(-1200)}`)));
  });
}
async function downloadMany(items, concurrency, onItem) {
  let next = 0, done = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      const item = items[index];
      const dest = item.dest;
      if (!isValidFile(dest, item.sha1)) await downloadVerified(item.url, dest, item.sha1, item.label || 'файл Minecraft');
      done++;
      onItem?.(done, items.length, item);
    }
  });
  await Promise.all(workers);
}
function mergeVersionMeta(parent, child) {
  return {
    ...parent,
    ...child,
    downloads: { ...(parent.downloads || {}), ...(child.downloads || {}) },
    assetIndex: child.assetIndex || parent.assetIndex,
    assets: child.assets || parent.assets,
    mainClass: child.mainClass || parent.mainClass,
    libraries: [...(parent.libraries || []), ...(child.libraries || [])],
    arguments: {
      jvm: [...(parent.arguments?.jvm || []), ...(child.arguments?.jvm || [])],
      game: [...(parent.arguments?.game || []), ...(child.arguments?.game || [])]
    }
  };
}
async function installMinecraft(versionId, gameDir, sendProgress, requestedRam, core = 'vanilla') {
  const manifest = await requestJson('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json');
  const entry = manifest.versions.find(v => v.id === versionId);
  if (!entry) throw new Error(`Версия ${versionId} отсутствует в официальном списке Mojang. Обнови список версий.`);
  sendProgress(2, `Получаем официальные данные Minecraft ${versionId}…`);
  let meta = await requestJson(entry.url);
  let launchVersionId = versionId;
  if (core === 'fabric' || core === 'quilt') {
    sendProgress(3, `Получаем профиль ${core} для Minecraft ${versionId}…`);
    const profileUrl = core === 'fabric' ? `https://meta.fabricmc.net/v2/versions/loader/${versionId}/stable/profile/json` : `https://meta.quiltmc.org/v3/versions/loader/${versionId}/stable/profile/json`;
    const profile = await requestJson(profileUrl).catch(e => { throw new Error(`Не удалось получить профиль ${core} для Minecraft ${versionId}: ${e.message}`); });
    if (!profile?.inheritsFrom || !profile?.mainClass) throw new Error(`Сервер ${core} не вернул совместимый профиль для Minecraft ${versionId}.`);
    meta = mergeVersionMeta(meta, profile);
    meta.inheritsFrom = null;
    launchVersionId = profile.id || `${core}-loader-${versionId}`;
  } else if (core === 'forge' || core === 'neoforge') {
    sendProgress(3, `Подбираем совместимую сборку ${core} для Minecraft ${versionId}…`);
    let installerUrl, profilePrefix;
    if (core === 'forge') {
      const promos = await requestJson('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
      const forgeBuild = promos.promos?.[`${versionId}-recommended`] || promos.promos?.[`${versionId}-latest`];
      if (!forgeBuild) throw new Error(`Forge пока не публикует установщик для Minecraft ${versionId}. Проверь доступность версии на files.minecraftforge.net.`);
      const coordinate = `${versionId}-${forgeBuild}`;
      installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${coordinate}/forge-${coordinate}-installer.jar`;
      profilePrefix = `${versionId}-forge-${forgeBuild}`;
    } else {
      const prefixByMc = { '1.20.2':'20.2.', '1.20.4':'20.4.', '1.20.6':'20.6.', '1.21':'21.0.', '1.21.1':'21.1.', '1.21.4':'21.4.', '1.21.5':'21.5.', '1.21.6':'21.6.', '1.21.7':'21.7.', '1.21.8':'21.8.' };
      const prefix = prefixByMc[versionId];
      if (!prefix) throw new Error(`Не удалось автоматически определить ветку NeoForge для Minecraft ${versionId}. Поддерживаются опубликованные ветки NeoForge 1.20.2, 1.20.4, 1.20.6 и 1.21.x.`);
      const xml = await new Promise((resolve,reject)=>https.get('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml',res=>{let b='';res.setEncoding('utf8');res.on('data',d=>b+=d);res.on('end',()=>res.statusCode===200?resolve(b):reject(new Error(`NeoForge Maven HTTP ${res.statusCode}`)))}).on('error',reject));
      const builds = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m=>m[1]).filter(v=>v.startsWith(prefix)).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}));
      if (!builds.length) throw new Error(`В официальном Maven NeoForge нет сборки для Minecraft ${versionId}.`);
      const build = builds[0]; installerUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${build}/neoforge-${build}-installer.jar`; profilePrefix = `${versionId}-neoforge-${build}`;
    }
    const installer = path.join(gameDir, 'installers', `${core}-${versionId}.jar`);
    await download(installerUrl, installer, null, `установщик ${core}`);
    sendProgress(5, `Устанавливаем ${core} официальным установщиком…`);
    await runCommand(javaExe(), ['-jar', installer, '--installClient', gameDir], `Установщик ${core} завершился с ошибкой`);
    const profilePath = path.join(gameDir, 'versions', profilePrefix, `${profilePrefix}.json`);
    if (!fs.existsSync(profilePath)) throw new Error(`${core} установщик завершился, но профиль ${profilePrefix} не найден. Проверь журнал установщика в папке installers.`);
    const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    if (!profile?.mainClass) throw new Error(`Профиль ${core} не содержит mainClass и не может быть запущен.`);
    meta = mergeVersionMeta(meta, profile);
    meta.inheritsFrom = null;
    launchVersionId = profile.id || profilePrefix;
  } else if (core === 'optifine') {
    throw new Error('OptiFine использует отдельный закрытый установщик и разные сборки для каждой версии. Автоматическая загрузка напрямую не поддерживается официальным публичным API. Скачай официальный OptiFine installer и установи его в ту же папку игры; после этого импорт профиля можно добавить отдельно.');
  } else if (core !== 'vanilla') {
    throw new Error(`Неизвестный загрузчик: ${core}.`);
  }
  const parents = [];
  let parentId = meta.inheritsFrom;
  while (parentId) {
    if (parents.length >= 5) throw new Error('Слишком длинная цепочка наследования версии Minecraft.');
    const parentEntry = manifest.versions.find(v => v.id === parentId);
    if (!parentEntry) throw new Error(`Не найдены родительские данные версии ${parentId} в списке Mojang.`);
    const parentMeta = await requestJson(parentEntry.url);
    parents.unshift(parentMeta);
    parentId = parentMeta.inheritsFrom;
  }
  if (parents.length) {
    let combined = parents[0];
    for (let i = 1; i < parents.length; i++) combined = mergeVersionMeta(combined, parents[i]);
    meta = mergeVersionMeta(combined, meta);
  }
  if (!meta.downloads?.client?.url || !meta.mainClass) throw new Error('В официальном описании версии отсутствует клиент Minecraft или mainClass.');

  fs.mkdirSync(gameDir, { recursive: true });
  const versionDir = path.join(gameDir, 'versions', launchVersionId);
  const clientJar = path.join(versionDir, `${versionId}.jar`);
  const versionJson = path.join(versionDir, `${launchVersionId}.json`);
  fs.mkdirSync(versionDir, { recursive: true });
  sendProgress(4, 'Проверяем клиентский файл Minecraft…');
  await downloadVerified(meta.downloads.client.url, clientJar, meta.downloads.client.sha1, 'клиент Minecraft');
  fs.writeFileSync(versionJson, JSON.stringify(meta, null, 2));

  const osName = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
  const librariesDir = path.join(gameDir, 'libraries');
  const libraryJobs = [], classpath = [], nativeArchives = [];
  for (const lib of (meta.libraries || [])) {
    if (!ruleAllows(lib.rules, osName, process.arch, os.release())) continue;
    const downloads = lib.downloads || {};
    if (downloads.artifact?.url && downloads.artifact?.path) {
      const dest = safeJoin(librariesDir, downloads.artifact.path);
      libraryJobs.push({ url: downloads.artifact.url, dest, sha1: downloads.artifact.sha1, label: `библиотека ${lib.name || ''}` });
      classpath.push(dest);
    } else if (lib.name && lib.url) {
      // Older version manifests may omit the artifact block but still identify a Maven coordinate.
      const parts = lib.name.split(':');
      if (parts.length >= 3) {
        const rel = `${parts[0].replace(/\./g, '/')}/${parts[1]}/${parts[2]}/${parts[1]}-${parts[2]}${parts[3] ? '-' + parts[3] : ''}.jar`;
        const dest = safeJoin(librariesDir, rel);
        libraryJobs.push({ url: new URL(rel, lib.url.endsWith('/') ? lib.url : lib.url + '/').toString(), dest, label: `библиотека ${lib.name}` });
        classpath.push(dest);
      }
    }
    const nativeTemplate = lib.natives?.[osName];
    if (nativeTemplate && downloads.classifiers) {
      const archBits = process.arch === 'ia32' ? '32' : '64';
      const classifierKey = nativeTemplate.replace('${arch}', archBits);
      const artifact = downloads.classifiers[classifierKey];
      if (artifact?.url && artifact?.path) {
        const dest = safeJoin(librariesDir, artifact.path);
        libraryJobs.push({ url: artifact.url, dest, sha1: artifact.sha1, label: `нативная библиотека ${lib.name || ''}` });
        nativeArchives.push(dest);
      }
    }
  }
  sendProgress(7, `Подготавливаем библиотеки (${libraryJobs.length})…`);
  await downloadMany(libraryJobs, 8, (done, total) => sendProgress(7 + Math.round(done / Math.max(total, 1) * 27), `Скачиваем библиотеки: ${done}/${total}`));

  const assetsDir = path.join(gameDir, 'assets');
  const assetIndex = meta.assetIndex;
  const assetIndexId = assetIndex?.id || meta.assets || versionId;
  if (assetIndex?.url) {
    const indexPath = path.join(assetsDir, 'indexes', `${assetIndexId}.json`);
    await downloadVerified(assetIndex.url, indexPath, assetIndex.sha1, 'индекс ресурсов Minecraft');
    let index;
    try { index = JSON.parse(fs.readFileSync(indexPath, 'utf8')); }
    catch { fs.rmSync(indexPath, { force: true }); throw new Error('Индекс ресурсов Minecraft повреждён. Нажми «Скачать версию» ещё раз.'); }
    const objects = Object.entries(index.objects || {}).map(([name, obj]) => ({
      url: `https://resources.download.minecraft.net/${obj.hash.slice(0, 2)}/${obj.hash}`,
      dest: path.join(assetsDir, 'objects', obj.hash.slice(0, 2), obj.hash),
      sha1: obj.hash,
      label: `ресурс Minecraft (${name})`
    }));
    sendProgress(35, `Скачиваем игровые ресурсы (${objects.length})…`);
    await downloadMany(objects, 12, (done, total) => sendProgress(35 + Math.round(done / Math.max(total, 1) * 59), `Скачиваем ресурсы: ${done}/${total}`));
    if (index.map_to_resources) {
      const virtualDir = path.join(assetsDir, 'virtual', assetIndexId);
      fs.mkdirSync(virtualDir, { recursive: true });
      for (const [name, obj] of Object.entries(index.objects || {})) {
        const source = path.join(assetsDir, 'objects', obj.hash.slice(0, 2), obj.hash);
        const target = safeJoin(virtualDir, name);
        if (!fs.existsSync(target)) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(source, target); }
      }
    }
  } else {
    sendProgress(94, 'Для этой версии отдельный индекс ресурсов не требуется.');
  }

  const nativesDir = path.join(versionDir, 'natives');
  fs.rmSync(nativesDir, { recursive: true, force: true });
  fs.mkdirSync(nativesDir, { recursive: true });
  for (const archive of nativeArchives) {
    if (process.platform === 'win32') await runCommand('tar.exe', ['-xf', archive, '-C', nativesDir], 'Не удалось распаковать нативные библиотеки');
    else await runCommand('tar', ['-xf', archive, '-C', nativesDir], 'Не удалось распаковать нативные библиотеки');
  }
  fs.rmSync(path.join(nativesDir, 'META-INF'), { recursive: true, force: true });

  const java = javaExe();
  if (!java) throw new Error('Java 21 не найдена. Открой настройки и нажми «Скачать Java 21».');
  const nick = readData().nickname || 'Player';
  if (!safeName(nick)) throw new Error('Исправь ник в профиле: нужны 3–16 латинских букв, цифр или _.');
  const vars = {
    auth_player_name: nick, version_name: launchVersionId, game_directory: gameDir,
    assets_root: assetsDir, assets_index_name: assetIndexId,
    auth_uuid: offlineUuid(nick), auth_access_token: '0', clientid: '', auth_xuid: '',
    user_type: 'legacy', version_type: meta.type || 'release', natives_directory: nativesDir,
    library_directory: librariesDir, classpath: classpath.concat(clientJar).join(path.delimiter),
    classpath_separator: path.delimiter, launcher_name: 'LedaxClient', launcher_version: '1.0.0',
    user_properties: '{}', game_assets: path.join(assetsDir, 'virtual', assetIndexId),
    resolution_width: '1280', resolution_height: '720'
  };
  let jvmArgs = flattenArgs(meta.arguments?.jvm || [], vars, osName);
  if (!jvmArgs.some(a => a === '-cp' || a === '-classpath')) jvmArgs.push('-cp', vars.classpath);
  let gameArgs = meta.arguments?.game ? flattenArgs(meta.arguments.game, vars, osName) : splitLegacyArgs(meta.minecraftArguments).map(a => expandArg(a, vars));
  const ram = Math.max(2, Math.min(12, Number(requestedRam) || Number(readData().ram) || 4));
  const finalJvm = [`-Xms1G`, `-Xmx${ram}G`, ...jvmArgs];
  sendProgress(98, `Minecraft ${versionId} скачан. Подготавливаем запуск…`);
  return { java, args: [...finalJvm, meta.mainClass, ...gameArgs], cwd: gameDir, versionId: `${core}:${versionId}` };
}
ipcMain.handle('game:download', async (event, payload) => {
  const data = readData();
  const version = String(payload?.version || data.version || '1.21.5');
  const gameDir = path.resolve(data.gameDir || path.join(app.getPath('appData'), '.minecraft'));
  const sendProgress = (percent, text) => { try { if (!event.sender.isDestroyed()) event.sender.send('game:progress', { percent, text }); } catch {} };
  try {
    ensureDirs();
    if (!javaExe()) throw new Error('Java 21 не найдена. Открой настройки и нажми «Скачать Java 21».');
    sendProgress(1, 'Подключаемся к официальным серверам Mojang…');
    const core = ['vanilla','fabric','quilt','forge','neoforge','optifine'].includes(payload?.core) ? payload.core : 'vanilla';
    preparedLaunch = await installMinecraft(version, gameDir, sendProgress, payload?.ram, core);
    const installedVersions = Array.isArray(data.installedVersions) ? data.installedVersions : [];
    const installKey = `${core}:${version}`;
    if (!installedVersions.includes(installKey)) installedVersions.push(installKey);
    writeData({ ...data, installedVersions, version, core, ram: Math.max(2, Math.min(12, Number(payload?.ram) || Number(data.ram) || 4)) });
    sendProgress(100, `Minecraft ${version} скачан. Теперь можно запускать игру.`);
    return { ok: true, message: `Minecraft ${version} (${core}) успешно скачан. Нажми «Запустить».`, version, core };
  } catch (e) {
    preparedLaunch = null;
    return { ok: false, message: `Не удалось скачать Minecraft ${version}.\n\nПричина: ${e.message}\n\nПроверь подключение к интернету, свободное место и настройки Java, затем попробуй ещё раз.` };
  }
});
ipcMain.handle('game:start', async (event, payload) => {
  const data = readData();
  const version = String(payload?.version || data.version || '1.21.5');
  const core = String(payload?.core || data.core || 'vanilla');
  const gameDir = path.resolve(data.gameDir || path.join(app.getPath('appData'), '.minecraft'));
  const sendProgress = (percent, text) => { try { if (!event.sender.isDestroyed()) event.sender.send('game:progress', { percent, text }); } catch {} };
  try {
    let install = preparedLaunch;
    if (!install || install.versionId !== `${core}:${version}`) {
      // Rebuild launch arguments from the installed metadata after a launcher restart.
      // Existing JARs, libraries and assets are verified and reused; only missing files download.
      if (!javaExe()) throw new Error('Java 21 не найдена. Открой настройки и нажми «Скачать Java 21».');
      sendProgress(1, 'Проверяем установленную Minecraft и готовим запуск…');
      install = await installMinecraft(version, gameDir, sendProgress, payload?.ram || data.ram, core);
      preparedLaunch = install;
    }
    const logsDir = path.join(gameDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, 'latest.log');
    const stdoutFd = fs.openSync(logFile, 'a');
    const stderrFd = fs.openSync(logFile, 'a');
    let child;
    try {
      child = spawn(install.java, install.args, { cwd: install.cwd, windowsHide: false, detached: true, stdio: ['ignore', stdoutFd, stderrFd] });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    } finally {
      try { fs.closeSync(stdoutFd); } catch {}
      try { fs.closeSync(stderrFd); } catch {}
    }
    child.unref();
    preparedLaunch = null;
    try { if (!event.sender.isDestroyed()) event.sender.send('game:progress', { percent: 100, text: `Minecraft ${version} (${core}) запущен.` }); } catch {}
    return { ok: true, message: `Minecraft ${version} (${core}) запущен.`, version };
  } catch (e) {
    preparedLaunch = null;
    return { ok: false, message: `Не удалось запустить Minecraft.\n\nПричина: ${e.message}\n\nПроверь Java, папку игры и целостность файлов. Лог запуска: ${path.join(gameDir, 'logs', 'latest.log')}. Если ошибка повторится, пришли этот файл.` };
  }
});


ipcMain.handle('resourcepack:import', async () => {
  const result = await dialog.showOpenDialog(win, { properties:['openFile'], filters:[{name:'Minecraft Resource Pack',extensions:['zip']}] });
  if (result.canceled || !result.filePaths[0]) return null;
  const source = result.filePaths[0];
  const stat = fs.statSync(source);
  if (!stat.isFile() || stat.size > 512 * 1024 * 1024) throw new Error('Файл должен быть ZIP-архивом размером до 512 МБ.');
  const name = path.basename(source);
  const gameDir = readData().gameDir || path.join(app.getPath('appData'), '.minecraft');
  const folder = path.join(gameDir, 'resourcepacks');
  fs.mkdirSync(folder, {recursive:true});
  const destination = path.join(folder, safeFileName(name));
  fs.copyFileSync(source, destination);
  return { name:name.replace(/\.zip$/i,''), fileName:path.basename(destination), folder, importedAt:new Date().toISOString() };
});
ipcMain.handle('catalog:search', async (_event, payload = {}) => {
  const source = payload.source === 'curseforge' ? 'curseforge' : 'modrinth';
  const type = ['mods','packs','shaders','maps','datapacks'].includes(payload.type) ? payload.type : 'mods';
  const query = String(payload.query || '').trim().slice(0,100);
  const gameVersion = String(payload.gameVersion || '').slice(0,20);
  const loader = String(payload.loader || '').toLowerCase();
  if (source === 'modrinth') {
    const facets = [[`project_type:${modrinthType(type)}`]];
    if (gameVersion) facets.push([`versions:${gameVersion}`]);
    if (type === 'mods' && ['fabric','forge','neoforge','quilt'].includes(loader)) facets.push([`categories:${loader}`]);
    const url = new URL('https://api.modrinth.com/v2/search');
    url.searchParams.set('query', query); url.searchParams.set('facets', JSON.stringify(facets));
    url.searchParams.set('limit','24'); url.searchParams.set('index','relevance');
    const result = await requestJsonWithHeaders(url.toString(), {'User-Agent':'LedaxClient/1.0 (+https://modrinth.com)'});
    return (result.hits || []).map(x => ({ id:x.project_id, slug:x.slug, title:x.title, description:x.description, icon:x.icon_url, downloads:x.downloads, author:x.author, source:'modrinth' }));
  }
  const key = String(readData().curseForgeApiKey || '').trim();
  if (!key) throw new Error('Для CurseForge нужен API-ключ. Открой Настройки → Кастомизация и вставь CurseForge API key.');
  const url = new URL('https://api.curseforge.com/v1/mods/search');
  url.searchParams.set('gameId','432'); url.searchParams.set('classId',String(curseForgeClass(type)));
  url.searchParams.set('pageSize','24'); url.searchParams.set('sortField','2'); url.searchParams.set('sortOrder','desc');
  if (query) url.searchParams.set('searchFilter',query);
  if (gameVersion) url.searchParams.set('gameVersion',gameVersion);
  if (type==='mods' && ['fabric','forge','neoforge'].includes(loader)) url.searchParams.set('modLoaderType',String(({forge:1,fabric:4,neoforge:6})[loader]));
  const result = await requestJsonWithHeaders(url.toString(), {'x-api-key':key});
  return (result.data || []).map(x => ({ id:String(x.id), title:x.name, description:x.summary || '', icon:x.logo?.url || '', downloads:x.downloadCount || 0, author:(x.authors||[])[0]?.name || '', source:'curseforge' }));
});
ipcMain.handle('catalog:install', async (_event, payload = {}) => {
  const source = payload.source === 'curseforge' ? 'curseforge' : 'modrinth';
  const type = ['mods','packs','shaders','maps','datapacks'].includes(payload.type) ? payload.type : 'mods';
  const id = String(payload.id || '').trim();
  if (!id || id.length > 100) throw new Error('Не выбран проект для установки.');
  const gameVersion = String(payload.gameVersion || readData().version || '1.21.5').slice(0,20);
  const loader = String(payload.loader || '').toLowerCase();
  let fileUrl, fileName;
  if (source === 'modrinth') {
    const params = new URLSearchParams(); params.set('game_versions',JSON.stringify([gameVersion]));
    if (type==='mods' && ['fabric','forge','neoforge','quilt'].includes(loader)) params.set('loaders',JSON.stringify([loader]));
    const versions = await requestJsonWithHeaders(`https://api.modrinth.com/v2/project/${encodeURIComponent(id)}/version?${params.toString()}`);
    if (!Array.isArray(versions) || !versions.length) throw new Error(`Для Minecraft ${gameVersion} не найдена совместимая версия. Проверь версию игры и загрузчик.`);
    const files = versions[0].files || []; const file = files.find(f=>f.primary) || files[0];
    if (!file?.url) throw new Error('Modrinth не предоставил файл для загрузки.');
    fileUrl=file.url; fileName=file.filename;
    const host = new URL(fileUrl).hostname;
    if (host !== 'cdn.modrinth.com') throw new Error('Сервер файла не прошёл проверку безопасности.');
  } else {
    const key = String(readData().curseForgeApiKey || '').trim();
    if (!key) throw new Error('Для CurseForge нужен API-ключ. Укажи его в настройках.');
    const url = new URL(`https://api.curseforge.com/v1/mods/${encodeURIComponent(id)}/files`);
    url.searchParams.set('gameVersion',gameVersion); url.searchParams.set('pageSize','10'); url.searchParams.set('index','0');
    if (type==='mods' && ['forge','fabric','neoforge'].includes(loader)) url.searchParams.set('modLoaderType',String(({forge:1,fabric:4,neoforge:6})[loader]));
    const result = await requestJsonWithHeaders(url.toString(), {'x-api-key':key});
    const file = (result.data || []).find(f=>f.isAvailable!==false && f.fileName) || (result.data||[])[0];
    if (!file) throw new Error(`В CurseForge нет файла для Minecraft ${gameVersion}.`);
    fileName=file.fileName; fileUrl=file.downloadUrl;
    if (!fileUrl) {
      const dl = await requestJsonWithHeaders(`https://api.curseforge.com/v1/mods/${encodeURIComponent(id)}/files/${encodeURIComponent(file.id)}/download-url`, {'x-api-key':key});
      fileUrl=dl.data;
    }
    if (!fileUrl) throw new Error('CurseForge не разрешил прямое скачивание этого файла.');
    if (new URL(fileUrl).protocol!=='https:') throw new Error('Ссылка CurseForge не защищена HTTPS.');
  }
  const data=readData(); const gameDir=path.resolve(data.gameDir || path.join(app.getPath('appData'),'.minecraft'));
  const folder=catalogFolder(type,gameDir); fs.mkdirSync(folder,{recursive:true});
  const target=path.join(folder,safeFileName(fileName));
  await download(fileUrl,target,null,`дополнение ${fileName}`);
  if (type === 'maps' && /\.zip$/i.test(target)) {
    const worldFolder = path.join(folder, safeFileName(path.basename(target, path.extname(target))));
    fs.mkdirSync(worldFolder,{recursive:true});
    const runTar = args => new Promise((resolve,reject)=>{const child=spawn('tar',args,{windowsHide:true});let out='',err='';child.stdout.on('data',d=>out+=d.toString());child.stderr.on('data',d=>err+=d.toString());child.on('error',reject);child.on('close',code=>code===0?resolve(out):reject(new Error(err||`tar завершился с кодом ${code}`)));});
    try {
      const listing=await runTar(['-tf',target]);
      const entries=listing.split(/\r?\n/).filter(Boolean);
      if(entries.some(entry=>entry.startsWith('/') || /^[A-Za-z]:/.test(entry) || entry.split(/[\\/]/).includes('..'))) throw new Error('Архив карты содержит небезопасные пути.');
      await runTar(['-xf',target,'-C',worldFolder]); fs.rmSync(target,{force:true});
      return {ok:true,file:worldFolder,name:path.basename(worldFolder),folder};
    } catch (e) { fs.rmSync(worldFolder,{recursive:true,force:true}); throw new Error(`Файл карты скачан, но не удалось безопасно распаковать его: ${e.message}`); }
  }
  return { ok:true, file:target, name:path.basename(target), folder };
});
let adminSessionExpiresAt = 0;
ipcMain.handle('admin:status', () => Date.now() < adminSessionExpiresAt);
ipcMain.handle('admin:auth', (_event, password) => {
  if (Date.now() < adminSessionExpiresAt) return true;
  if (password !== 'sosixer') return false;
  adminSessionExpiresAt = Date.now() + 60 * 60 * 1000;
  return true;
});
