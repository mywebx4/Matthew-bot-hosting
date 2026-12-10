const express = require("express");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const { execFile, spawn } = require("child_process");
const AdmZip = require("adm-zip");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 10000;
const WORKER_API_KEY = process.env.WORKER_API_KEY;
const RUNNER_TOKEN = process.env.RUNNER_TOKEN || WORKER_API_KEY || "";
const WORK_ROOT = "/tmp/bots";
const CLEANUP_INTERVAL_MS = Number(process.env.CLEANUP_INTERVAL_MS || 2_000);
const DEFAULT_BOT_HEAP_MB = Number(process.env.BOT_HEAP_MB || 156);
const WORKER_RESERVE_MB = Number(process.env.WORKER_RESERVE_MB || 192);
const MIN_BOT_HEAP_MB = Number(process.env.MIN_BOT_HEAP_MB || 128);
const INSTALL_TIMEOUT_MS = Number(process.env.INSTALL_TIMEOUT_MS || 240000);
const RESTART_DELAY_MS = 2000;
const MAX_RAPID_CRASHES = 5;
const RAPID_CRASH_WINDOW_MS = 15000;
const LOVABLE_LOG_URL = process.env.LOVABLE_LOG_URL || "";
const LOG_SECRET = process.env.LOG_SECRET || "";

const runningBots = new Map();
let isCleaningStorage = false;
let isInstallingDeps = false;
let isShuttingDown = false;

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY)
    : null;

process.on("uncaughtException", (err) => console.error("[worker] [fatal] uncaughtException:", err));
process.on("unhandledRejection", (reason) => console.error("[worker] [fatal] unhandledRejection:", reason));

async function forwardLogToLovable(serverId, level, message, userId = null) {
  if (!LOVABLE_LOG_URL || typeof fetch !== "function") return;
  try {
    const res = await fetch(LOVABLE_LOG_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(LOG_SECRET ? { Authorization: `Bearer ${LOG_SECRET}` } : {})
      },
      body: JSON.stringify({
        serverId: String(serverId),
        userId,
        level,
        message,
        timestamp: new Date().toISOString()
      })
    });
    if (!res.ok) console.error(`[${serverId}] Lovable log webhook returned HTTP ${res.status}`);
  } catch (err) {
    console.error(`[${serverId}] Failed to forward log to Lovable: ${err.message}`);
  }
}

async function updateBotStatus(serverId, status, errorMessage = null) {
  if (!supabase) return;
  const numericId = Number(serverId);
  const idValue = Number.isSafeInteger(numericId) && numericId > 0 ? numericId : serverId;
  await supabase.from("bot_servers").upsert({
    id: idValue,
    status,
    error_message: errorMessage,
    updated_at: new Date().toISOString()
  });
}

async function appendLog(serverId, level, text, userId = null) {
  const clean = String(text || "").trim();
  if (!clean) return;
  console.log(`[${serverId}] [${level}] ${clean}`);
  const boundedMessage = clean.slice(0, 4000);

  void forwardLogToLovable(serverId, level, boundedMessage, userId).catch((err) => {
    console.error(`[${serverId}] Lovable log catch:`, err.message);
  });

  if (!supabase) return;
  const numericServerId = Number(serverId);
  if (!Number.isSafeInteger(numericServerId) || numericServerId <= 0) return;

  const row = { bot_server_id: numericServerId, level, message: boundedMessage };
  if (userId) row.user_id = userId;

  void supabase
    .from("bot_logs")
    .insert(row)
    .then(({ error }) => {
      if (error) console.error(`[${serverId}] Supabase bot_logs insert error:`, error.message);
    })
    .catch((err) => console.error(`[${serverId}] Supabase bot_logs exception:`, err.message));
}

async function sendProgress(progressUrl, serverId, { progress, stage, message, level = "info", status = "building" }, userId = null) {
  const cleanMsg = String(message || "").trim();
  if (cleanMsg) await appendLog(serverId, level, cleanMsg, userId);
  if (!progressUrl || typeof fetch !== "function") return;

  try {
    const res = await fetch(progressUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(RUNNER_TOKEN ? { Authorization: `Bearer ${RUNNER_TOKEN}` } : {})
      },
      body: JSON.stringify({
        action: "progress",
        serverId: String(serverId),
        progress,
        stage,
        message: cleanMsg.slice(0, 4000),
        level,
        status,
        timestamp: new Date().toISOString()
      })
    });
    if (!res.ok) console.error(`[${serverId}] Progress webhook returned HTTP ${res.status}`);
  } catch (err) {
    console.error(`[${serverId}] Failed to report progress: ${err.message}`);
  }
}

