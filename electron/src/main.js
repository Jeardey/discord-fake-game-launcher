const { app, BrowserWindow, ipcMain, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const { spawn } = require('child_process');
const { once } = require('node:events');
const { makeGameKey } = require('./launcher-state');
const { publishDiscordActivity } = require('./discord-rpc');
const { createGameSearch, indexGameName } = require('./game-search');

const DISCORD_DETECTABLE_URL = 'https://discord.com/api/applications/detectable';

// In-memory cache to avoid re-reading/parsing large gamelist.json on every search.
let databaseCache = {
  loaded: false,
  gameListPath: null,
  games: []
};

function ensureDirSync(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function getUserDataPaths() {
  const userData = app.getPath('userData');
  return {
    userData,
    myGamesPath: path.join(userData, 'myGames.json'),
    gameListPath: path.join(userData, 'gamelist.json'),
    gamesRoot: path.join(userData, 'games')
  };
}

function sanitizeFolderName(name) {
  return (name || 'UnknownApp')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/[\u0000-\u001F]/g, '_')
    .trim()
    .slice(0, 128);
}

function isWindowsPathComponent(name) {
  return Boolean(name)
    && name.length <= 255
    && !/[<>:"/\\|?*\x00-\x1f]/.test(name)
    && !/[. ]$/.test(name)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name);
}

function normalizeExeRelPath(exeName) {
  return (exeName || '')
    .replace(/\\/g, path.sep)
    .replace(/\//g, path.sep);
}

function isWindowsRelativePath(value) {
  return value.split(/[\\/]/).every(isWindowsPathComponent);
}

function isExeName(value) {
  return /(?:^|[\\/])[^\\/]+\.exe$/i.test(value);
}

function executableKey(value) {
  return value.replace(/\\/g, '/').toLowerCase();
}

function getWindowsExecutables(appEntry) {
  const exes = Array.isArray(appEntry.executables) ? appEntry.executables : [];
  const options = new Map();
  for (const exe of exes) {
    if (String(exe?.os || '').toLowerCase() !== 'win32' || typeof exe.name !== 'string') continue;
    const name = exe.name.trim();
    if (!isExeName(name) || !isWindowsRelativePath(name)) continue;
    const key = executableKey(name);
    if (!options.has(key) || (options.get(key).isLauncher && !exe.is_launcher)) {
      options.set(key, { name, isLauncher: Boolean(exe.is_launcher) });
    }
  }
  return [...options.values()].sort((a, b) => Number(a.isLauncher) - Number(b.isLauncher));
}

function toDatabaseGames(detectableApps) {
  const result = [];
  for (const appEntry of detectableApps || []) {
    if (!appEntry?.name) continue;
    const id = String(appEntry.id || '');
    const name = String(appEntry.name);
    const artworkHash = [appEntry.icon_hash, appEntry.cover_image_hash].find(hash =>
      typeof hash === 'string' && /^(?:a_)?[a-f\d]{32}$/i.test(hash)
    );
    result.push({
      id,
      name,
      executables: getWindowsExecutables(appEntry),
      artworkUrl: artworkHash && /^\d{17,20}$/.test(id)
        ? `https://cdn.discordapp.com/app-icons/${id}/${artworkHash}.png?size=256`
        : undefined,
      _searchName: indexGameName(name)
    });
  }

  result.sort((a, b) => a.name.localeCompare(b.name));
  return result;
}

async function loadDatabaseCache(gameListPath) {
  if (!gameListPath) return;

  try {
    const detectableApps = await readJsonIfExists(gameListPath, []);
    const games = toDatabaseGames(detectableApps);
    databaseCache = {
      loaded: true,
      gameListPath,
      games
    };
  } catch {
    // Keep old cache if parsing fails
  }
}

async function ensureDatabaseCache(gameListPath) {
  if (!databaseCache.loaded || databaseCache.gameListPath !== gameListPath) {
    await loadDatabaseCache(gameListPath);
  }
}

function pageDatabaseGames({ filter, offset, limit }) {
  const { term, matchesName } = createGameSearch(filter);
  const start = Number.isFinite(offset) ? Math.max(0, offset) : 0;
  const pageSize = Number.isFinite(limit) ? Math.min(500, Math.max(1, limit)) : 200;

  const items = [];
  let matchIndex = 0;
  let hasMore = false;

  const games = databaseCache.games;

  for (let i = 0; i < games.length; i++) {
    const g = games[i];
    if (!matchesName(g._searchName) &&
      !g.executables.some(exe => exe.name.toLowerCase().includes(term))) continue;

    if (matchIndex >= start && items.length < pageSize) {
      // Strip internal fields before crossing IPC boundary
      items.push({
        id: g.id,
        name: g.name,
        executables: g.executables
      });
    }

    matchIndex++;

    // Determine whether there is at least one more match beyond this page
    if (items.length >= pageSize && matchIndex > start + pageSize) {
      hasMore = true;
      break;
    }
  }

  return {
    items,
    offset: start,
    limit: pageSize,
    hasMore
  };
}

async function readJsonIfExists(filePath, fallback) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, data) {
  await fsp.writeFile(filePath, JSON.stringify(data, null, 2) + os.EOL, 'utf8');
}

async function syncGameList(gameListPath) {
  const res = await fetch(DISCORD_DETECTABLE_URL, {
    headers: {
      'User-Agent': 'DiscordFakeGameLauncherUI/0.1.0',
      'Accept': 'application/json'
    }
  });

  if (!res.ok) {
    throw new Error(`Discord API error: ${res.status} ${res.statusText}`);
  }

  const text = (await res.text()).trim();

  let localTrimmed = null;
  try {
    localTrimmed = (await fsp.readFile(gameListPath, 'utf8')).trim();
  } catch {
    localTrimmed = null;
  }

  if (localTrimmed !== text) {
    // Optional backup
    if (localTrimmed != null) {
      try {
        await fsp.copyFile(gameListPath, gameListPath + '.bak');
      } catch {
        // ignore
      }
    }

    await fsp.writeFile(gameListPath, text + os.EOL, 'utf8');
    return { updated: true };
  }

  return { updated: false };
}


async function findDummyGameTemplate() {
  if (process.env.DUMMYGAME_EXE && fs.existsSync(process.env.DUMMYGAME_EXE)) {
    return process.env.DUMMYGAME_EXE;
  }

  // Packaged build: bundled via electron-builder extraResources
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'dummygame', 'DummyGame.exe');
    if (fs.existsSync(bundled)) return bundled;
  }

  // Repo-relative fallback (dev): ../src/DummyGame/bin/**/DummyGame.exe
  const repoRoot = path.resolve(__dirname, '..', '..');
  const dummyProjBin = path.join(repoRoot, 'src', 'DummyGame', 'bin');
  if (!fs.existsSync(dummyProjBin)) return null;

  // Try common locations first (Release, Debug)
  const candidates = [];
  const configs = ['Release', 'Debug'];
  for (const cfg of configs) {
    candidates.push(path.join(dummyProjBin, cfg, 'net8.0-windows', 'DummyGame.exe'));
    candidates.push(path.join(dummyProjBin, cfg, 'net8.0-windows7.0', 'DummyGame.exe'));
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  // Last resort: shallow search
  const stack = [dummyProjBin];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        // avoid huge recursion
        if (p.toLowerCase().includes('ref')) continue;
        stack.push(p);
      } else if (e.isFile() && e.name.toLowerCase() === 'dummygame.exe') {
        return p;
      }
    }
  }

  return null;
}

