'use strict';

const {
  app, BrowserWindow, Tray, Menu, Notification,
  nativeImage, ipcMain, shell, dialog, safeStorage,
} = require('electron');
const path             = require('path');
const fs               = require('fs');
const os               = require('os');
const https            = require('https');
const http             = require('http');
const crypto           = require('crypto');
const { exec }         = require('child_process');
const db               = require('./db');
const achievementsLocal = require('./achievements-local');

// Chave HMAC para assinatura dos syncs — deve coincidir com SYNC_HMAC_SECRET no backend.
// O valor real é injetado pelo CI (GitHub Actions secret) antes do build.
// Em dev local: defina SYNC_HMAC_SECRET como variável de ambiente antes de rodar npm start.
const SYNC_HMAC_SECRET = process.env.SYNC_HMAC_SECRET || '__SYNC_HMAC_SECRET__';

function signCode(playerToken, code) {
  return crypto.createHmac('sha256', SYNC_HMAC_SECRET)
    .update(`${playerToken}:${code}`)
    .digest('hex');
}

// Assinatura das stats de ações (header X-Stats-Sig). Precisa montar EXATAMENTE a
// mesma string que o backend (PZ-Rank backend/src/lib/companionStats.ts →
// statsSignature/canonicalStats): chaves em ordem alfabética, "k=v" unidos por "&".
function signStats(playerToken, code, character, stats) {
  const canonical = Object.keys(stats).sort().map(k => `${k}=${String(stats[k])}`).join('&');
  return crypto.createHmac('sha256', SYNC_HMAC_SECRET)
    .update(`${playerToken}:${code}:${character}:${canonical}`)
    .digest('hex');
}

// electron-updater é inicializado dentro de app.whenReady() para evitar o bug
// onde require('electron-updater') acessa require('electron').app antes do runtime
// Electron interceptar o módulo (em dev, node_modules/electron exporta apenas o path).
let autoUpdater = null;

// Estado atual do update — começa em 'checking' para o banner aparecer ao abrir a janela.
// Em modo dev (não empacotado) começa em 'dev' para indicar que updates estão desativados.
let updateState = null;

function setUpdateState(state) {
  updateState = state;
  sendToRenderer('update-status', state);
}

function initAutoUpdater() {
  try {
    autoUpdater = require('electron-updater').autoUpdater;
  } catch (e) {
    console.error('[updater] falha ao carregar electron-updater:', e.message);
    return;
  }

  autoUpdater.autoDownload         = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.logger = {
    info:  (m) => console.log('[updater]', m),
    warn:  (m) => console.warn('[updater]', m),
    error: (m) => console.error('[updater]', m),
    debug: () => {},
  };

  autoUpdater.on('checking-for-update', () => {
    setUpdateState({ phase: 'checking' });
  });
  autoUpdater.on('update-available', (info) => {
    setUpdateState({ phase: 'available', version: info.version });
    notify('Atualização disponível!', `Versão ${info.version} pronta para download.`, 'system');
    autoUpdater.downloadUpdate();
  });
  autoUpdater.on('update-not-available', () => {
    setUpdateState({ phase: 'up-to-date' });
  });
  autoUpdater.on('download-progress', (p) => {
    setUpdateState({ phase: 'downloading', percent: Math.round(p.percent) });
  });
  autoUpdater.on('update-downloaded', (info) => {
    setUpdateState({ phase: 'downloaded', version: info.version });
    notify('Atualização pronta!', `Versão ${info.version} baixada. Clique para instalar.`, 'system');
    updateTray();
  });
  autoUpdater.on('error', (err) => {
    console.error('[updater]', err.message || String(err));
    setUpdateState({ phase: 'error', message: updateErrorMessage(err) });
  });
}

// O electron-updater põe na mensagem a resposta HTTP inteira (cabeçalhos e cookies do
// GitHub): na tela fica só o motivo, numa linha.
function updateErrorMessage(err) {
  const raw = (err && err.message) || String(err);
  if (/\b404\b/.test(raw)) return 'Página de versões não encontrada (404). Baixe a versão mais recente em pzrank.com.br.';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|ERR_INTERNET_DISCONNECTED|net::ERR_/.test(raw)) {
    return 'Sem conexão com o servidor de atualizações. O app tenta de novo mais tarde.';
  }
  const first = raw.split(/\r?\n|\\n/)[0].trim();
  return first.length > 200 ? first.slice(0, 200) + '…' : first;
}

// ── Config ────────────────────────────────────────────────────────────────

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

// Criptografa o playerToken com a API nativa do SO (DPAPI no Windows,
// Keychain no macOS, secret store no Linux). Se não disponível, retorna
// o valor em texto claro como fallback (mesma situação de antes da correção).
function encryptToken(token) {
  if (!token) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.encryptString(token).toString('base64');
    }
  } catch (e) {
    console.warn('[safeStorage] falha ao criptografar token:', e.message);
  }
  return token;
}

function decryptToken(value) {
  if (!value) return '';
  if (safeStorage.isEncryptionAvailable()) {
    try {
      return safeStorage.decryptString(Buffer.from(value, 'base64'));
    } catch {
      // Falha na descriptografia (ex: Keychain negado no Mac com app não assinado,
      // ou token de versão anterior em texto claro). Se o valor sobreviver ao
      // Buffer.from sem lançar, pode ser texto claro — tenta retornar como está.
      // Se for base64 inválido ou garbage, retorna '' para forçar novo login.
      const isLikelyPlainToken = /^[a-f0-9-]{20,}$/.test(value);
      return isLikelyPlainToken ? value : '';
    }
  }
  return value;
}

// apiUrl: selecionada automaticamente — produção quando empacotado, local em desenvolvimento.
const PROD_API_URL  = 'https://www.pzrank.com.br';
const DEV_API_URL   = 'http://localhost:3000';
const PROD_SITE_URL = 'https://www.pzrank.com.br';

// Pasta dos arquivos do mod dentro da pasta Zomboid do usuário.
// Build 42.23+ (ModStorage): todo getFileWriter de um mod vai para
// Zomboid/mod_storage/<id do mod em minúsculas>/, então o "pz_rank/" do mod vira
// Zomboid/mod_storage/pzcommunityrank/pz_rank. Até o 42.22 era Zomboid/Lua/pz_rank.
const MOD_DIR_PARTS    = ['mod_storage', 'pzcommunityrank', 'pz_rank'];

// Caminho antigo (…/Zomboid/Lua/pz_rank) → caminho do 42.23 (…/Zomboid/mod_storage/pzcommunityrank/pz_rank).
// Qualquer outro caminho escolhido pelo jogador fica como está.
function migrateLegacyWatchDir(dir) {
  if (!dir) return dir;
  const parts = path.normalize(dir).split(/[\\/]+/).filter(Boolean);
  const n = parts.length;
  if (n < 3 || parts[n - 1].toLowerCase() !== 'pz_rank' || parts[n - 2].toLowerCase() !== 'lua') return dir;
  return path.join(path.dirname(path.dirname(path.normalize(dir))), ...MOD_DIR_PARTS);
}

// Pasta antiga (…/Zomboid/Lua/pz_rank) correspondente à pasta do 42.23, se ela existir.
// Quem ainda joga no 42.22 (offline) continua gravando lá: o Companion observa as duas.
function legacyDirFor(dir) {
  if (!dir) return null;
  const parts = path.normalize(dir).split(/[\\/]+/).filter(Boolean).map(p => p.toLowerCase());
  const n = parts.length;
  if (n < 4 || parts[n - 1] !== 'pz_rank' || parts[n - 2] !== 'pzcommunityrank' || parts[n - 3] !== 'mod_storage') return null;
  const legacy = path.join(path.dirname(path.dirname(path.dirname(path.normalize(dir)))), 'Lua', 'pz_rank');
  return fs.existsSync(legacy) ? legacy : null;
}

// Pastas onde o mod pode gravar: a configurada primeiro, depois a antiga (se existir).
function modDirs() {
  const legacy = legacyDirFor(config.watchDir);
  return legacy ? [config.watchDir, legacy] : [config.watchDir];
}