function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const bearer = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  const providedKey = req.headers["x-api-key"] || req.headers["x-worker-key"] || bearer;
  if (providedKey !== WORKER_API_KEY) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function runCommand(cmd, args, cwd, env = process.env, timeout = INSTALL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, env, timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === "ETIMEDOUT") {
          return reject(new Error(`Command timed out after ${timeout}ms: ${cmd} ${args.join(" ")}`));
        }
        return reject(new Error(stderr || err.message));
      }
      resolve(stdout);
    });
  });
}

async function downloadAndExtractZip(zipUrl, targetDir) {
  const response = await fetch(zipUrl);
  if (!response.ok) throw new Error(`Failed to download zip: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const zipPath = path.join("/tmp", `upload-${Date.now()}.zip`);
  await fsp.writeFile(zipPath, buffer);
  const zip = new AdmZip(zipPath);
  zip.extractAllTo(targetDir, true);
  await fsp.rm(zipPath, { force: true });
}

function findBotRoot(dir) {
  if (fs.existsSync(path.join(dir, "package.json")) || fs.existsSync(path.join(dir, "requirements.txt"))) {
    return dir;
  }
  const folders = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (folders.length === 1) {
    const nested = path.join(dir, folders[0].name);
    if (fs.existsSync(path.join(nested, "package.json")) || fs.existsSync(path.join(nested, "requirements.txt"))) {
      return nested;
    }
  }
  return dir;
}

function injectSessionId(botDir, sessionId) {
  const cleanSession = String(sessionId || "").trim();
  if (!cleanSession) return;
  const envPath = path.join(botDir, ".env");
  const existingEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const cleanedEnv = existingEnv.replace(/^SESSION_ID=.*$/gm, "").trim();
  fs.writeFileSync(envPath, `${cleanedEnv}\nSESSION_ID=${cleanSession}\n`.trimStart(), "utf8");
}

function computeBotHeapMb(requestedHeapMb) {
  const desiredCap = Math.max(MIN_BOT_HEAP_MB, Number(requestedHeapMb || DEFAULT_BOT_HEAP_MB));
  const freeOsMb = Math.floor(os.freemem() / (1024 * 1024));
  const totalOsMb = Math.floor(os.totalmem() / (1024 * 1024));
  const activeCount = runningBots.size;
  const usableFreeMb = Math.max(MIN_BOT_HEAP_MB, freeOsMb - WORKER_RESERVE_MB);
  const sharePerBotMb = Math.floor(usableFreeMb / Math.max(1, activeCount + 1));
  const totalShareMb = Math.max(MIN_BOT_HEAP_MB, Math.floor((totalOsMb - WORKER_RESERVE_MB) / Math.max(1, activeCount + 1)));
  return Math.max(MIN_BOT_HEAP_MB, Math.min(desiredCap, sharePerBotMb, totalShareMb));
}

function stopBotEntry(serverId) {
  const entry = runningBots.get(serverId);
  if (!entry) return null;
  entry.manualStop = true;
  if (entry.restartTimer) {
    clearTimeout(entry.restartTimer);
    entry.restartTimer = null;
  }
  const proc = entry.process;
  if (proc && !proc.killed && proc.exitCode === null) {
    proc.kill("SIGTERM");
    const killTimer = setTimeout(() => {
      if (!proc.killed && proc.exitCode === null) proc.kill("SIGKILL");
    }, 3000);
    killTimer.unref();
  }
  runningBots.delete(serverId);
  return entry;
}

function startBotProcess(serverId, botDir, startCommand, sessionId, options = {}) {
  const userId = options.userId || null;
  const progressUrl = options.progressUrl || "";
  const previous = runningBots.get(serverId);
  const previousRestarts = previous ? previous.restarts : 0;
  if (previous) stopBotEntry(serverId);

  let cmd = "node";
  let args = ["index.js"];
  if (startCommand && startCommand.trim()) {
    const parts = startCommand.trim().split(/\s+/);
    cmd = parts[0];
    args = parts.slice(1);
  } else if (fs.existsSync(path.join(botDir, "main.py"))) {
    cmd = "python3";
    args = ["main.py"];
  } else if (fs.existsSync(path.join(botDir, "bot.py"))) {
    cmd = "python3";
    args = ["bot.py"];
  }

  const heapMb = computeBotHeapMb(options.heapMb);
  if (cmd === "node" || cmd === process.execPath) {
    if (!args.some((a) => a.startsWith("--max-old-space-size"))) {
      args = [`--max-old-space-size=${heapMb}`, ...args];
    }
  }

  const cleanSession = String(sessionId || "").trim();
  const child = spawn(cmd, args, {
    cwd: botDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      BOT_HEAP_MB: String(heapMb),
      ...(cleanSession ? { SESSION_ID: cleanSession } : {})
    }
  });

  const startedAt = Date.now();
  let lastStartTime = startedAt;
  let rapidCrashCount = options.rapidCrashCount || 0;

  const entry = {
    serverId,
    userId,
    progressUrl,
    botDir,
    startCommand: startCommand || `${cmd} ${args.join(" ")}`.trim(),
    sessionId: cleanSession,
    heapMb,
    startedAt,
    autoRestart: options.autoRestart === undefined ? true : Boolean(options.autoRestart),
    manualStop: false,
    restarts: previousRestarts,
    restartTimer: null,
    process: child,
    stdin: child.stdin
  };

  child.on("error", (err) => {
    sendProgress(progressUrl, serverId, { progress: 0, stage: "Error", message: `Failed to spawn process: ${err.message}`, level: "error", status: "error" }, userId);
  });

  child.stdout.on("data", (data) => {
    for (const line of data.toString().split(/\r?\n/)) {
      if (line.trim()) {
        sendProgress(progressUrl, serverId, { progress: 100, stage: "Online", message: line, level: "info", status: "running" }, userId);
      }
    }
  });

  child.stderr.on("data", (data) => {
    for (const line of data.toString().split(/\r?\n/)) {
      if (line.trim()) {
        sendProgress(progressUrl, serverId, { progress: 100, stage: "Online", message: line, level: "error", status: "running" }, userId);
      }
    }
  });

  child.on("exit", (code) => {
    const livedMs = Date.now() - lastStartTime;
    sendProgress(progressUrl, serverId, { progress: 0, stage: "Stopped", message: `Process exited with code ${code} (after ${livedMs}ms)`, level: code === 0 ? "warn" : "error", status: code === 0 ? "stopped" : "error" }, userId);

    const current = runningBots.get(serverId);
    if (!current || current.process !== child) return;

    if (current.manualStop || isShuttingDown) {
      runningBots.delete(serverId);
      if (!isShuttingDown) updateBotStatus(serverId, "stopped");
      return;
    }

    rapidCrashCount = livedMs < RAPID_CRASH_WINDOW_MS ? rapidCrashCount + 1 : 0;

    if (rapidCrashCount >= MAX_RAPID_CRASHES) {
      const msg = `Stopped auto-restart after ${MAX_RAPID_CRASHES} rapid exits. Check SESSION_ID or bot logs.`;
      runningBots.delete(serverId);
      updateBotStatus(serverId, "error", msg);
      sendProgress(progressUrl, serverId, { progress: 0, stage: "Error", message: msg, level: "error", status: "error" }, userId);
      return;
    }

    if (current.autoRestart) {
      const backoffMs = RESTART_DELAY_MS * Math.min(rapidCrashCount + 1, 5);
      current.restarts += 1;
      sendProgress(progressUrl, serverId, { progress: 85, stage: "Restarting", message: `Auto-restarting in ${backoffMs}ms (attempt #${current.restarts})...`, level: "info", status: "building" }, userId);
      current.restartTimer = setTimeout(() => {
        current.restartTimer = null;
        const latest = runningBots.get(serverId);
        if (!latest || latest.manualStop || isShuttingDown) return;
        lastStartTime = Date.now();
        startBotProcess(serverId, botDir, startCommand, sessionId, { heapMb: options.heapMb, autoRestart: true, userId, progressUrl, rapidCrashCount });
      }, backoffMs);
    } else {
      runningBots.delete(serverId);
      updateBotStatus(serverId, code === 0 ? "stopped" : "error");
    }
  });

  runningBots.set(serverId, entry);
  return { commandText: `${cmd} ${args.join(" ")}`.trim(), heapMb, pid: child.pid };
}