function getGameExecutablePath(game, paths) {
  const appIdFolder = game.appId ? String(game.appId) : sanitizeFolderName(game.name);
  const exe = String(game.exe || '');
  if (!isWindowsPathComponent(appIdFolder) || !isWindowsRelativePath(exe)) {
    throw new Error('Invalid executable path.');
  }
  return path.join(paths.gamesRoot, appIdFolder, normalizeExeRelPath(exe));
}

async function ensureFakeExeForGame(game, paths) {
  const destExePath = getGameExecutablePath(game, paths);
  const gameFolder = path.dirname(destExePath);

  if (!fs.existsSync(destExePath)) {
    const dummySourceExe = await findDummyGameTemplate();
    if (!dummySourceExe) {
      throw new Error('Could not find DummyGame.exe. Run: npm run build:dummy (from electron/), or set DUMMYGAME_EXE env var to the built DummyGame.exe path.');
    }
    ensureDirSync(gameFolder);

    // Copy sidecar files DummyGame.* from source dir
    const sourceDir = path.dirname(dummySourceExe);
    const dummyBase = path.basename(dummySourceExe, path.extname(dummySourceExe));

    const sidecars = await fsp.readdir(sourceDir);
    for (const fileName of sidecars) {
      if (!fileName.toLowerCase().startsWith(dummyBase.toLowerCase() + '.')) continue;
      if (fileName.toLowerCase() === path.basename(dummySourceExe).toLowerCase()) continue;

      const src = path.join(sourceDir, fileName);
      const dest = path.join(gameFolder, fileName);
      if (!fs.existsSync(dest)) {
        await fsp.copyFile(src, dest);
      }
    }

    await fsp.copyFile(dummySourceExe, destExePath);
  }

  return { destExePath, workingDirectory: gameFolder };
}