// Caminho de um arquivo do mod: a versão mais recente entre as pastas; sem nenhuma, a pasta configurada.
function modFilePath(name) {
  let best = null;
  for (const dir of modDirs()) {
    const fp = path.join(dir, name);
    try {
      const mtime = fs.statSync(fp).mtimeMs;
      if (!best || mtime > best.mtime) best = { fp, mtime };
    } catch {}
  }
  return best ? best.fp : path.join(config.watchDir, name);
}

// Grava um arquivo que o mod lê (ranking, whitelist) em todas as pastas do mod.
function writeModFile(name, content) {
  const out = [];
  for (const dir of modDirs()) {
    const fp = path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fp, content, 'utf-8');
    out.push(fp);
  }
  return out;
}

// Detecta a pasta Zomboid quando o PZ roda via Proton no Linux.
// AppID do PZ = 108600. Verifica as 3 localizações padrão do Steam no Linux.
function detectProtonPath() {
  if (process.platform !== 'linux') return null;
  const home = os.homedir();
  const pfxUser = ['steamapps', 'compatdata', '108600', 'pfx', 'drive_c', 'users', 'steamuser', 'Zomboid'];
  const roots = [
    // Steam instalado via pacote nativo
    path.join(home, '.local', 'share', 'Steam', ...pfxUser),
    // Steam instalado via symlink ~/.steam
    path.join(home, '.steam', 'steam', ...pfxUser),
    // Steam instalado via Flatpak (ex: Cachy OS, SteamOS)
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam', ...pfxUser),
  ];
  const root = roots.find(p => fs.existsSync(p));
  return root ? path.join(root, ...MOD_DIR_PARTS) : null;
}

const DEFAULT_CONFIG = {
  nick:          '',
  playerToken:   '',
  playerId:      '',
  apiUrl:        app.isPackaged ? PROD_API_URL : DEV_API_URL,
  watchDir:      path.join(os.homedir(), 'Zomboid', ...MOD_DIR_PARTS),
  autostart:     false,
  notifications: 'all', // 'all' | 'errors-only' | 'none'
  savedProfiles: [], // [{ nick, playerTokenEncrypted, playerId }]
};

let config = { ...DEFAULT_CONFIG };

function loadConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(configPath(), 'utf-8'));
    delete saved.apiUrl; // apiUrl não é configurável pelo usuário — sempre usa o default
    // Migração: se o token estava em texto claro (versões anteriores),
    // descriptografa o campo novo ou mantém o plaintext como fallback.
    if (saved.playerTokenEncrypted !== undefined) {
      saved.playerToken = decryptToken(saved.playerTokenEncrypted);
      delete saved.playerTokenEncrypted;
    }
    const merged = { ...DEFAULT_CONFIG, ...saved };
    // Build 42.23 mudou a pasta dos arquivos do mod (ModStorage): migra quem ainda
    // tem o caminho antigo …/Zomboid/Lua/pz_rank salvo na configuração.
    const migrated = migrateLegacyWatchDir(merged.watchDir);
    if (migrated !== merged.watchDir) {
      console.log('[config] pasta do mod migrada para o Build 42.23:', merged.watchDir, '->', migrated);
      merged.watchDir = migrated;
      merged._watchDirMigrated = true;
    }
    return merged;
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig() {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Nunca salva o token em texto claro — usa safeStorage (criptografia do SO).
  const toSave = { ...config };
  toSave.playerTokenEncrypted = encryptToken(config.playerToken);
  delete toSave.playerToken;
  fs.writeFileSync(p, JSON.stringify(toSave, null, 2), 'utf-8');
}

// Salva o perfil ativo na lista de perfis salvos (cria ou atualiza por nick).
function saveCurrentProfileToList() {
  if (!config.nick || !config.playerToken) return;
  const profiles = config.savedProfiles || [];
  const idx      = profiles.findIndex(p => p.nick.toLowerCase() === config.nick.toLowerCase());
  const entry    = { nick: config.nick, playerTokenEncrypted: encryptToken(config.playerToken), playerId: config.playerId || '' };
  if (idx >= 0) profiles[idx] = entry; else profiles.push(entry);
  config.savedProfiles = profiles;
}

// ── State ─────────────────────────────────────────────────────────────────

let tray            = null;
let mainWindow      = null;
let watcher         = null;
let lastSync        = null;    // { ts, characterName, score }
let syncHistory     = [];      // últimos 10 syncs [ { ts, characterName, score, ok } ]
let syncStatus      = 'idle';  // 'idle' | 'syncing' | 'ok' | 'error'
let watcherError    = null;    // null = ok, string = mensagem de erro
let gameRunning     = false;   // true se ProjectZomboid64.exe está em execução
let lastRankFileTime = null;   // timestamp do último arquivo PZR processado
let modOutdated      = false;  // true quando backend retorna 426 (mod desatualizado)
// v2.6.0: versão do mod que o servidor recusou (lida de dentro do código de sync).
// Enquanto o mod gravar códigos DESSA versão, não adianta reenviar — cada envio
// voltava 426 de novo (na troca pra 2.26.0: 1.493 recusas de 36 jogadores em ~30
// min, uma a cada ~6s por jogador) e o aviso aparecia a cada vez.
let outdatedModVersion = null;
let outdatedLastTry    = 0;
let outdatedNotified   = null;   // versão já avisada (notifica 1x por versão)
const OUTDATED_RETRY_MS = 10 * 60 * 1000; // mesma versão recusada: no máx. 1 tentativa/10min
let gameJavaPid      = null;   // PID do java.exe rodando o PZ (Windows — fallback via powershell)

// Agenda de sync (não mais "um sync por escrita de arquivo"): o mod grava o
// arquivo de rank com frequência (heartbeat a cada ~5min, além de eventos como
// morte/virada de dia) - sincronizar toda vez gerava sync de rede + notificação
// repetidos demais, pesando pra jogadores com PC fraco. Agora:
//   - Watcher só guarda o conteúdo mais recente por arquivo (pendingRankContent),
//     sem sincronizar na hora.
//   - RANK_SYNC_INTERVAL_MS (10min): flush periódico de tudo que estiver pendente.
//   - Início de save: a PRIMEIRA escrita depois do jogo abrir sincroniza na hora
//     (via sessionJustStarted, resetado em applyGameRunning quando running vira true).
//   - Fechamento do jogo: flush imediato do que estiver pendente (applyGameRunning
//     quando running vira false), pra não perder o estado final da sessão.
const RANK_SYNC_INTERVAL_MS = 10 * 60_000;
const pendingRankContent = new Map(); // filePath -> conteúdo ainda não sincronizado
const lastSyncedContent  = new Map(); // filePath -> último conteúdo já sincronizado (evita reenvio igual)
let sessionJustStarted = true;        // true até a primeira escrita de rank ser sincronizada nesta sessão
let lastSandboxHash  = null;   // SHA-256 do último sandbox_config enviado com sucesso
let localStats       = {};     // { [charName]: stats } — cache em memória; não enviado ao backend

// Queue em memória — evita leitura de disco a cada getStatusPayload().
// Inicializado em app.whenReady() após loadConfig().
let _queue = [];

function historyPath() {
  return path.join(app.getPath('userData'), 'sync-history.json');
}

function loadHistory() {
  try {
    const saved = JSON.parse(fs.readFileSync(historyPath(), 'utf-8'));
    if (Array.isArray(saved)) syncHistory = saved.slice(0, 10);
  } catch { /* primeira execução — começa vazio */ }
  if (syncHistory.length > 0) lastSync = syncHistory.find(h => h.ok) ?? null;
}

function pushHistory(entry) {
  syncHistory.unshift(entry);
  if (syncHistory.length > 10) syncHistory.length = 10;
  try { fs.writeFileSync(historyPath(), JSON.stringify(syncHistory, null, 2), 'utf-8'); } catch {}
  if (entry.ok && entry.characterName) {
    db.upsertCharacter(entry.characterName, {
      status:       entry.isAlive === false ? 'dead' : 'alive',
      score:        entry.score,
      rankPosition: entry.rankPosition,
    });
    db.appendStatsHistory(entry.characterName, {
      ts:           entry.ts,
      score:        entry.score,
      rankPosition: entry.rankPosition,
    });
    sendToRenderer('characters-update', db.getCharacters());
  }
}