async function installDependenciesWithProgress(serverId, botDir, progressUrl, userId = null) {
  if (fs.existsSync(path.join(botDir, "package.json"))) {
    const npmCacheDir = path.join("/tmp", "npm-cache");
    const npmTmpDir = path.join("/tmp", "npm-tmp");
    await fsp.mkdir(npmCacheDir, { recursive: true });
    await fsp.mkdir(npmTmpDir, { recursive: true });

    const npmEnv = {
      ...process.env,
      NODE_ENV: "production",
      NODE_OPTIONS: "--max-old-space-size=256",
      npm_config_cache: npmCacheDir,
      npm_config_tmp: npmTmpDir,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_yes: "true",
      npm_config_loglevel: "notice"
    };

    const args = ["install", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund"];
    isInstallingDeps = true;
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn("npm", args, { cwd: botDir, env: npmEnv, stdio: ["ignore", "pipe", "pipe"] });
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error(`npm install timed out after ${INSTALL_TIMEOUT_MS}ms`));
        }, INSTALL_TIMEOUT_MS);

        proc.stdout.on("data", (chunk) => {
          for (const line of chunk.toString().split(/\r?\n/)) {
            if (line.trim()) sendProgress(progressUrl, serverId, { progress: 65, stage: "Installing dependencies", message: line, level: "info", status: "building" }, userId);
          }
        });

        proc.stderr.on("data", (chunk) => {
const express = require("express");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const { execFile, spawn } = require("child_process");
const AdmZip = require("adm-zip");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 10000;
const WORKER_API_KEY = process.env.WORKER_API_KEY;
const RUNNER_TOKEN = process.env.RUNNER_TOKEN || WORKER_API_KEY || "";
const WORK_ROOT = "/tmp/bots";
const CLEANUP_INTERVAL_MS = Number(process.env.CLEANUP_INTERVAL_MS || 2_000);
const DEFAULT_BOT_HEAP_MB = Number(process.env.BOT_HEAP_MB || 156);
const WORKER_RESERVE_MB = Number(process.env.WORKER_RESERVE_MB || 192);
const MIN_BOT_HEAP_MB = Number(process.env.MIN_BOT_HEAP_MB || 128);
const INSTALL_TIMEOUT_MS = Number(process.env.INSTALL_TIMEOUT_MS || 240000);
const RESTART_DELAY_MS = 2000;
const MAX_RAPID_CRASHES = 5;
const RAPID_CRASH_WINDOW_MS = 15000;
const LOVABLE_LOG_URL = process.env.LOVABLE_LOG_URL || "";
const LOG_SECRET = process.env.LOG_SECRET || "";

const runningBots = new Map();
let isCleaningStorage = false;
let isInstallingDeps = false;
let isShuttingDown = false;

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY)
    : null;

process.on("uncaughtException", (err) => console.error("[worker] [fatal] uncaughtException:", err));
process.on("unhandledRejection", (reason) => console.error("[worker] [fatal] unhandledRejection:", reason));

async function forwardLogToLovable(serverId, level, message, userId = null) {
  if (!LOVABLE_LOG_URL || typeof fetch !== "function") return;
  try {
    const res = await fetch(LOVABLE_LOG_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(LOG_SECRET ? { Authorization: `Bearer ${LOG_SECRET}` } : {})
      },
      body: JSON.stringify({
        serverId: String(serverId),
        userId,
        level,
        message,
        timestamp: new Date().toISOString()
      })
    });
    if (!res.ok) console.error(`[${serverId}] Lovable log webhook returned HTTP ${res.status}`);
  } catch (err) {
    console.error(`[${serverId}] Failed to forward log to Lovable: ${err.message}`);
  }
}

