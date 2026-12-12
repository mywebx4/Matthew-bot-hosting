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
const WORK_ROOT = "/tmp/bots";
const DEFAULT_BOT_HEAP_MB = Number(process.env.BOT_HEAP_MB || 256);
const WORKER_RESERVE_MB = Number(process.env.WORKER_RESERVE_MB || 192);
const MIN_BOT_HEAP_MB = Number(process.env.MIN_BOT_HEAP_MB || 128);
const INSTALL_TIMEOUT_MS = Number(process.env.INSTALL_TIMEOUT_MS || 240000);
const RESTART_DELAY_MS = 2000;
const MAX_RAPID_CRASHES = 5;
const RAPID_CRASH_WINDOW_MS = 15000;

const LOVABLE_LOG_URL = process.env.LOVABLE_LOG_URL || "";
const LOG_SECRET = process.env.LOG_SECRET || "";

// Map<serverId, BotEntry>
const runningBots = new Map();
let isInstallingDeps = false;

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY)
    : null;

// ==========================================
// 1. Storage & Telemetry Helpers
// ==========================================

function getDirectorySizeBytes(dirPath) {
  return new Promise((resolve) => {
    if (!fs.existsSync(dirPath)) return resolve(0);
    execFile("du", ["-sb", dirPath], (err, stdout) => {
      if (!err && stdout) {
        const size = parseInt(stdout.split(/\s+/)[0], 10);
        if (!isNaN(size)) return resolve(size);
      }
      let total = 0;
      try {
        const walk = (d) => {
          const files = fs.readdirSync(d, { withFileTypes: true });
          for (const f of files) {
            const p = path.join(d, f.name);
            if (f.isDirectory()) walk(p);
            else if (f.isFile()) total += fs.statSync(p).size;
          }
        };
        walk(dirPath);
        resolve(total);
      } catch {
        resolve(0);
      }
    });
  });
}

async function reportStorage(serverId) {
  if (!supabase) return;
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const targetDir = path.join(WORK_ROOT, safeId);

  const bytes = await getDirectorySizeBytes(targetDir);
  const numericId = Number(serverId);
  const idValue = Number.isSafeInteger(numericId) && numericId > 0 ? numericId : serverId;

  try {
    await supabase.from("bot_servers").update({
      storage_usage_bytes: bytes,
      storage_measured_at: new Date().toISOString()
    }).eq("id", idValue);
  } catch (err) {
    console.error(`[${serverId}] Failed to update storage in Supabase: ${err.message}`);
  }
}

// ==========================================
// 2. Automated 1-Hour Storage Cleaner
// ==========================================

async function runStorageCleanup() {
  console.log("[Storage Cleaner] Starting 1-hour automatic cleanup...");
  try {
    // 1. Clean npm caches
    await fsp.rm("/tmp/npm-cache", { recursive: true, force: true }).catch(() => {});
    await fsp.rm("/tmp/npm-tmp", { recursive: true, force: true }).catch(() => {});

    // 2. Remove orphaned bot folders in /tmp/bots
    if (fs.existsSync(WORK_ROOT)) {
      const folders = fs.readdirSync(WORK_ROOT, { withFileTypes: true });
      for (const item of folders) {
        if (item.isDirectory()) {
          const folderId = item.name;
          if (!runningBots.has(folderId)) {
            console.log(`[Storage Cleaner] Removing orphaned folder: ${folderId}`);
            await fsp.rm(path.join(WORK_ROOT, folderId), { recursive: true, force: true }).catch(() => {});
          } else {
            // Trim .git history to save 30-100MB per active bot
            const gitDir = path.join(WORK_ROOT, folderId, ".git");
            if (fs.existsSync(gitDir)) {
              await fsp.rm(gitDir, { recursive: true, force: true }).catch(() => {});
            }
          }
        }
      }
    }

    // 3. Clean temporary zip files
    const tmpEntries = fs.readdirSync("/tmp");
    for (const f of tmpEntries) {
      if (f.startsWith("upload-") && f.endsWith(".zip")) {
        await fsp.rm(path.join("/tmp", f), { force: true }).catch(() => {});
      }
    }

    // 4. Update disk measurements for all running bots
    for (const [id] of runningBots) {
      await reportStorage(id);
    }
    console.log("[Storage Cleaner] Cleanup completed successfully.");
  } catch (err) {
    console.error("[Storage Cleaner] Error during cleanup:", err.message);
  }
}