// ── Retry queue ───────────────────────────────────────────────────────────

const QUEUE_MAX_AGE     = 24 * 60 * 60 * 1000; // descarta após 24h
const QUEUE_MAX_RETRIES = 10;                    // descarta após 10 tentativas
const RETRY_DELAYS_MS   = [5, 10, 20, 40, 60].map(m => m * 60 * 1000); // backoff exponencial

function retryDelayFor(retries) {
  return RETRY_DELAYS_MS[Math.min(retries, RETRY_DELAYS_MS.length - 1)];
}

function queuePath() {
  return path.join(app.getPath('userData'), 'pending-syncs.json');
}

function loadQueue() {
  try { return JSON.parse(fs.readFileSync(queuePath(), 'utf-8')); } catch { return []; }
}

function saveQueue(queue) {
  _queue = queue;
  try { fs.writeFileSync(queuePath(), JSON.stringify(queue, null, 2), 'utf-8'); } catch {}
}

function enqueue(code, disqualification_reason = null) {
  if (_queue.some(i => i.code === code)) return;
  _queue.push({ code, disqualification_reason, addedAt: Date.now(), retries: 0, nextRetryAt: Date.now() + retryDelayFor(0) });
  try { fs.writeFileSync(queuePath(), JSON.stringify(_queue, null, 2), 'utf-8'); } catch {}
  console.log('[queue] adicionado:', code.slice(0, 20) + '…');
}

async function retryQueue() {
  if (!config.playerToken || modOutdated) return;
  const now   = Date.now();
  const queue = _queue;
  if (queue.length === 0) return;

  // Descarta itens expirados antes de tentar reenviar
  const valid = queue.filter(i => {
    if (now - i.addedAt > QUEUE_MAX_AGE) {
      console.warn('[queue] expirado (>24h), descartado:', i.code.slice(0, 20) + '…');
      return false;
    }
    if ((i.retries ?? 0) >= QUEUE_MAX_RETRIES) {
      console.warn('[queue] excedeu tentativas, descartado:', i.code.slice(0, 20) + '…');
      return false;
    }
    return true;
  });

  const due       = valid.filter(i => now >= (i.nextRetryAt ?? 0));
  const notDue    = valid.filter(i => now <  (i.nextRetryAt ?? 0));
  const remaining = [...notDue];
  _queue = valid; // sincroniza em memória após filtragem de expirados

  if (due.length === 0) return;
  console.log(`[queue] tentando reenviar ${due.length} item(s) (${notDue.length} aguardando backoff)`);

  for (const item of due) {
    try {
      // Sem stats de propósito: o pz_rank_stats em disco pode ser mais novo que este
      // código enfileirado. As stats seguem no próximo sync normal (são cumulativas).
      const result = await postSync(config.playerToken, item.code, item.disqualification_reason ?? null);

      const syncEntry = { ts: Date.now(), characterName: result.character_name, score: result.score, rankPosition: result.rank_position ?? null, isAlive: result.is_alive, ok: true, disqualificationReason: item.disqualification_reason ?? null };
      lastSync   = syncEntry;
      syncStatus = 'ok';
      if (modOutdated) clearModOutdated();
      // Reseta o relógio do heartbeat: o sync confirma que o mod está ativo,
      // evitando que o heartbeat dispare logo após um retry bem-sucedido da fila.
      lastRankFileTime = Date.now();
      pushHistory(syncEntry);
      notify('✓ Sync recuperado!', result.character_name
        ? `${result.character_name}  •  ${result.score ?? 0} pts`
        : 'Rank atualizado!', 'sync-ok');
      updateTray();
      sendToRenderer('status-update', getStatusPayload());
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        config.playerToken = '';
        saveConfig();
        showMainWindow();
        remaining.push(...due.slice(due.indexOf(item) + 1)); // preserva os restantes
        break;
      }
      if (err.status === 426) {
        markModOutdated(item.code);
        break;
      }
      const retries = (item.retries ?? 0) + 1;
      remaining.push({ ...item, retries, nextRetryAt: Date.now() + retryDelayFor(retries) });
      console.log(`[queue] falhou (tentativa ${retries}), próxima em ${retryDelayFor(retries) / 60000}min`);
    }
  }

  saveQueue(remaining); // atualiza _queue + disco
  sendToRenderer('status-update', getStatusPayload());
}

// ── App lifecycle ─────────────────────────────────────────────────────────

app.setName('PZ Rank Companion');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.on('second-instance', () => mainWindow && (mainWindow.show(), mainWindow.focus()));

app.whenReady().then(() => {
  config = loadConfig();
  if (config._watchDirMigrated) {
    delete config._watchDirMigrated;
    saveConfig();
    // Códigos na fila vieram da pasta antiga (antes do 42.23) e já expiraram.
    saveQueue([]);
  }
  _queue = loadQueue();
  loadHistory();
  db.init(app.getPath('userData'));
  importLegacyHistoryOnce();
  app.setAppUserModelId('com.pzrank.companion');
  createTray();
  applyAutostart();
  startWatcher();
  checkGameRunning();
  setInterval(checkGameRunning, 30_000);
  retryQueue();
  setInterval(retryQueue, 5 * 60_000);
  fetchAndWriteAllowedMods();
  setInterval(fetchAndWriteAllowedMods, 10 * 60_000); // atualiza whitelist a cada 10min
  fetchAndWriteRank();
  setInterval(fetchAndWriteRank, 15 * 60_000);         // atualiza rank a cada 15 min
  fetchAndCacheAchievementsCatalog();
  setInterval(fetchAndCacheAchievementsCatalog, 24 * 60 * 60_000); // atualiza catálogo a cada 24h

  // Heartbeat de detecção de mod removido: a cada 5min verifica se o jogo está
  // rodando mas nenhum arquivo PZR foi gerado nos últimos 30min → mod removido.
  // Threshold de 30min cobre: jogo pausado, jogador explorando sem kills/levelups,
  // ou salvamento automático sem mudança de estado (deduplicação do mod v2.3.9).
  // Mods v2.5.0+ incluem timestamp no código e sempre geram arquivo a cada 5min.
  setInterval(checkModHeartbeat, 5 * 60_000);
  setInterval(flushPendingRankSyncs, RANK_SYNC_INTERVAL_MS); // sync agendado a cada 10min
  if (!config.playerToken) showMainWindow();

  // initAutoUpdater deve ser chamado aqui (pós-whenReady) para que
  // require('electron-updater') acesse require('electron').app corretamente.
  initAutoUpdater();

  // No Linux, o auto-updater só funciona com AppImage (requer env $APPIMAGE para reescrever o arquivo).
  // Pacote DEB não suporta auto-atualização via electron-updater.
  const supportsAutoUpdate = app.isPackaged && (
    process.platform !== 'linux' || !!process.env.APPIMAGE
  );

  if (supportsAutoUpdate) {
    setUpdateState({ phase: 'checking' });
    setTimeout(() => autoUpdater && autoUpdater.checkForUpdates().catch((err) => {
      setUpdateState({ phase: 'error', message: updateErrorMessage(err) });
    }), 4000);
    setInterval(() => autoUpdater && autoUpdater.checkForUpdates().catch(() => {}), 4 * 60 * 60_000);
  } else if (app.isPackaged) {
    // Linux DEB: atualização manual pelo gerenciador de pacotes
    setUpdateState({ phase: 'up-to-date' });
  } else {
    setUpdateState({ phase: 'dev' });
  }
});

app.on('window-all-closed', (e) => e.preventDefault());

// Envia sinal ao backend para verificar se a live encerrou (fire-and-forget, timeout 5s)
async function sendLiveCheckHeartbeat(sessionEnd = false) {
  if (!config.playerToken) return;
  const body = sessionEnd
    ? { player_token: config.playerToken, session_end: true }
    : { player_token: config.playerToken, live_check: true };
  await postRequest(`${config.apiUrl}/sync/heartbeat`, body);
}