async function updateBotStatus(serverId, status, errorMessage = null) {
  if (!supabase) return;
  const numericId = Number(serverId);
  const idValue = Number.isSafeInteger(numericId) && numericId > 0 ? numericId : serverId;
  await supabase.from("bot_servers").upsert({
    id: idValue,
    status,
    error_message: errorMessage,
    updated_at: new Date().toISOString()
  });
}

async function appendLog(serverId, level, text, userId = null) {
  const clean = String(text || "").trim();
  if (!clean) return;
  console.log(`[${serverId}] [${level}] ${clean}`);
  const boundedMessage = clean.slice(0, 4000);

  void forwardLogToLovable(serverId, level, boundedMessage, userId).catch((err) => {
    console.error(`[${serverId}] Lovable log catch:`, err.message);
  });

  if (!supabase) return;
  const numericServerId = Number(serverId);
  if (!Number.isSafeInteger(numericServerId) || numericServerId <= 0) return;

  const row = { bot_server_id: numericServerId, level, message: boundedMessage };
  if (userId) row.user_id = userId;

  void supabase
    .from("bot_logs")
    .insert(row)
    .then(({ error }) => {
      if (error) console.error(`[${serverId}] Supabase bot_logs insert error:`, error.message);
    })
    .catch((err) => console.error(`[${serverId}] Supabase bot_logs exception:`, err.message));
}