// Run cleanup every 1 hour (3600000 ms)
setInterval(runStorageCleanup, 60 * 60 * 1000);

// ==========================================
// 3. Status & Logging
// ==========================================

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
    if (!res.ok) console.error(`[${serverId}] Log webhook returned HTTP ${res.status}`);
  } catch (err) {
    console.error(`[${serverId}] Failed to forward log: ${err.message}`);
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
  await forwardLogToLovable(serverId, level, boundedMessage, userId);

  if (!supabase) return;
  const numericServerId = Number(serverId);
  if (!Number.isSafeInteger(numericServerId) || numericServerId <= 0) return;

  const row = { bot_server_id: numericServerId, level, message: boundedMessage };
  if (userId) row.user_id = userId;
  await supabase.from("bot_logs").insert(row);
}

function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const bearer = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  const providedKey = req.headers["x-api-key"] || req.headers["x-worker-key"] || bearer;
  if (providedKey !== WORKER_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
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
  if (fs.existsSync(path.join(dir, "package.json")) || fs.existsSync(path.join(dir, "requirements.txt"))) return dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const folders = entries.filter((e) => e.isDirectory());
  if (folders.length === 1) {
    const nested = path.join(dir, folders[0].name);
    if (fs.existsSync(path.join(nested, "package.json")) || fs.existsSync(path.join(nested, "requirements.txt"))) {
      return nested;
    }
  }
  return dir;
}