// Antes de fechar o app: sinaliza session_end ao backend para checar live encerrada.
// Usa evento before-quit para ter tempo de fazer a requisição async antes do exit.
let isQuitting = false;
app.on('before-quit', (event) => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  sendLiveCheckHeartbeat(true)
    .catch(() => {})
    .finally(() => app.exit(0));
});

// ── Tray ──────────────────────────────────────────────────────────────────

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray.png');
  let icon;
  try {
    icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) throw new Error('empty');
    // Template image no macOS: adapta automaticamente ao modo claro/escuro da menu bar
    if (process.platform === 'darwin') icon.setTemplateImage(true);
  } catch {
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip('PZ Rank Companion');
  tray.on('double-click', showMainWindow);
  // No Linux, muitos DEs não disparam 'double-click' no system tray — usa 'click' também
  if (process.platform === 'linux') tray.on('click', showMainWindow);
  updateTray();
}

function updateTray() {
  if (!tray) return;

  const statusLine = config.playerToken ? `● ${config.nick}` : '○ Não configurado';
  const gameLine   = gameRunning ? '▶ Jogo ativo' : '◻ Jogo não detectado';
  const syncLine   = lastSync ? `Último sync: ${timeAgo(lastSync.ts)}` : 'Aguardando arquivo do mod...';

  const menu = Menu.buildFromTemplate([
    { label: 'PZ Rank Companion', enabled: false },
    { type: 'separator' },
    { label: statusLine, enabled: false },
    { label: gameLine,   enabled: false },
    { label: syncLine,   enabled: false },
    { type: 'separator' },
    { label: 'Abrir',           click: showMainWindow },
    { label: 'Sincronizar agora', click: triggerManualSync, enabled: !!config.playerToken },
    { type: 'separator' },
    {
      label:   process.platform === 'win32' ? 'Iniciar com Windows' : 'Iniciar com o sistema',
      type:    'checkbox',
      checked: config.autostart,
      click:   toggleAutostart,
    },
    { type: 'separator' },
    { label: 'Sair', click: () => { watcher?.close(); app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

// ── Main window ───────────────────────────────────────────────────────────

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width:          460,
    height:         560,
    minWidth:       380,
    minHeight:      480,
    resizable:      true,
    maximizable:    true,
    title:          'PZ Rank Companion',
    icon:           path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload:             path.join(__dirname, 'preload.js'),
      contextIsolation:    true,
      nodeIntegration:     false,
      backgroundThrottling: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.setMenu(null);
  mainWindow.on('close', (e) => { e.preventDefault(); mainWindow.hide(); });
  // Envia o estado atual do update assim que o renderer estiver pronto
  mainWindow.webContents.once('did-finish-load', () => {
    if (updateState) mainWindow.webContents.send('update-status', updateState);
  });
}

// ── File watcher ──────────────────────────────────────────────────────────

function startWatcher() {
  watcher?.close();
  watcher      = null;
  watcherError = null;

  try {
    fs.mkdirSync(config.watchDir, { recursive: true });
  } catch (err) {
    watcherError = `Não foi possível acessar a pasta: ${err.message}`;
    sendToRenderer('status-update', getStatusPayload());
    return;
  }

  const chokidar = require('chokidar');
  watcher = chokidar.watch(modDirs(), {
    persistent:       true,
    ignoreInitial:    true,
    awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
  });

  watcher.on('ready', () => {
    watcherError = null;
    sendToRenderer('status-update', getStatusPayload());
  });

  const onFile = (filePath) => {
    const ext  = path.extname(filePath).toLowerCase();
    const base = path.basename(filePath);
    if (ext === '.txt' && base !== 'pz_rank_allowed_mods.txt') {
      lastRankFileTime = Date.now();
      // Captura o conteúdo imediatamente (síncrono) antes de qualquer operação async.
      // Isso fecha a janela onde um jogador poderia deletar o arquivo entre o evento
      // do watcher e a leitura efetiva, perdendo dados de violação.
      let content;
      try {
        content = fs.readFileSync(filePath, 'utf-8');
      } catch {
        console.warn('[sync] arquivo desapareceu antes da leitura:', filePath);
        return;
      }
      onRankFileWritten(content, filePath);
    } else if (ext === '.log' && base.startsWith('pz_rank_sandbox_')) {
      handleNewSandboxFile(filePath);
    } else if (ext === '.log' && base.startsWith('pz_rank_stats_')) {
      const charName = path.basename(filePath, '.log').slice('pz_rank_stats_'.length);
      handleNewStatsFile(filePath, charName);
    } else if (base === 'pz_rank_saves.json' || base === 'pz_rank_saves.log') {
      handleNewSavesManifest(filePath);
    }
  };
  watcher.on('add',    onFile);
  watcher.on('change', onFile);

  watcher.on('error', (err) => {
    watcherError = err.message;
    console.error('[watcher]', err);
    sendToRenderer('status-update', getStatusPayload());
  });
}

// ── Sync ──────────────────────────────────────────────────────────────────

async function triggerManualSync() {
  if (!config.playerToken) return { success: false, error: 'Jogador não conectado.' };
  try {
    const files = modDirs().flatMap(dir => fs.readdirSync(dir)
      .filter(f => f.endsWith('.txt') && f !== 'pz_rank_allowed_mods.txt')
      .map(f => { const fp = path.join(dir, f); return { fp, mtime: fs.statSync(fp).mtimeMs }; }))
      .sort((a, b) => b.mtime - a.mtime);
    if (files.length === 0) return { success: false, error: 'Nenhum arquivo de rank encontrado na pasta.' };
    const content = fs.readFileSync(files[0].fp, 'utf-8');
    // Marca como ja sincronizado pra o flush periodico de 10min nao reenviar
    // o mesmo conteudo logo em seguida.
    lastSyncedContent.set(files[0].fp, content);
    pendingRankContent.delete(files[0].fp);
    const result  = await handleNewRankFileContent(content, files[0].fp);
    return result?.ok === false
      ? { success: false, error: result.error || 'Falha no sync.' }
      : { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Lê a versão do mod de dentro do código PZRX (campo 11 do payload). O código é só
// ofuscado (XOR com chave fixa — a mesma do mod RankCode.lua e do backend
// decoder.ts), não é segredo. Retorna null se não conseguir ler.
const PZR_XOR_KEY = 'PZRank-Community-2026-Key!';
function modVersionFromCode(code) {
  try {
    const m = /^PZRX\d:([\s\S]+)$/.exec(String(code || '').trim());
    if (!m) return null;
    const data = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    const key  = Buffer.from(PZR_XOR_KEY, 'utf8');
    const out  = Buffer.allocUnsafe(data.length);
    for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key[i % key.length];
    const parts = out.toString('latin1').split('|');
    if (parts[0] !== 'PZR') return null;
    const v = (parts[11] || '').trim();
    return /^\d+(\.\d+)*$/.test(v) ? v : null;
  } catch { return null; }
}

// Servidor recusou por mod desatualizado (HTTP 426).
function markModOutdated(code) {
  modOutdated        = true;
  outdatedModVersion = modVersionFromCode(code);
  outdatedLastTry    = Date.now();
  saveQueue([]); // descarta a fila: códigos do mod antigo nunca vão passar
  const key = outdatedModVersion || '?';
  if (outdatedNotified !== key) {
    outdatedNotified = key;
    notify('⚠ Mod desatualizado', 'Atualize o mod PZ Community Rank na Oficina da Steam (feche e abra o jogo para a Steam atualizar).', 'system');
  }
}

function clearModOutdated() {
  modOutdated = false;
  outdatedModVersion = null;
  outdatedNotified = null;
}

function extractCodeFromContent(content) {
  try {
    const lines = content.split('\n').map(l => l.trim());

    // Localiza o índice do último código PZRX (qualquer versão não-legacy: PZRX2..PZRX5+)
    let lastCodeIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^PZRX[2-9]:/.test(lines[i])) { lastCodeIdx = i; break; }
    }

    if (lastCodeIdx >= 0) {
      // Procura a linha "Motivo    :" no mesmo bloco (entre o header anterior e o código)
      let disqualification_reason = null;
      for (let i = lastCodeIdx - 1; i >= 0; i--) {
        if (lines[i].startsWith('Motivo    :')) {
          const val = lines[i].slice('Motivo    :'.length).trim();
          if (val) disqualification_reason = val;
          break;
        }
        if (lines[i].startsWith('=== PZ Community Rank ===')) break;
      }
      return { code: lines[lastCodeIdx], legacy: false, disqualification_reason };
    }

    const pzrx1 = lines.filter(l => l.startsWith('PZRX1:'));
    if (pzrx1.length > 0) return { code: pzrx1[pzrx1.length - 1], legacy: true };
    return null;
  } catch {
    return null;
  }
}

// Chamado a cada escrita de arquivo de rank detectada pelo watcher (ver
// comentário de pendingRankContent acima pra explicação da agenda). Guarda o
// conteúdo mais recente; só sincroniza na hora se for a primeira escrita desta
// sessão (início do save) - o resto fica pendente pro flush periódico/de saída.
//
// Exceção: enquanto modOutdated=true, qualquer escrita sincroniza na hora, sem
// esperar os até 10min do flush periódico. Sem isso, um jogador que acabasse de
// atualizar o mod (ou desse fechar/abrir o jogo rápido o bastante pra escapar do
// polling de 30s do checkGameRunning, que então nunca reseta sessionJustStarted)
// ficava com o aviso de "mod desatualizado" bem depois de já estar tudo certo,
// até algo forçar uma sincronização manual.
function onRankFileWritten(content, filePath) {
  // Mod desatualizado e o código novo ainda é da MESMA versão recusada: não envia
  // (voltaria 426 de novo). Guarda como pendente — o flush de 10min ainda tenta,
  // cobrindo o caso de o servidor baixar a versão mínima. Versão diferente (jogador
  // atualizou o mod) → sincroniza na hora, como antes.
  if (modOutdated && outdatedModVersion) {
    const v = modVersionFromCode(extractCodeFromContent(content)?.code);
    if (v === outdatedModVersion && Date.now() - outdatedLastTry < OUTDATED_RETRY_MS) {
      pendingRankContent.set(filePath, content);
      return;
    }
  }
  if (sessionJustStarted || modOutdated) {
    sessionJustStarted = false;
    lastSyncedContent.set(filePath, content);
    pendingRankContent.delete(filePath);
    handleNewRankFileContent(content, filePath);
    return;
  }
  pendingRankContent.set(filePath, content);
}

// Sincroniza tudo que estiver pendente (conteúdo diferente do último já
// enviado). Usado pelo timer de 10min e no fechamento do jogo.
function flushPendingRankSyncs() {
  for (const [filePath, content] of pendingRankContent) {
    pendingRankContent.delete(filePath);
    if (lastSyncedContent.get(filePath) === content) continue; // nada mudou
    lastSyncedContent.set(filePath, content);
    handleNewRankFileContent(content, filePath);
  }
}

async function handleNewRankFileContent(content, filePath) {
  console.log('[sync] processando arquivo:', filePath);

  if (!config.playerToken) {
    notify('PZ Rank', 'Arquivo detectado — configure o jogador no app.', 'system');
    showMainWindow();
    return { ok: false, error: 'Jogador não conectado.' };
  }

  const extracted = extractCodeFromContent(content);
  if (!extracted) { console.warn('[sync] nenhum código encontrado no arquivo'); return { ok: false, error: 'Nenhum código encontrado no arquivo.' }; }
  if (extracted.legacy) {
    console.warn('[sync] código PZRX1 detectado — mod desatualizado');
    notify('⚠ Mod desatualizado', 'Atualize o mod PZ Rank para sincronizar automaticamente.', 'sync-error');
    return { ok: false, error: 'Mod desatualizado (PZRX1).' };
  }
  const code                   = extracted.code;
  const disqualification_reason = extracted.disqualification_reason ?? null;
  const charName               = charNameFromFilePath(filePath);
  const heatmap_delta          = readHeatmapDelta(charName);
  const statsFile              = readStatsFile(charName);

  syncStatus = 'syncing';
  sendToRenderer('status-update', getStatusPayload());

  try {
    const result = await postSync(config.playerToken, code, disqualification_reason, heatmap_delta, statsFile);


    const syncEntry = { ts: Date.now(), characterName: result.character_name, score: result.score, rankPosition: result.rank_position ?? null, isAlive: result.is_alive, ok: true, disqualificationReason: disqualification_reason ?? null };
    lastSync   = syncEntry;
    syncStatus = 'ok';
    if (modOutdated) clearModOutdated();
    pushHistory(syncEntry);

    const body = result.character_name
      ? `${result.character_name}  •  ${result.score ?? 0} pts`
      : 'Rank atualizado!';
    notify('✓ Rank sincronizado!', body, 'sync-ok');

    trySendSandboxForCharacter(result.character_name).catch(() => {});

    updateTray();
    sendToRenderer('status-update', getStatusPayload());
    return { ok: true };
  } catch (err) {
    syncStatus = 'error';
    pushHistory({ ts: Date.now(), characterName: null, score: null, ok: false, error: err.message });
    console.error('[sync] erro:', err.message);

    if (err.status === 401 || err.status === 403) {
      config.playerToken = '';
      saveConfig();
      showMainWindow();
      notify('✗ Sessão expirada', 'Reconecte o jogador no app.', 'system');
    } else if (err.status === 426) {
      markModOutdated(code);
    } else if (err.status === 409 && err.body?.code === 'PLAYER_REMOVED') {
      saveQueue([]); // descarta fila: sync nunca vai passar enquanto moderador não reativar
      notify('✗ Personagem removido do rank', 'Contate um moderador para reativação.', 'system');
    } else {
      enqueue(code, disqualification_reason);
      notify('✗ Falha no sync', 'Salvo na fila — será reenviado automaticamente.', 'sync-error');
    }

    updateTray();
    sendToRenderer('status-update', getStatusPayload());
    return { ok: false, error: err.message };
  }
}

// ── Sandbox sync ─────────────────────────────────────────────────────────────

// Replica o sanitizeName do Lua: remove chars inválidos e troca espaços por _
function sanitizeCharName(name) {
  if (!name) return 'Sobrevivente';
  const s = name.replace(/[<>:"/\\|?*]/g, '').replace(/\s+/g, '_');
  return s || 'Sobrevivente';
}

// Após o rank sync ter sucesso, tenta enviar o arquivo sandbox do mesmo personagem.
// Garante que a entrada já existe no DB quando o sandbox chega — evita a race condition
// onde sandbox e rank são gerados ao mesmo tempo e o sandbox POST chega primeiro.
async function trySendSandboxForCharacter(characterName) {
  const safeName    = sanitizeCharName(characterName);
  const sandboxPath = modFilePath(`pz_rank_sandbox_${safeName}.log`);
  if (!fs.existsSync(sandboxPath)) return;
  console.log('[sandbox] enviando após rank sync:', sandboxPath);
  await handleNewSandboxFile(sandboxPath);
}

async function handleNewSandboxFile(filePath) {
  console.log('[sandbox] arquivo detectado:', filePath);
  if (!config.playerToken) return;

  let sandboxData;
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    sandboxData = JSON.parse(content);
  } catch (err) {
    console.error('[sandbox] erro ao ler/parsear:', err.message);
    return;
  }

  if (!sandboxData || sandboxData.type !== 'sandbox_config') {
    console.warn('[sandbox] ignorado — type !== sandbox_config');
    return;
  }

  // Não reenvia se o conteúdo não mudou desde o último envio bem-sucedido
  const hash = crypto.createHash('sha256').update(JSON.stringify(sandboxData)).digest('hex');
  if (hash === lastSandboxHash) {
    console.log('[sandbox] sem alterações — ignorado');
    return;
  }

  try {
    await postSandbox(config.playerToken, sandboxData);
    lastSandboxHash = hash;
    console.log('[sandbox] enviado com sucesso');
  } catch (err) {
    // Sandbox é best-effort — falha silenciosa, nao afeta o rank
    console.error('[sandbox] falha ignorada:', err.message);
  }
}

function handleNewStatsFile(filePath, charName) {
  if (!charName) return;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!data || data.type !== 'rank_stats' || !data.stats) {
      console.warn('[stats] ignorado — formato inválido:', filePath);
      return;
    }
    localStats[charName] = data.stats;
    console.log('[stats] carregado para', charName, '—', Object.keys(data.stats).length, 'campos');

    // Persiste stats no registro mais recente de stats_history e avalia conquistas
    db.updateStatsJson(charName, JSON.stringify(data.stats));
    const char     = db.getCharacters().find(c => c.char_name === charName);
    const kills    = char?.kills || 0;
    const newUnlocks = achievementsLocal.evaluate(charName, data.stats, kills, {});
    for (const ach of newUnlocks) {
      const tierLabel = ach.tier ? ` [${ach.tier}]` : '';
      notify(`🏆 Conquista desbloqueada!${tierLabel}`, ach.name || ach.slug, 'system');
      console.log('[achievements] nova conquista:', ach.slug, 'para', charName);
    }
    if (newUnlocks.length > 0) sendToRenderer('characters-update', db.getCharacters());
  } catch (err) {
    console.error('[stats] erro ao ler:', filePath, err.message);
  }
}

function handleNewSavesManifest(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!data || data.type !== 'rank_saves' || !Array.isArray(data.characters)) return;
    for (const c of data.characters) {
      if (!c.name) continue;
      db.upsertCharacter(c.name, { status: c.status });
    }
    console.log('[saves] manifesto processado:', data.characters.length, 'personagem(ns)');
    sendToRenderer('characters-update', db.getCharacters());
  } catch (err) {
    console.error('[saves] erro ao ler manifesto:', err.message);
  }
}

// Importa sync-history.json legado para o banco SQLite (executado uma vez no primeiro boot após Fase 3)
function importLegacyHistoryOnce() {
  try {
    const flagPath = path.join(app.getPath('userData'), '.legacy-history-imported');
    if (fs.existsSync(flagPath)) return;
    const saved = JSON.parse(fs.readFileSync(historyPath(), 'utf-8'));
    if (Array.isArray(saved) && saved.length > 0) {
      const n = db.importLegacyHistory(saved);
      console.log('[db] histórico legado importado:', n, 'entradas');
    }
    fs.writeFileSync(flagPath, '1', 'utf-8');
  } catch { /* sem histórico anterior — ignora */ }
}

// Busca definições de conquistas do backend e cacheia no banco local
async function fetchAndCacheAchievementsCatalog() {
  const AGE_24H = 24 * 60 * 60 * 1000;
  if (db.getCatalogAge() < AGE_24H) return; // ainda fresco
  try {
    const result = await getRequest(`${config.apiUrl}/achievements`);
    const list   = result.achievements ?? result ?? [];
    if (Array.isArray(list) && list.length > 0) {
      db.upsertCatalog(list);
      console.log('[achievements] catálogo atualizado:', list.length, 'conquistas');
    }
  } catch (err) {
    console.warn('[achievements] falha ao buscar catálogo:', err.message);
  }
}

function postSandbox(playerToken, sandboxData) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ player_token: playerToken, sandbox_config: sandboxData });
    const u    = new URL(config.apiUrl + '/sync/sandbox');
    const lib  = u.protocol === 'https:' ? https : http;
    const req  = lib.request(
      {
        hostname: u.hostname,
        port:     u.port || (u.protocol === 'https:' ? 443 : 80),
        path:     u.pathname,
        method:   'POST',
        headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...companionHeaders() },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json);
            const err  = new Error(json.error || ('HTTP ' + res.statusCode));
            err.status = res.statusCode;
            err.body   = json;
            reject(err);
          } catch { reject(new Error('Resposta invalida do servidor')); }
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(15_000, () => { req.destroy(); reject(new Error('Timeout (15s)')); });
    req.write(body);
    req.end();
  });
}