async function sendProgress(progressUrl, serverId, { progress, stage, message, level = "info", status = "building" }, userId = null) {
  const cleanMsg = String(message || "").trim();
  if (cleanMsg) await appendLog(serverId, level, cleanMsg, userId);
  if (!progressUrl || typeof fetch !== "function") return;

  try {
    const res = await fetch(progressUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(RUNNER_TOKEN ? { Authorization: `Bearer ${RUNNER_TOKEN}` } : {})
      },
      body: JSON.stringify({
        action: "progress",
        serverId: String(serverId),
        progress,
        stage,
        message: cleanMsg.slice(0, 4000),
        level,
        status,
        timestamp: new Date().toISOString()
      })
    });
    if (!res.ok) console.error(`[${serverId}] Progress webhook returned HTTP ${res.status}`);
  } catch (err) {
    console.error(`[${serverId}] Failed to report progress: ${err.message}`);
  }
}

function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const bearer = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  const providedKey = req.headers["x-api-key"] || req.headers["x-worker-key"] || bearer;
  if (providedKey !== WORKER_API_KEY) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function runCommand(cmd, args, cwd, env = process.env, timeout = INSTALL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, env, timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === "ETIMEDOUT") {
          return reject(new Error(`Command timed out after ${timeout}ms: ${cmd} ${args.join(" ")}`));
        }
        return reject(new Error(stderr || err.message));
      }
      resolve(stdout);
    });
  });
}