let mainWindow = null;

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}
let runningProcesses = new Map();
const pendingLaunches = new Map();

let pendingUpdateInfo = null;

function coerceReleaseNotesToText(releaseNotes) {
  if (!releaseNotes) return '';

  // electron-updater can provide string or array (for multi-platform notes)
  if (typeof releaseNotes === 'string') return releaseNotes;

  if (Array.isArray(releaseNotes)) {
    // Prefer Windows notes, else join whatever exists
    const win = releaseNotes.find(r => String(r?.path || '').toLowerCase().includes('win'));
    const chosen = win || releaseNotes[0];
    if (typeof chosen?.note === 'string') return chosen.note;
    return releaseNotes
      .map(r => (typeof r?.note === 'string' ? r.note : ''))
      .filter(Boolean)
      .join('\n\n');
  }

  return String(releaseNotes);
}

async function maybeCheckForUpdates() {
  // Updates only make sense in packaged builds.
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', (info) => {
    // No persisted dismissal: if the user picks "remind later", the update
    // prompt will simply reappear the next time the app starts and checks.
    pendingUpdateInfo = info;
    const payload = {
      version: String(info?.version || ''),
      releaseName: String(info?.releaseName || ''),
      releaseDate: info?.releaseDate ? String(info.releaseDate) : '',
      releaseNotes: coerceReleaseNotesToText(info?.releaseNotes)
    };

    sendToWindow('update/available', payload);
  });

  autoUpdater.on('update-not-available', () => {
    pendingUpdateInfo = null;
  });

  autoUpdater.on('error', (err) => {
    sendToWindow('update/error', { message: String(err?.message || err || 'Unknown error') });
  });

  autoUpdater.on('download-progress', (progress) => {
    sendToWindow('update/progress', {
      percent: Number(progress?.percent) || 0,
      transferred: Number(progress?.transferred) || 0,
      total: Number(progress?.total) || 0,
      bytesPerSecond: Number(progress?.bytesPerSecond) || 0
    });
  });

  autoUpdater.on('update-downloaded', () => {
    sendToWindow('update/downloaded');
  });

  try {
    await autoUpdater.checkForUpdates();
  } catch (e) {
    sendToWindow('update/error', { message: String(e?.message || e || 'Unknown error') });
  }
}