// Detecta se o mod foi removido: jogo rodando há 30min+ sem gerar arquivos PZR.
// Envia sinal ao backend para desclassificar a run ativa do jogador.
// Após disparar, limpa lastRankFileTime para exigir novo arquivo antes de disparar de novo.
async function checkModHeartbeat() {
  if (!config.playerToken || !gameRunning) return;
  if (!lastRankFileTime) return; // nunca viu arquivo — pode ser primeira execução
  const silentMs = Date.now() - lastRankFileTime;
  if (silentMs < 30 * 60_000) return; // menos de 30min sem arquivo — ainda ok

  // Limpa para não disparar novamente até que o mod gere um novo arquivo
  lastRankFileTime = null;

  try {
    await postRequest(`${config.apiUrl}/sync/heartbeat`, {
      player_token:    config.playerToken,
      no_mod_detected: true,
    });
    console.log('[heartbeat] Mod removido detectado — run desclassificada pelo backend.');
    sendToRenderer('status-update', getStatusPayload());
  } catch (err) {
    console.error('[heartbeat] Falha ao enviar sinal de mod removido:', err.message);
  }
}

// Busca o ranking público no backend e escreve pz_rank_rank.log na watchDir
// para que o mod Lua possa exibir a tabela in-game via RankListUI.
// Formato: linhas "pos|nick|charName|score|profession|timeStr|kills" (# = comentário).
// Usa /sync/rank-summary em vez de /entries — payload ~80% menor, só campos necessários.
async function fetchAndWriteRank() {
  try {
    const url    = `${config.apiUrl}/sync/rank-summary`;
    const result = await getRequest(url);
    // rank-summary já retorna só entradas vivas e aprovadas, ordenadas por score
    const entries = Array.isArray(result) ? result : [];

    const sanitize = (v) => String(v ?? '').replace(/\|/g, ' ').replace(/\n/g, ' ');

    const lines = [
      '# PZ Community Rank',
      `# updated:${new Date().toISOString()}`,
    ];
    entries.forEach((e, i) => {
      lines.push([
        i + 1,
        sanitize(e.name || e.character_name),
        sanitize(e.character_name),
        e.score  ?? 0,
        sanitize(e.profession),
        sanitize(e.time_str),
        e.kills  ?? 0,
      ].join('|'));
    });

    const outPath = writeModFile('pz_rank_rank.log', lines.join('\n') + '\n').join(', ');
    console.log(`[rank] arquivo atualizado: ${entries.length} entradas -> ${outPath}`);
  } catch (err) {
    console.warn('[rank] falha ao buscar ranking:', err.message);
  }
}