async function downloadAndExtractZip(zipUrl, targetDir) {
  const response = await fetch(zipUrl);
  if (!response.ok) throw new Error(`Failed to download zip: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const zipPath = path.join("/tmp", `upload-${Date.now()}.zip`);
  await fsp.writeFile(zipPath, buffer);
  const zip = new AdmZip(zipPath);
  zip.extractAllTo(targetDir, true);
  await fsp.rm(zipPath, { force: true });
}

function findBotRoot(dir) {
  if (fs.existsSync(path.join(dir, "package.json")) || fs.existsSync(path.join(dir, "requirements.txt"))) {
    return dir;
  }
  const folders = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (folders.length === 1) {
    const nested = path.join(dir, folders[0].name);
    if (fs.existsSync(path.join(nested, "package.json")) || fs.existsSync(path.join(nested, "requirements.txt"))) {
      return nested;
    }
  }
  return dir;
}

function injectSessionId(botDir, sessionId) {
  const cleanSession = String(sessionId || "").trim();
  if (!cleanSession) return;
  const envPath = path.join(botDir, ".env");
  const existingEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const cleanedEnv = existingEnv.replace(/^SESSION_ID=.*$/gm, "").trim();
  fs.writeFileSync(envPath, `${cleanedEnv}\nSESSION_ID=${cleanSession}\n`.trimStart(), "utf8");
}

function computeBotHeapMb(requestedHeapMb) {
  const desiredCap = Math.max(MIN_BOT_HEAP_MB, Number(requestedHeapMb || DEFAULT_BOT_HEAP_MB));
  const freeOsMb = Math.floor(os.freemem() / (1024 * 1024));
  const totalOsMb = Math.floor(os.totalmem() / (1024 * 1024));
  const activeCount = runningBots.size;
  const usableFreeMb = Math.max(MIN_BOT_HEAP_MB, freeOsMb - WORKER_RESERVE_MB);
  const sharePerBotMb = Math.floor(usableFreeMb / Math.max(1, activeCount + 1));
  const totalShareMb = Math.max(MIN_BOT_HEAP_MB, Math.floor((totalOsMb - WORKER_RESERVE_MB) / Math.max(1, activeCount + 1)));
  return Math.max(MIN_BOT_HEAP_MB, Math.min(desiredCap, sharePerBotMb, totalShareMb));
}

function stopBotEntry(serverId) {
  const entry = runningBots.get(serverId);
  if (!entry) return null;
  entry.manualStop = true;
  if (entry.restartTimer) {
    clearTimeout(entry.restartTimer);
    entry.restartTimer = null;
  }
  const proc = entry.process;
  if (proc && !proc.killed && proc.exitCode === null) {
    proc.kill("SIGTERM");
    const killTimer = setTimeout(() => {
      if (!proc.killed && proc.exitCode === null) proc.kill("SIGKILL");
    }, 3000);
    killTimer.unref();
  }
  runningBots.delete(serverId);
  return entry;
}

function startBotProcess(serverId, botDir, startCommand, sessionId, options = {}) {
  const userId = options.userId || null;
  const progressUrl = options.progressUrl || "";
  const previous = runningBots.get(serverId);
  const previousRestarts = previous ? previous.restarts : 0;
  if (previous) stopBotEntry(serverId);

  let cmd = "node";
  let args = ["index.js"];
  if (startCommand && startCommand.trim()) {
    const parts = startCommand.trim().split(/\s+/);
    cmd = parts[0];
    args = parts.slice(1);
  } else if (fs.existsSync(path.join(botDir, "main.py"))) {
    cmd = "python3";
    args = ["main.py"];
  } else if (fs.existsSync(path.join(botDir, "bot.py"))) {
    cmd = "python3";
    args = ["bot.py"];
  }

  const heapMb = computeBotHeapMb(options.heapMb);
  if (cmd === "node" || cmd === process.execPath) {
    if (!args.some((a) => a.startsWith("--max-old-space-size"))) {
      args = [`--max-old-space-size=${heapMb}`, ...args];
    }
  }

  const cleanSession = String(sessionId || "").trim();
  const child = spawn(cmd, args, {
    cwd: botDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      BOT_HEAP_MB: String(heapMb),
      ...(cleanSession ? { SESSION_ID: cleanSession } : {})
    }
  });

  const startedAt = Date.now();
  let lastStartTime = startedAt;
  let rapidCrashCount = options.rapidCrashCount || 0;

  const entry = {
    serverId,
    userId,
    progressUrl,
    botDir,
    startCommand: startCommand || `${cmd} ${args.join(" ")}`.trim(),
    sessionId: cleanSession,
    heapMb,
    startedAt,
    autoRestart: options.autoRestart === undefined ? true : Boolean(options.autoRestart),
    manualStop: false,
    restarts: previousRestarts,
    restartTimer: null,
    process: child,
    stdin: child.stdin
  };

  child.on("error", (err) => {
    sendProgress(progressUrl, serverId, { progress: 0, stage: "Error", message: `Failed to spawn process: ${err.message}`, level: "error", status: "error" }, userId);
  });

  child.stdout.on("data", (data) => {
    for (const line of data.toString().split(/\r?\n/)) {
      if (line.trim()) {
        sendProgress(progressUrl, serverId, { progress: 100, stage: "Online", message: line, level: "info", status: "running" }, userId);
      }
    }
  });

  child.stderr.on("data", (data) => {
    for (const line of data.toString().split(/\r?\n/)) {
      if (line.trim()) {
        sendProgress(progressUrl, serverId, { progress: 100, stage: "Online", message: line, level: "error", status: "running" }, userId);
      }
    }
  });

  child.on("exit", (code) => {
    const livedMs = Date.now() - lastStartTime;
    sendProgress(progressUrl, serverId, { progress: 0, stage: "Stopped", message: `Process exited with code ${code} (after ${livedMs}ms)`, level: code === 0 ? "warn" : "error", status: code === 0 ? "stopped" : "error" }, userId);

    const current = runningBots.get(serverId);
    if (!current || current.process !== child) return;

    if (current.manualStop || isShuttingDown) {
      runningBots.delete(serverId);
      if (!isShuttingDown) updateBotStatus(serverId, "stopped");
      return;
    }

    rapidCrashCount = livedMs < RAPID_CRASH_WINDOW_MS ? rapidCrashCount + 1 : 0;

    if (rapidCrashCount >= MAX_RAPID_CRASHES) {
      const msg = `Stopped auto-restart after ${MAX_RAPID_CRASHES} rapid exits. Check SESSION_ID or bot logs.`;
      runningBots.delete(serverId);
      updateBotStatus(serverId, "error", msg);
      sendProgress(progressUrl, serverId, { progress: 0, stage: "Error", message: msg, level: "error", status: "error" }, userId);
      return;
    }

    if (current.autoRestart) {
      const backoffMs = RESTART_DELAY_MS * Math.min(rapidCrashCount + 1, 5);
      current.restarts += 1;
      sendProgress(progressUrl, serverId, { progress: 85, stage: "Restarting", message: `Auto-restarting in ${backoffMs}ms (attempt #${current.restarts})...`, level: "info", status: "building" }, userId);
      current.restartTimer = setTimeout(() => {
        current.restartTimer = null;
        const latest = runningBots.get(serverId);
        if (!latest || latest.manualStop || isShuttingDown) return;
        lastStartTime = Date.now();
        startBotProcess(serverId, botDir, startCommand, sessionId, { heapMb: options.heapMb, autoRestart: true, userId, progressUrl, rapidCrashCount });
      }, backoffMs);
    } else {
      runningBots.delete(serverId);
      updateBotStatus(serverId, code === 0 ? "stopped" : "error");
    }
  });

  runningBots.set(serverId, entry);
  return { commandText: `${cmd} ${args.join(" ")}`.trim(), heapMb, pid: child.pid };
}