async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 700,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    backgroundColor: '#36393f',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  await mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(async () => {
  await createWindow();

  // Check for updates (packaged builds only)
  await maybeCheckForUpdates();

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('app/window/minimize', () => {
  mainWindow?.minimize();
});

ipcMain.handle('app/window/close', () => {
  mainWindow?.close();
});

ipcMain.handle('launcher/syncGameList', async () => {
  const paths = getUserDataPaths();
  ensureDirSync(paths.userData);
  const result = await syncGameList(paths.gameListPath);
  await loadDatabaseCache(paths.gameListPath);
  return { ...result, gameListPath: paths.gameListPath };
});

ipcMain.handle('launcher/getDatabaseGames', async (_evt, { filter, offset, limit } = {}) => {
  const paths = getUserDataPaths();
  await ensureDatabaseCache(paths.gameListPath);
  return pageDatabaseGames({ filter, offset, limit });
});

ipcMain.handle('launcher/getMyGames', async () => {
  const paths = getUserDataPaths();
  const list = await readJsonIfExists(paths.myGamesPath, []);
  const safeList = Array.isArray(list) ? list : [];

  // Privacy/safety: remove any persisted artwork fields from older versions.
  let changed = false;
  for (const g of safeList) {
    if (g && typeof g === 'object') {
      if (Object.prototype.hasOwnProperty.call(g, 'icon')) { delete g.icon; changed = true; }
      if (Object.prototype.hasOwnProperty.call(g, 'thumbnail')) { delete g.thumbnail; changed = true; }
      if (Object.prototype.hasOwnProperty.call(g, 'igdbId')) { delete g.igdbId; changed = true; }
    }
  }
  if (changed) {
    try { await writeJson(paths.myGamesPath, safeList); } catch { /* ignore */ }
  }

  return safeList;
});

ipcMain.handle('launcher/addGame', async (_evt, game) => {
  const paths = getUserDataPaths();
  ensureDirSync(paths.userData);

  const appId = String(game?.id || '');
  const catalogGame = databaseCache.games.find(item => item.id === appId);
  if (!catalogGame) throw new Error('This app is no longer in the database. Please reopen the Database.');

  const input = typeof game?.exe === 'string' ? game.exe.trim() : '';
  let exe;
  if (game?.custom === true) {
    if (!input) throw new Error('Enter a Windows executable filename, such as game.exe.');
    exe = /\.exe$/i.test(input) ? input : `${input}.exe`;
    if (!isWindowsPathComponent(input) || !isExeName(exe) || !isWindowsPathComponent(exe)) {
      throw new Error('Enter a valid Windows .exe filename without folders.');
    }
  } else {
    const option = catalogGame.executables.find(item => item.name === input);
    if (!option) throw new Error('Choose a listed executable or enter a custom filename.');
    exe = option.name;
  }

  const entry = {
    appId,
    name: catalogGame.name,
    exe,
    isFavorite: false
  };

  const { destExePath } = await ensureFakeExeForGame(entry, paths);
  const myGames = await readJsonIfExists(paths.myGamesPath, []);
  const safeList = Array.isArray(myGames) ? myGames : [];
  const existing = safeList.find(g => g?.appId === appId &&
    executableKey(String(g.exe || '')) === executableKey(exe));
  if (existing) return { game: existing, exePath: destExePath };

  safeList.push(entry);
  await writeJson(paths.myGamesPath, safeList);
  return { game: entry, exePath: destExePath };
});

ipcMain.handle('launcher/toggleFavorite', async (_evt, { appId, exe }) => {
  const paths = getUserDataPaths();
  const myGames = await readJsonIfExists(paths.myGamesPath, []);
  const safeList = Array.isArray(myGames) ? myGames : [];

  let updated = null;
  for (const g of safeList) {
    if (String(g?.appId || '') === String(appId || '') && String(g?.exe || '') === String(exe || '')) {
      g.isFavorite = !g.isFavorite;
      updated = g;
      break;
    }
  }

  await writeJson(paths.myGamesPath, safeList);
  return updated;
});

ipcMain.handle('launcher/deleteGame', async (_evt, { appId, exe }) => {
  const paths = getUserDataPaths();
  const myGames = await readJsonIfExists(paths.myGamesPath, []);
  const safeList = Array.isArray(myGames) ? myGames : [];

  const before = safeList.length;
  const filtered = safeList.filter(g => !(
    String(g?.appId || '') === String(appId || '') &&
    String(g?.exe || '') === String(exe || '')
  ));

  if (filtered.length !== before) {
    await writeJson(paths.myGamesPath, filtered);
  }

  return { ok: true, removed: before - filtered.length };
});

ipcMain.handle('launcher/createShortcut', async (_evt, { appId, exe }) => {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Shortcuts are only supported on Windows.' };
  }

  const paths = getUserDataPaths();
  ensureDirSync(paths.userData);

  const myGames = await readJsonIfExists(paths.myGamesPath, []);
  const safeList = Array.isArray(myGames) ? myGames : [];

  const game = safeList.find(g =>
    String(g?.appId || '') === String(appId || '') &&
    String(g?.exe || '') === String(exe || '')
  );

  if (!game) return { ok: false, error: 'Game not found in library.' };

  try {
    const { destExePath, workingDirectory } = await ensureFakeExeForGame(game, paths);
    const desktopDir = app.getPath('desktop');

    const baseName = sanitizeFolderName(game.name || path.basename(destExePath, path.extname(destExePath))) || 'Game';
    let shortcutPath = path.join(desktopDir, `${baseName}.lnk`);

    // Avoid overwriting existing shortcuts: Game.lnk, Game (2).lnk, ...
    if (fs.existsSync(shortcutPath)) {
      for (let i = 2; i < 1000; i++) {
        const candidate = path.join(desktopDir, `${baseName} (${i}).lnk`);
        if (!fs.existsSync(candidate)) {
          shortcutPath = candidate;
          break;
        }
      }
    }

    const displayName = String(game?.name || path.basename(destExePath));
    const escaped = displayName.replace(/"/g, '\\"');
    const args = `"${escaped}"`;

    const ok = shell.writeShortcutLink(shortcutPath, {
      target: destExePath,
      cwd: workingDirectory,
      args
    });

    if (!ok) return { ok: false, error: 'Failed to create shortcut.' };
    return { ok: true, path: shortcutPath };
  } catch (e) {
    return { ok: false, error: String(e?.message || e || 'Failed to create shortcut') };
  }
});

ipcMain.handle('launcher/getRunningGames', () => [...runningProcesses.keys()]);

ipcMain.handle('launcher/selectGame', async (_evt, game) => {
  // No per-game icons/thumbnails in the public build.
  return true;
});

ipcMain.handle('launcher/openGameFolder', async (_evt, game) => {
  const paths = getUserDataPaths();
  try {
    const folder = path.dirname(getGameExecutablePath(game, paths));
    const error = await shell.openPath(folder);
    return { ok: !error, error };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

async function startGameProcess(game, gameKey) {
  const paths = getUserDataPaths();
  let exePath;
  try {
    exePath = getGameExecutablePath(game, paths);
    await ensureFakeExeForGame(game, paths);
    await ensureDatabaseCache(paths.gameListPath);
    const displayName = String(game.name || path.basename(exePath));
    const proc = spawn(exePath, [displayName], {
      cwd: path.dirname(exePath),
      windowsHide: false,
      stdio: 'ignore'
    });
    const activityLifetime = new AbortController();
    runningProcesses.set(gameKey, proc);

    proc.once('exit', () => {
      activityLifetime.abort();
      if (runningProcesses.get(gameKey) !== proc) return;
      runningProcesses.delete(gameKey);
      pendingLaunches.delete(gameKey);
      sendToWindow('launcher/gameExited', { gameKey });
    });
    try {
      await once(proc, 'spawn');
    } catch (error) {
      runningProcesses.delete(gameKey);
      throw error;
    }
    proc.on('error', error => console.error(error.message));

    const catalogGame = databaseCache.games.find(item => item.id === String(game.appId || ''));
    if (catalogGame?.executables.length === 0) {
      const clientId = catalogGame.id;
      if (/^\d{17,20}$/.test(clientId)) {
        const report = message => {
          if (!activityLifetime.signal.aborted) {
            sendToWindow('launcher/presence', { name: displayName, message });
          }
        };
        publishDiscordActivity({
          clientId,
          pid: proc.pid,
          name: displayName,
          artworkUrl: catalogGame.artworkUrl,
          signal: activityLifetime.signal
        }).then(() => report('Discord accepted the Rich Presence update.'), error => report(error.message));
      } else {
        sendToWindow('launcher/presence', { name: displayName, message: 'Invalid Discord application ID.' });
      }
    }

    return { ok: true, exePath, gameKey, running: runningProcesses.get(gameKey) === proc && !proc.killed };
  } catch (error) {
    return { ok: false, exePath, error: error.message };
  }
}

ipcMain.handle('launcher/launchGame', async (_evt, game) => {
  const gameKey = makeGameKey(game);
  if (!gameKey || !game?.exe) return { ok: false, error: 'Choose a saved executable first.' };
  if (pendingLaunches.has(gameKey)) return pendingLaunches.get(gameKey);
  const existing = runningProcesses.get(gameKey);
  if (existing && !existing.killed && existing.exitCode === null) {
    return { ok: true, exePath: existing.spawnfile, gameKey, running: true, alreadyRunning: true };
  }
  const launch = startGameProcess(game, gameKey);
  pendingLaunches.set(gameKey, launch);
  try {
    return await launch;
  } finally {
    if (pendingLaunches.get(gameKey) === launch) pendingLaunches.delete(gameKey);
  }
});

async function stopGameProcess(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (!proc.killed && !proc.kill()) throw new Error('Windows could not stop the game process.');
  await once(proc, 'exit');
}

ipcMain.handle('launcher/stopGame', async (_evt, game) => {
  const requestedKey = game ? makeGameKey(game) : null;

  if (!requestedKey) {
    await Promise.all([...runningProcesses.values()].map(stopGameProcess));
    return { ok: true, stoppedAll: true };
  }

  const proc = runningProcesses.get(requestedKey);
  if (!proc) {
    return { ok: true, stopped: false, gameKey: requestedKey };
  }

  await stopGameProcess(proc);
  return { ok: true, stopped: true, gameKey: requestedKey };
});

// ───────────────────────────────────────────────────────────
// Updates
// ───────────────────────────────────────────────────────────
ipcMain.handle('update/remindLater', async () => {
  // Intentionally not persisted: the update prompt will show again on the
  // next app startup since nothing is written to disk here.
  pendingUpdateInfo = null;
  return { ok: true };
});

ipcMain.handle('update/install', async () => {
  if (!app.isPackaged) return { ok: false, error: 'Updates are only available in packaged builds.' };

  try {
    await autoUpdater.downloadUpdate();

    // When update-downloaded fires, renderer can call quitAndInstall.
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e || 'Failed to download update') };
  }
});

ipcMain.handle('update/quitAndInstall', async () => {
  if (!app.isPackaged) return { ok: false, error: 'Not packaged.' };
  try {
    autoUpdater.quitAndInstall(true, true);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e || 'Failed to install update') };
  }
});