// Busca a lista de mods permitidos no backend e escreve pz_rank_allowed_mods.txt
// na pasta watchDir para que o mod Lua possa ler via getFileReader.
async function fetchAndWriteAllowedMods() {
  try {
    const url    = `${config.apiUrl}/sync/allowed-mods`;
    const result = await getRequest(url);
    const mods   = (result.mods ?? []).filter(m => m.mod_id);

    const lines = [
      '# PZ Community Rank - whitelist de mods permitidos',
      `# Atualizado: ${new Date().toISOString()}`,
      '',
    ];
    for (const m of mods) {
      lines.push((m.is_required ? 'REQUIRE:' : 'ALLOW:') + m.mod_id);
    }

    const outPath = writeModFile('pz_rank_allowed_mods.txt', lines.join('\n') + '\n').join(', ');
    console.log(`[mods] whitelist atualizada: ${mods.length} mod(s) -> ${outPath}`);
    return { success: true, count: mods.length };
  } catch (err) {
    console.warn('[mods] falha ao buscar allowed-mods:', err.message);
    return { success: false, error: err.message };
  }
}

// Deriva o nome sanitizado do personagem a partir do caminho do arquivo .txt.
// ex: pz_rank_Liana.txt → "Liana"
function charNameFromFilePath(filePath) {
  const base = path.basename(filePath, '.txt');
  return base.startsWith('pz_rank_') ? base.slice('pz_rank_'.length) : null;
}