async function installDependenciesWithProgress(serverId, botDir, progressUrl, userId = null) {
  if (fs.existsSync(path.join(botDir, "package.json"))) {
    const npmCacheDir = path.join("/tmp", "npm-cache");
    const npmTmpDir = path.join("/tmp", "npm-tmp");
    await fsp.mkdir(npmCacheDir, { recursive: true });
    await fsp.mkdir(npmTmpDir, { recursive: true });

    const npmEnv = {
      ...process.env,
      NODE_ENV: "production",
      NODE_OPTIONS: "--max-old-space-size=256",
      npm_config_cache: npmCacheDir,
      npm_config_tmp: npmTmpDir,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_yes: "true",
      npm_config_loglevel: "notice"
    };

    const args = ["install", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund"];
    isInstallingDeps = true;
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn("npm", args, { cwd: botDir, env: npmEnv, stdio: ["ignore", "pipe", "pipe"] });
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error(`npm install timed out after ${INSTALL_TIMEOUT_MS}ms`));
        }, INSTALL_TIMEOUT_MS);

        proc.stdout.on("data", (chunk) => {
          for (const line of chunk.toString().split(/\r?\n/)) {
            if (line.trim()) sendProgress(progressUrl, serverId, { progress: 65, stage: "Installing dependencies", message: line, level: "info", status: "building" }, userId);
          }
        });

        proc.stderr.on("data", (chunk) => {
          for (const line of chunk.toString().split(/\r?\n/)) {
            if (line.trim()) sendProgress(progressUrl, serverId, { progress: 65, stage: "Installing dependencies", message: line, level: "warn", status: "building" }, userId);
          }
        });

        proc.on("error", (err) => { clearTimeout(timer); reject(err); });
        proc.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`npm install exited with code ${code}`));
        });
      });
      return `npm ${args.join(" ")}`;
    } finally {
      isInstallingDeps = false;
    }
  }

  if (fs.existsSync(path.join(botDir, "requirements.txt"))) {
    isInstallingDeps = true;
    try {
      await runCommand("pip", ["install", "--no-cache-dir", "-r", "requirements.txt"], botDir, process.env, INSTALL_TIMEOUT_MS);
      return "pip install --no-cache-dir -r requirements.txt";
    } finally {
      isInstallingDeps = false;
    }
  }

  return "none";
}