async function installDependencies(serverId, botDir, userId = null) {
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

    const offlineArgs = ["install", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund", "--prefer-offline"];
    isInstallingDeps = true;
    try {
      try {
        await runCommand("npm", offlineArgs, botDir, npmEnv, INSTALL_TIMEOUT_MS);
        return "npm install --omit=dev --prefer-offline";
      } catch (err) {
        if (String(err.message || "").includes("timed out")) throw err;
        await appendLog(serverId, "info", "Retrying npm install online...", userId);
        const onlineArgs = ["install", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund"];
        await runCommand("npm", onlineArgs, botDir, npmEnv, INSTALL_TIMEOUT_MS);
        return "npm install --omit=dev";
      }
    } finally {
      isInstallingDeps = false;
    }
  }

  if (fs.existsSync(path.join(botDir, "requirements.txt"))) {
    isInstallingDeps = true;
    try {
      await runCommand("pip", ["install", "--no-cache-dir", "-r", "requirements.txt"], botDir, process.env, INSTALL_TIMEOUT_MS);
      return "pip install -r requirements.txt";
    } finally {
      isInstallingDeps = false;
    }
  }
  return "none";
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
                 function startBotProcess(serverId, botDir, startCommand, sessionId, options = {}) {
  const userId = options.userId || null;
  const existing = runningBots.get(serverId);
  if (existing && existing.process && !existing.process.killed) {
    existing.manualStop = true;
    existing.process.kill("SIGTERM");
  }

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
    const hasHeapFlag = args.some((a) => a.startsWith("--max-old-space-size"));
    if (!hasHeapFlag) args = [`--max-old-space-size=${heapMb}`, ...args];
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

  let lastStartTime = Date.now();
  let rapidCrashCount = options.rapidCrashCount || 0;

  const entry = {
    serverId,
    userId,
    botDir,
    startCommand,
    sessionId: cleanSession,
    heapMb,
    autoRestart: options.autoRestart === undefined ? true : Boolean(options.autoRestart),
    manualStop: false,
    restarts: existing ? existing.restarts : 0,
    process: child,
    stdin: child.stdin
  };

  child.stdout.on("data", (data) => appendLog(serverId, "info", data.toString(), userId));
  child.stderr.on("data", (data) => appendLog(serverId, "error", data.toString(), userId));

  child.on("exit", (code) => {
    const livedMs = Date.now() - lastStartTime;
    appendLog(serverId, "info", `Process exited with code ${code} (after ${livedMs}ms)`, userId);

    const current = runningBots.get(serverId);
    if (!current || current.process !== child) return;

    if (current.manualStop) {
      runningBots.delete(serverId);
      updateBotStatus(serverId, "stopped");
      return;
    }

    if (livedMs < RAPID_CRASH_WINDOW_MS) {
      rapidCrashCount += 1;
    } else {
      rapidCrashCount = 0;
    }

    if (rapidCrashCount >= MAX_RAPID_CRASHES) {
      const msg = `Stopped auto-restart after ${MAX_RAPID_CRASHES} rapid exits. Check SESSION_ID or bot logs.`;
      appendLog(serverId, "error", msg, userId);
      runningBots.delete(serverId);
      updateBotStatus(serverId, "error", msg);
      return;
    }

    if (current.autoRestart) {
      const backoffMs = RESTART_DELAY_MS * Math.min(rapidCrashCount + 1, 5);
      current.restarts += 1;
      appendLog(serverId, "info", `Auto-restarting in ${backoffMs}ms (attempt #${current.restarts})...`, userId);
      setTimeout(() => {
        const latest = runningBots.get(serverId);
        if (!latest || latest.manualStop) return;
        lastStartTime = Date.now();
        startBotProcess(serverId, botDir, startCommand, sessionId, {
          heapMb: options.heapMb,
          autoRestart: true,
          userId,
          rapidCrashCount
        });
      }, backoffMs);
    } else {
      runningBots.delete(serverId);
      updateBotStatus(serverId, code === 0 ? "stopped" : "error");
    }
  });

  runningBots.set(serverId, entry);
  return { commandText: `${cmd} ${args.join(" ")}`.trim(), heapMb };
}

// ==========================================
// 4. Core Deployment Logic
// ==========================================

async function deployBotInternal(params) {
  const {
    serverId,
    userId,
    sourceType,
    repoUrl,
    zipUrl,
    startCommand,
    sessionId,
    heapMb,
    autoRestart
  } = params;

  if (!serverId || !sourceType) {
    throw new Error("serverId and sourceType are required");
  }

  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const targetDir = path.join(WORK_ROOT, safeId);

  await updateBotStatus(safeId, "building");
  await appendLog(safeId, "info", `Starting deployment (${sourceType})...`, userId);

  const existing = runningBots.get(safeId);
  if (existing && existing.process && !existing.process.killed) {
    existing.manualStop = true;
    existing.process.kill("SIGTERM");
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  if (sourceType === "github") {
    if (!repoUrl) throw new Error("repoUrl is required for github sourceType");
    await runCommand("git", ["clone", "--depth", "1", repoUrl, targetDir], WORK_ROOT);
  } else if (sourceType === "zip") {
    if (!zipUrl) throw new Error("zipUrl is required for zip sourceType");
    await downloadAndExtractZip(zipUrl, targetDir);
  } else {
    throw new Error("sourceType must be 'github' or 'zip'");
  }

  // Prune .git folder immediately to save disk
  const gitFolder = path.join(targetDir, ".git");
  if (fs.existsSync(gitFolder)) {
    await fsp.rm(gitFolder, { recursive: true, force: true }).catch(() => {});
  }

  const botDir = findBotRoot(targetDir);
  injectSessionId(botDir, sessionId);

  await appendLog(safeId, "info", "Installing dependencies...", userId);
  const installedWith = await installDependencies(safeId, botDir, userId);

  const { commandText: startedCommand, heapMb: allocatedHeapMb } = startBotProcess(
    safeId,
    botDir,
    startCommand,
    sessionId,
    { heapMb, autoRestart, userId }
  );

  await updateBotStatus(safeId, "running");
  await appendLog(safeId, "info", `Bot started with: ${startedCommand} (heap: ${allocatedHeapMb}MB)`, userId);

  // Measure and report storage immediately
  await reportStorage(safeId);

  return { deployed: true, serverId: safeId, installedWith, startedCommand, heapMb: allocatedHeapMb };
}

// Stop and delete storage helper
async function stopAndCleanBot(serverId) {
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const entry = runningBots.get(safeId);
  const userId = entry?.userId || null;

  if (entry) {
    entry.manualStop = true;
    if (entry.process && !entry.process.killed) {
      entry.process.kill("SIGTERM");
      setTimeout(() => {
        if (entry.process && !entry.process.killed) entry.process.kill("SIGKILL");
      }, 4000);
    }
    runningBots.delete(safeId);
  }

  // Delete bot folder from Render disk to free space immediately
  const targetDir = path.join(WORK_ROOT, safeId);
  try {
    fs.rmSync(targetDir, { recursive: true, force: true });
  } catch (err) {
    console.error(`[${safeId}] Clean error:`, err.message);
  }

  await updateBotStatus(safeId, "stopped");
  await appendLog(safeId, "info", "Bot stopped and storage cleared.", userId);
  return { stopped: true, serverId: safeId };
}

// ==========================================
// 5. API Routes
// ==========================================

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    supabaseConnected: Boolean(supabase),
    uptimeSeconds: Math.floor(process.uptime()),
    freeMemoryMb: Math.floor(os.freemem() / (1024 * 1024)),
    activeBots: Array.from(runningBots.keys())
  });
});