// Tenta ler o arquivo de heatmap delta correspondente ao personagem.
// Retorna array de pontos ou null se ausente/inválido.
// Lê as stats de ações do personagem (pz_rank_stats_<char>.log, gravado pelo mod
// no mesmo momento do arquivo de rank). Enviadas junto do sync desde a v2.5.0 —
// o código PZRX9 slim não carrega mais esses contadores, então sem isso o site
// nunca recebia ações (casas saqueadas, refeições...) nem liberava essas conquistas.
// Retorna { character, stats } ou null se ausente/inválido (o sync segue sem stats).
function readStatsFile(charName) {
  if (!charName) return null;
  const statsPath = modFilePath(`pz_rank_stats_${charName}.log`);
  try {
    const data = JSON.parse(fs.readFileSync(statsPath, 'utf-8'));
    if (!data || data.type !== 'rank_stats' || typeof data.character !== 'string') return null;
    if (!data.stats || typeof data.stats !== 'object' || Array.isArray(data.stats)) return null;
    return { character: data.character, stats: data.stats };
  } catch { return null; }
}

function readHeatmapDelta(charName) {
  if (!charName) return null;
  const heatmapPath = modFilePath(`pz_rank_heatmap_${charName}.log`);
  try {
    const data = JSON.parse(fs.readFileSync(heatmapPath, 'utf-8'));
    return Array.isArray(data) && data.length > 0 ? data : null;
  } catch { return null; }
}

function postSync(playerToken, code, disqualificationReason = null, heatmapDelta = null, statsFile = null) {
  return new Promise((resolve, reject) => {
    const payload = { player_token: playerToken, code };
    if (disqualificationReason) payload.disqualification_reason = disqualificationReason;
    if (heatmapDelta && heatmapDelta.length > 0) payload.heatmap_delta = heatmapDelta;
    const headers = { 'Content-Type': 'application/json', 'X-Code-Sig': signCode(playerToken, code), ...companionHeaders() };
    if (statsFile) {
      payload.stats           = statsFile.stats;
      payload.stats_character = statsFile.character;
      headers['X-Stats-Sig']  = signStats(playerToken, code, statsFile.character, statsFile.stats);
    }
    const body = JSON.stringify(payload);
    headers['Content-Length'] = Buffer.byteLength(body);
    const u    = new URL(config.apiUrl + '/sync/update');
    const lib  = u.protocol === 'https:' ? https : http;

    const req = lib.request(
      {
        hostname: u.hostname,
        port:     u.port || (u.protocol === 'https:' ? 443 : 80),
        path:     u.pathname,
        method:   'POST',
        headers,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (res.statusCode === 200 || res.statusCode === 201) return resolve(json);
            const err = new Error(json.error || `HTTP ${res.statusCode}`);
            err.status = res.statusCode;
            err.body   = json;
            reject(err);
          } catch {
            reject(new Error('Resposta inválida do servidor'));
          }
        });
      },
    );

    req.on('error', reject);
    req.setTimeout(10_000, () => { req.destroy(); reject(new Error('Timeout (10s)')); });
    req.write(body);
    req.end();
  });
}

// ── IPC handlers ──────────────────────────────────────────────────────────

ipcMain.handle('get-status', () => getStatusPayload());

ipcMain.handle('get-config', () => ({
  nick:          config.nick,
  watchDir:      config.watchDir,
  autostart:     config.autostart,
  notifications: config.notifications || 'all',
  savedProfiles: (config.savedProfiles || []).map(p => ({ nick: p.nick, playerId: p.playerId || '' })),
}));