async function runDeployment({ serverId, userId, sourceType, repoUrl, zipUrl, startCommand, sessionId, heapMb, autoRestart, progressUrl }) {
  const targetDir = path.join(WORK_ROOT, serverId);
  try {
    await updateBotStatus(serverId, "building");
    await sendProgress(progressUrl, serverId, { progress: 15, stage: "Preparing build environment", message: `Received deploy request for ${serverId}. Setting up workspace...`, level: "info", status: "building" }, userId);

    stopBotEntry(serverId);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });

    await sendProgress(progressUrl, serverId, { progress: 30, stage: "Extracting bot source", message: sourceType === "zip" ? "Downloading source archive from storage..." : `Cloning repo: ${repoUrl}`, level: "info", status: "building" }, userId);

    if (sourceType === "github") {
      if (!repoUrl) throw new Error("repoUrl is required for github sourceType");
      await runCommand("git", ["clone", "--depth", "1", repoUrl, targetDir], WORK_ROOT);
    } else if (sourceType === "zip") {
      if (!zipUrl) throw new Error("zipUrl is required for zip sourceType");
      await downloadAndExtractZip(zipUrl, targetDir);
    } else {
      throw new Error("sourceType must be 'github' or 'zip'");
    }

    const botDir = findBotRoot(targetDir);
    injectSessionId(botDir, sessionId);

    await sendProgress(progressUrl, serverId, { progress: 55, stage: "Installing dependencies", message: "Installing dependencies...", level: "info", status: "building" }, userId);
    const installedWith = await installDependenciesWithProgress(serverId, botDir, progressUrl, userId);

    await sendProgress(progressUrl, serverId, { progress: 85, stage: "Launching bot process", message: `Starting bot with command: ${startCommand || "default"} (${installedWith})`, level: "info", status: "building" }, userId);
    const { commandText: startedCommand, heapMb: allocatedHeapMb, pid } = startBotProcess(serverId, botDir, startCommand, sessionId, { heapMb, autoRestart, userId, progressUrl });

    await updateBotStatus(serverId, "running");
    await sendProgress(progressUrl, serverId, { progress: 100, stage: "Online", message: `Bot is now running (PID ${pid}) — ${startedCommand} (heap cap: ${allocatedHeapMb}MB)`, level: "info", status: "running" }, userId);
  } catch (err) {
    await updateBotStatus(serverId, "error", err.message);
    await sendProgress(progressUrl, serverId, { progress: 0, stage: "Deployment failed", message: `Deployment failed: ${err.message}`, level: "error", status: "error" }, userId);
  }
}

async function clearStorageEvery2Seconds() {
  if (isCleaningStorage || isInstallingDeps || isShuttingDown) return;
  isCleaningStorage = true;
  let workerRemoved = 0;

  try {
    await fsp.mkdir(WORK_ROOT, { recursive: true });
    for (const entry of await fsp.readdir("/tmp", { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith("upload-") && entry.name.endsWith(".zip")) {
        await fsp.rm(path.join("/tmp", entry.name), { force: true });
        workerRemoved += 1;
      }
    }

    const activeServerIds = new Set(runningBots.keys());
    for (const dir of await fsp.readdir(WORK_ROOT, { withFileTypes: true })) {
      if (!activeServerIds.has(dir.name)) {
        await fsp.rm(path.join(WORK_ROOT, dir.name), { recursive: true, force: true });
        workerRemoved += 1;
      }
    }

    if (workerRemoved > 0) {
      console.log(`[worker] [info] 2s cleanup removed ${workerRemoved} stale worker item(s). Free RAM: ${Math.floor(os.freemem() / (1024 * 1024))}MB`);
    }

    for (const [serverId, botEntry] of runningBots.entries()) {
      let botRemoved = 0;
      const botTmp = path.join(botEntry.botDir, "tmp");
      if (fs.existsSync(botTmp)) {
        for (const item of await fsp.readdir(botTmp)) {
          await fsp.rm(path.join(botTmp, item), { recursive: true, force: true });
          botRemoved += 1;
        }
      }
      if (botRemoved > 0) {
        await appendLog(serverId, "info", `2s cleanup removed ${botRemoved} item(s) from tmp. Free RAM: ${Math.floor(os.freemem() / (1024 * 1024))}MB`, botEntry.userId);
      }
    }
  } catch (err) {
    console.error(`[worker] [error] 2s storage cleanup failed: ${err.message}`);
  } finally {
    isCleaningStorage = false;
  }
}

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    supabaseConnected: Boolean(supabase),
    cleanupIntervalMs: CLEANUP_INTERVAL_MS,
    uptimeSeconds: Math.floor(process.uptime()),
    freeMemoryMb: Math.floor(os.freemem() / (1024 * 1024)),
    activeBots: Array.from(runningBots.