app.post("/api/deploy", authenticate, async (req, res) => {
  const body = req.body || {};
  const userId = body.userId || body.user_id || null;
  try {
    const result = await deployBotInternal({ ...body, userId });
    return res.status(200).json(result);
  } catch (err) {
    const safeId = String(body.serverId || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (safeId) {
      await updateBotStatus(safeId, "error", err.message);
      await appendLog(safeId, "error", `Deployment failed: ${err.message}`, userId);
    }
    return res.status(500).json({ deployed: false, serverId: safeId, error: err.message });
  }
});

app.post(["/api/stop", "/api/delete"], authenticate, async (req, res) => {
  const { serverId } = req.body || {};
  if (!serverId) return res.status(400).json({ error: "serverId is required" });
  const result = await stopAndCleanBot(serverId);
  return res.status(200).json(result);
});

// Root dispatcher so requests sent to base URL also route correctly
app.post("/", authenticate, async (req, res) => {
  const { action, serverId } = req.body || {};
  if (action === "stop" || action === "delete") {
    if (!serverId) return res.status(400).json({ error: "serverId is required" });
    const result = await stopAndCleanBot(serverId);
    return res.status(200).json(result);
  }
  if (action === "deploy") {
    const body = req.body || {};
    const userId = body.userId || body.user_id || null;
    try {
      const result = await deployBotInternal({ ...body, userId });
      return res.status(200).json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
  return res.status(400).json({ error: "Unknown action" });
});

app.post("/api/input", authenticate, async (req, res) => {
  const { serverId, input, data, command } = req.body || {};
  const rawInput = input ?? data ?? command;
  if (!serverId || typeof rawInput !== "string") {
    return res.status(400).json({ error: "serverId and input string required" });
  }
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const entry = runningBots.get(safeId);
  const stdin = entry?.stdin;
  if (!entry || !stdin || stdin.destroyed || !stdin.writable) {
    return res.status(404).json({ error: `Bot ${safeId} is not running or stdin is closed` });
  }
  const payload = rawInput.endsWith("\n") ? rawInput : `${rawInput}\n`;
  stdin.write(payload, "utf8", async (err) => {
    if (err) return res.status(500).json({ error: `Failed to write stdin: ${err.message}` });
    await appendLog(safeId, "info", `[input] ${rawInput.replace(/\r?\n$/, "")}`, entry.userId);
    return res.status(200).json({ ok: true, serverId: safeId });
  });
});

// ==========================================
// 6. Boot & Auto-Restore on Restart
// ==========================================

async function autoRestoreBotsOnStartup() {
  if (!supabase) return;
  try {
    console.log("[Worker Boot] Checking Supabase for previously running bots...");
    const { data: bots, error } = await supabase
      .from("bot_servers")
      .select("*")
      .eq("status", "running");

    if (error || !bots || bots.length === 0) {
      console.log("[Worker Boot] No bots need restoration.");
      return;
    }

    console.log(`[Worker Boot] Restoring ${bots.length} running bot(s)...`);
    for (const bot of bots) {
      const serverId = String(bot.server_id || bot.id);
      deployBotInternal({
        serverId,
        userId: bot.user_id,
        sourceType: bot.source_type,
        repoUrl: bot.repo_url,
        zipUrl: bot.zip_url,
        startCommand: bot.start_command,
        sessionId: bot.session_id,
        autoRestart: bot.auto_restart
      }).catch((e) => {
        console.error(`[Worker Boot] Failed to restore bot ${serverId}:`, e.message);
      });
    }
  } catch (err) {
    console.error("[Worker Boot] Auto-restore error:", err.message);
  }
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Worker listening on port ${PORT}`);
  // Start restoring bots in the background without blocking server startup
  autoRestoreBotsOnStartup();
});
                          