ipcMain.handle('lookup-player', async (_, nick) => {
  try {
    const url    = `${config.apiUrl}/sync/lookup?nick=${encodeURIComponent(nick)}`;
    const result = await getRequest(url);
    if (!result.player_token) throw new Error(result.error || 'Jogador não encontrado ou não aprovado');
    saveCurrentProfileToList();
    config.nick        = nick;
    config.playerToken = result.player_token;
    if (result.player_id) config.playerId = result.player_id;
    saveCurrentProfileToList();
    saveConfig();
    updateTray();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('login-player', async (_, { email, password }) => {
  try {
    const result = await postRequest(`${config.apiUrl}/auth/player/login`, { email, password });
    if (!result.player_token) throw new Error(result.error || 'Credenciais inválidas.');
    saveCurrentProfileToList();
    config.nick        = result.nick || email;
    config.playerToken = result.player_token;
    config.playerId    = result.player_id || '';
    saveCurrentProfileToList();
    saveConfig();
    updateTray();
    return { success: true, nick: result.nick };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('save-settings', (_, { watchDir, notifications }) => {
  const dirChanged = watchDir && watchDir !== config.watchDir;
  if (watchDir) config.watchDir = watchDir;
  if (notifications !== undefined) config.notifications = notifications;
  saveConfig();
  if (dirChanged) startWatcher(); // só reinicia watcher se a pasta mudou
  updateTray();
  return { success: true };
});

ipcMain.handle('toggle-autostart', (_, enabled) => {
  config.autostart = enabled;
  saveConfig();
  applyAutostart();
  updateTray();
  return { success: true };
});

ipcMain.handle('disconnect', () => {
  saveCurrentProfileToList(); // salva antes de limpar
  config.nick        = '';
  config.playerToken = '';
  config.playerId    = '';
  saveConfig();
  updateTray();
  sendToRenderer('status-update', getStatusPayload());
  return { success: true };
});

ipcMain.handle('open-external', (_, url) => shell.openExternal(url));

ipcMain.handle('open-site', () => shell.openExternal(PROD_SITE_URL));

ipcMain.handle('open-profile', () => {
  if (config.playerId) shell.openExternal(`${PROD_SITE_URL}/player/${config.playerId}`);
});

ipcMain.handle('manual-sync', () => triggerManualSync());

ipcMain.handle('sync-allowed-mods', () => fetchAndWriteAllowedMods());

ipcMain.handle('clear-history', () => {
  syncHistory = [];
  lastSync    = null;
  try { fs.writeFileSync(historyPath(), '[]', 'utf-8'); } catch {}
  sendToRenderer('status-update', getStatusPayload());
  return { success: true };
});

ipcMain.handle('clear-queue', () => {
  saveQueue([]);
  sendToRenderer('status-update', getStatusPayload());
  return { success: true };
});

ipcMain.handle('switch-profile', (_, nick) => {
  const profiles = config.savedProfiles || [];
  const profile  = profiles.find(p => p.nick.toLowerCase() === nick.toLowerCase());
  if (!profile) return { success: false, error: 'Perfil não encontrado.' };
  saveCurrentProfileToList();
  config.nick        = profile.nick;
  config.playerToken = decryptToken(profile.playerTokenEncrypted);
  config.playerId    = profile.playerId || '';
  saveConfig();
  updateTray();
  sendToRenderer('status-update', getStatusPayload());
  return { success: true };
});

ipcMain.handle('remove-profile', (_, nick) => {
  config.savedProfiles = (config.savedProfiles || []).filter(
    p => p.nick.toLowerCase() !== nick.toLowerCase(),
  );
  saveConfig();
  return { success: true };
});

ipcMain.handle('get-characters', () => db.getCharacters());

ipcMain.handle('get-character-detail', (_, charName) => db.getCharacterDetail(charName));

ipcMain.handle('check-for-updates', async () => {
  if (!app.isPackaged || !autoUpdater) {
    sendToRenderer('update-status', { phase: 'dev' });
    return;
  }
  try { await autoUpdater.checkForUpdates(); }
  catch (err) { sendToRenderer('update-status', { phase: 'error', message: updateErrorMessage(err) }); }
});

ipcMain.handle('install-update', () => {
  if (autoUpdater) autoUpdater.quitAndInstall(false, true);
});

ipcMain.handle('get-app-version',    () => app.getVersion());
ipcMain.handle('get-update-status', () => updateState);

ipcMain.handle('get-catalog', () => db.getCatalog());

ipcMain.handle('export-character-data', async (_, charName, format) => {
  const detail = db.getCharacterDetail(charName);
  if (!detail) return { success: false, error: 'Personagem não encontrado' };

  const safeName = charName.replace(/[^a-zA-Z0-9_\-]/g, '_');
  const datePart = new Date().toISOString().slice(0, 10);
  const ext      = format === 'csv' ? 'csv' : 'json';

  const result = await dialog.showSaveDialog(mainWindow || undefined, {
    title:       `Exportar dados — ${charName}`,
    defaultPath: `${safeName}_${datePart}.${ext}`,
    filters:     format === 'csv'
      ? [{ name: 'CSV',  extensions: ['csv']  }]
      : [{ name: 'JSON', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePath) return { success: false };

  try {
    if (format === 'csv') {
      const lines = ['ts,score,rank_position'];
      for (const h of (detail.history || [])) {
        lines.push([h.ts, h.score ?? '', h.rank_position ?? ''].join(','));
      }
      fs.writeFileSync(result.filePath, lines.join('\n'), 'utf-8');
    } else {
      fs.writeFileSync(result.filePath, JSON.stringify({ charName, ...detail }, null, 2), 'utf-8');
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('pick-folder', async () => {
  const defaultPath = fs.existsSync(config.watchDir) ? config.watchDir : os.homedir();
  const result = await dialog.showOpenDialog(mainWindow || undefined, {
    properties:  ['openDirectory'],
    title:       'Selecione a pasta dos arquivos do mod PZ Rank',
    defaultPath,
  });
  if (!result.canceled && result.filePaths.length > 0) {
    config.watchDir = result.filePaths[0];
    saveConfig();
    startWatcher();
    return { success: true, path: config.watchDir };
  }
  return { success: false };
});

ipcMain.handle('use-proton-path', (_, protonPath) => {
  // No 42.23 a pasta do mod só existe depois do primeiro arquivo gravado: basta a pasta Zomboid existir.
  if (!protonPath || !fs.existsSync(path.resolve(protonPath, '..', '..', '..'))) return { success: false, error: 'Caminho Proton não encontrado.' };
  config.watchDir = protonPath;
  saveConfig();
  startWatcher();
  sendToRenderer('status-update', getStatusPayload());
  return { success: true, path: protonPath };
});

// ── Helpers ───────────────────────────────────────────────────────────────

function getStatusPayload() {
  return {
    connected:      !!config.playerToken,
    nick:           config.nick,
    syncStatus,
    lastSync,
    syncHistory,
    pendingQueue:   _queue.length,
    watchDir:       config.watchDir,
    watchDirExists: fs.existsSync(config.watchDir),
    protonPath:     detectProtonPath(),
    watcherError,
    gameRunning,
    hasProfile:     !!config.playerId,
    notifications:  config.notifications || 'all',
    modOutdated,
  };
}

function sendToRenderer(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
}

// Versão do app em toda chamada ao site (v2.7.0): o site passa a saber quem está num
// Companion antigo e avisa no perfil do jogador. Antes disso, não havia como achar quem
// ficou preso na v2.6.0, cujo atualizador automático parou de funcionar.
function companionHeaders() {
  return { 'X-Companion-Version': app.getVersion() };
}

function getRequest(url) {
  return new Promise((resolve, reject) => {
    const u   = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    lib.get(url, { headers: companionHeaders() }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
          else { const e = new Error(json.error || `HTTP ${res.statusCode}`); e.status = res.statusCode; reject(e); }
        } catch { reject(new Error('Resposta inválida')); }
      });
    }).on('error', reject);
  });
}

function postRequest(url, body) {
  return new Promise((resolve, reject) => {
    const u       = new URL(url);
    const lib     = u.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const options = {
      hostname: u.hostname,
      path:     u.pathname + u.search,
      port:     u.port || (u.protocol === 'https:' ? 443 : 80),
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...companionHeaders() },
    };
    const req = lib.request(options, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
          else { const e = new Error(json.error || `HTTP ${res.statusCode}`); e.status = res.statusCode; reject(e); }
        } catch { reject(new Error('Resposta inválida')); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// type: 'sync-ok' | 'sync-error' | 'system'
// 'system' sempre mostra; 'sync-ok' bloqueado por 'errors-only'/'none'; 'sync-error' bloqueado por 'none'
function notify(title, body, type = 'sync-ok') {
  if (!Notification.isSupported()) return;
  const n = config.notifications || 'all';
  if (n === 'none'        && type !== 'system') return;
  if (n === 'errors-only' && type !== 'sync-error' && type !== 'system') return;
  new Notification({ title, body }).show();
}

function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'agora mesmo';
  const m = Math.floor(s / 60);
  if (m < 60) return `há ${m} min`;
  return `há ${Math.floor(m / 60)}h`;
}

function applyAutostart() {
  app.setLoginItemSettings({ openAtLogin: config.autostart, name: 'PZ Rank Companion' });
}

function toggleAutostart() {
  config.autostart = !config.autostart;
  saveConfig();
  applyAutostart();
  updateTray();
}

function checkGameRunning() {
  if (process.platform === 'darwin' || process.platform === 'linux') {
    // macOS e Linux — pgrep -x verifica nome exato; -f verifica a linha de comando completa.
    exec('pgrep -x "ProjectZomboid64"', (err, stdout) => {
      if (!err && stdout.trim()) { applyGameRunning(true); return; }
      exec('pgrep -f "ProjectZomboid"', (_e, out) => applyGameRunning(!!out.trim()));
    });
    return;
  }
  // Windows — Steam launch: ProjectZomboid64.exe visível no tasklist.
  // Bat file / modo janela: wrapper .exe não aparece — processo real é
  // java.exe em <pasta do PZ>/jre64/bin/java.exe.
  exec('tasklist /FI "IMAGENAME eq ProjectZomboid64.exe" /NH /FO CSV 2>NUL', (err, stdout) => {
    if (!err && stdout.toLowerCase().includes('projectzomboid64.exe')) {
      gameJavaPid = null; // jogo detectado via .exe — limpa PID de sessão anterior
      applyGameRunning(true);
      return;
    }
    if (gameJavaPid) {
      // PID de java.exe salvo da detecção anterior: verificação por PID (evita spawnar PowerShell).
      // tasklist por PID é ~10x mais rápido que Get-Process via PowerShell.
      exec(`tasklist /FI "PID eq ${gameJavaPid}" /NH /FO CSV 2>NUL`, (_e, out) => {
        if (!_e && out.toLowerCase().includes('java.exe')) {
          applyGameRunning(true);
        } else {
          gameJavaPid = null; // java sumiu — jogo fechado
          applyGameRunning(false);
        }
      });
      return;
    }
    // Fallback PowerShell: só roda quando não há PID em cache (primeira detecção via java.exe).
    // Extrai o PID junto com a detecção para usar nas verificações seguintes.
    exec(
      'powershell -NoProfile -NonInteractive -Command "$p = Get-Process java -ErrorAction SilentlyContinue | Where-Object { $_.Path -like \'*ProjectZomboid*\' } | Select-Object -First 1; if ($p) { \'found:\' + $p.Id }"',
      (_e, out) => {
        const trimmed = out.trim();
        if (trimmed.startsWith('found:')) {
          const pid = parseInt(trimmed.slice('found:'.length), 10);
          if (!isNaN(pid)) gameJavaPid = pid;
          applyGameRunning(true);
        } else {
          applyGameRunning(false);
        }
      },
    );
  });
}

function applyGameRunning(running) {
  if (running !== gameRunning) {
    gameRunning = running;
    // Modo jogo: enquanto PZ está rodando, reduz o Chromium para 1fps.
    // Elimina a disputa de CPU entre o renderer do Electron e o jogo.
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.setFrameRate(running ? 1 : 60);
    }
    if (running) {
      // Jogo acabou de abrir: a proxima escrita de rank (inicio do save)
      // sincroniza na hora, em vez de esperar o flush periodico de 10min.
      sessionJustStarted = true;
    } else {
      // Jogo acabou de fechar: verifica se a live do jogador encerrou e
      // sincroniza qualquer coisa que ainda estivesse pendente, pra nao
      // perder o estado final da sessao ate o proximo flush de 10min.
      sendLiveCheckHeartbeat(false).catch(() => {});
      flushPendingRankSyncs();
    }
    updateTray();
    sendToRenderer('status-update', getStatusPayload());
  }
}