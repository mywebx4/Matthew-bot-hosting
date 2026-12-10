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
const CLEANUP_INTERVAL_MS = Number(process.env.CLEANUP_INTERVAL_MS || 2_000);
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
let isCleaningStorage = false;
let isInstallingDeps = false;
let isShuttingDown = false;

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY)
    : null;

process.on("uncaughtException", (err) => {
  console.error("[worker] [fatal] uncaughtException:", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[worker] [fatal] unhandledRejection:", reason);
});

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

    if (!res.ok) {
      console.error(`[${serverId}] Lovable log webhook returned HTTP ${res.status}`);
    }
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
  if (!Number.isSafeInteger(numericServerId) || numericServerId <= 0) {
    return;
  }

  const row = {
    bot_server_id: numericServerId,
    level,
    message: boundedMessage
  };
  if (userId) {
    row.user_id = userId;
  }

  void supabase
    .from("bot_logs")
    .insert(row)
    .then(({ error }) => {
      if (error) {
        console.error(`[${serverId}] Supabase bot_logs insert error:`, error.message);
      }
    })
    .catch((err) => {
      console.error(`[${serverId}] Supabase bot_logs exception:`, err.message);
    });
}

function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const bearer = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  const providedKey =
    req.headers["x-api-key"] || req.headers["x-worker-key"] || bearer;
  if (providedKey !== WORKER_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function runCommand(cmd, args, cwd, env = process.env, timeout = INSTALL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        env,
        timeout,
        maxBuffer: 10 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === "ETIMEDOUT") {
            return reject(
              new Error(`Command timed out after ${timeout}ms: ${cmd} ${args.join(" ")}`)
            );
          }
          return reject(new Error(stderr || err.message));
        }
        resolve(stdout);
      }
    );
  });
}

async function downloadAndExtractZip(zipUrl, targetDir) {
  const response = await fetch(zipUrl);
  if (!response.ok) {
    throw new Error(`Failed to download zip: HTTP ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const zipPath = path.join("/tmp", `upload-${Date.now()}.zip`);
  await fsp.writeFile(zipPath, buffer);
  const zip = new AdmZip(zipPath);
  zip.extractAllTo(targetDir, true);
  await fsp.rm(zipPath, { force: true });
}

function findBotRoot(dir) {
  const hasPkg = fs.existsSync(path.join(dir, "package.json"));
  const hasReq = fs.existsSync(path.join(dir, "requirements.txt"));
  if (hasPkg || hasReq) return dir;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const folders = entries.filter((e) => e.isDirectory());
  if (folders.length === 1) {
    const nested = path.join(dir, folders[0].name);
    if (
      fs.existsSync(path.join(nested, "package.json")) ||
      fs.existsSync(path.join(nested, "requirements.txt"))
    ) {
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

    const offlineArgs = [
      "install",
      "--omit=dev",
      "--omit=optional",
      "--no-audit",
      "--no-fund",
      "--prefer-offline"
    ];

    isInstallingDeps = true;
    try {
      try {
        await runCommand("npm", offlineArgs, botDir, npmEnv, INSTALL_TIMEOUT_MS);
        return "npm install --omit=dev --omit=optional --no-audit --no-fund --prefer-offline";
      } catch (err) {
        if (String(err.message || "").includes("timed out")) {
          throw err;
        }
        await appendLog(
          serverId,
          "info",
          `Offline npm install had an issue (${err.message}); retrying online...`,
          userId
        );
        const onlineArgs = [
          "install",
          "--omit=dev",
          "--omit=optional",
          "--no-audit",
          "--no-fund"
        ];
        await runCommand("npm", onlineArgs, botDir, npmEnv, INSTALL_TIMEOUT_MS);
        return "npm install --omit=dev --omit=optional --no-audit --no-fund";
      }
    } finally {
      isInstallingDeps = false;
    }
  }

  if (fs.existsSync(path.join(botDir, "requirements.txt"))) {
    isInstallingDeps = true;
    try {
      await runCommand(
        "pip",
        ["install", "--no-cache-dir", "-r", "requirements.txt"],
        botDir,
        process.env,
        INSTALL_TIMEOUT_MS
      );
      return "pip install --no-cache-dir -r requirements.txt";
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
  const existingEnv = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, "utf8")
    : "";
  const cleanedEnv = existingEnv.replace(/^SESSION_ID=.*$/gm, "").trim();
  const updatedEnv = `${cleanedEnv}\nSESSION_ID=${cleanSession}\n`.trimStart();
  fs.writeFileSync(envPath, updatedEnv, "utf8");
}

function computeBotHeapMb(requestedHeapMb) {
  const desiredCap = Math.max(
    MIN_BOT_HEAP_MB,
    Number(requestedHeapMb || DEFAULT_BOT_HEAP_MB)
  );
  const freeOsMb = Math.floor(os.freemem() / (1024 * 1024));
  const totalOsMb = Math.floor(os.totalmem() / (1024 * 1024));
  const activeCount = runningBots.size;

  const usableFreeMb = Math.max(MIN_BOT_HEAP_MB, freeOsMb - WORKER_RESERVE_MB);
  const sharePerBotMb = Math.floor(usableFreeMb / Math.max(1, activeCount + 1));
  const totalShareMb = Math.max(
    MIN_BOT_HEAP_MB,
    Math.floor((totalOsMb - WORKER_RESERVE_MB) / Math.max(1, activeCount + 1))
  );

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
  const previous = runningBots.get(serverId);
  const previousRestarts = previous ? previous.restarts : 0;
  if (previous) {
    stopBotEntry(serverId);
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
    if (!hasHeapFlag) {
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
    restarts: previousRestarts,
    restartTimer: null,
    process: child,
    stdin: child.stdin
  };

  child.on("error", (err) => {
    appendLog(serverId, "error", `Failed to spawn process: ${err.message}`, userId);
  });

  child.stdout.on("data", (data) => {
    appendLog(serverId, "info", data.toString(), userId);
  });

  child.stderr.on("data", (data) => {
    appendLog(serverId, "error", data.toString(), userId);
  });

  child.on("exit", (code) => {
    const livedMs = Date.now() - lastStartTime;
    appendLog(
      serverId,
      "info",
      `Process exited with code ${code} (after ${livedMs}ms)`,
      userId
    );

    const current = runningBots.get(serverId);
    if (!current || current.process !== child) return;

    if (current.manualStop || isShuttingDown) {
      runningBots.delete(serverId);
      if (!isShuttingDown) updateBotStatus(serverId, "stopped");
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
      appendLog(
        serverId,
        "info",
        `Auto-restarting in ${backoffMs}ms (attempt #${current.restarts})...`,
        userId
      );
      current.restartTimer = setTimeout(() => {
        current.restartTimer = null;
        const latest = runningBots.get(serverId);
        if (!latest || latest.manualStop || isShuttingDown) return;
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
  return {
    commandText: `${cmd} ${args.join(" ")}`.trim(),
    heapMb
  };
}

// Clears leftover /tmp upload zips, stopped bot folders, and bot ./tmp files every 2 seconds
async function clearStorageEvery2Seconds() {
  if (isCleaningStorage || isInstallingDeps || isShuttingDown) return;
  isCleaningStorage = true;

  let workerRemoved = 0;

  try {
    await fsp.mkdir(WORK_ROOT, { recursive: true });

    // 1. Clean stale upload zip files in /tmp
    const tmpEntries = await fsp.readdir("/tmp", { withFileTypes: true });
    for (const entry of tmpEntries) {
      if (entry.isFile() && entry.name.startsWith("upload-") && entry.name.endsWith(".zip")) {
        await fsp.rm(path.join("/tmp", entry.name), { force: true });
        workerRemoved += 1;
      }
    }

    // 2. Clean bot folders in WORK_ROOT that are not currently running
    const activeServerIds = new Set(runningBots.keys());
    const botDirs = await fsp.readdir(WORK_ROOT, { withFileTypes: true });
    for (const dir of botDirs) {
      if (!activeServerIds.has(dir.name)) {
        await fsp.rm(path.join(WORK_ROOT, dir.name), { recursive: true, force: true });
        workerRemoved += 1;
      }
    }

    if (workerRemoved > 0) {
      console.log(
        `[worker] [info] 2s cleanup removed ${workerRemoved} stale worker item(s). Free RAM: ${Math.floor(
          os.freemem() / (1024 * 1024)
        )}MB`
      );
    }

    // 3. Clean ./tmp inside each running bot directory independently
    for (const [serverId, botEntry] of runningBots.entries()) {
      let botRemoved = 0;
      const botTmp = path.join(botEntry.botDir, "tmp");
      if (fs.existsSync(botTmp)) {
        const inner = await fsp.readdir(botTmp);
        for (const item of inner) {
          await fsp.rm(path.join(botTmp, item), { recursive: true, force: true });
          botRemoved += 1;
        }
      }
      if (botRemoved > 0) {
        await appendLog(
          serverId,
          "info",
          `2s cleanup removed ${botRemoved} item(s) from tmp. Free RAM: ${Math.floor(
            os.freemem() / (1024 * 1024)
          )}MB`,
          botEntry.userId
        );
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
    activeBots: Array.from(runningBots.keys())
  });
});

app.get("/api/bots", authenticate, (req, res) => {
  const bots = Array.from(runningBots.values()).map((entry) => ({
    serverId: entry.serverId,
    userId: entry.userId,
    pid: entry.process?.pid || null,
    startCommand: entry.startCommand,
    heapMb: entry.heapMb,
    restarts: entry.restarts,
    autoRestart: entry.autoRestart
  }));
  res.status(200).json({
    ok: true,
    count: bots.length,
    freeMemoryMb: Math.floor(os.freemem() / (1024 * 1024)),
    bots
  });
});

app.post("/api/deploy", authenticate, async (req, res) => {
  const {
    serverId,
    userId,
    user_id,
    sourceType,
    repoUrl,
    zipUrl,
    startCommand,
    sessionId,
    heapMb,
    autoRestart
  } = req.body || {};

  const resolvedUserId = userId || user_id || null;

  if (!serverId || !sourceType) {
    return res.status(400).json({ error: "serverId and sourceType are required" });
  }

  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const targetDir = path.join(WORK_ROOT, safeId);

  try {
    await updateBotStatus(safeId, "building");
    await appendLog(
      safeId,
      "info",
      `Starting deployment (${sourceType})...`,
      resolvedUserId
    );

    stopBotEntry(safeId);

    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });

    if (sourceType === "github") {
      if (!repoUrl) {
        return res
          .status(400)
          .json({ error: "repoUrl is required for github sourceType" });
      }
      await runCommand("git", ["clone", "--depth", "1", repoUrl, targetDir], WORK_ROOT);
    } else if (sourceType === "zip") {
      if (!zipUrl) {
        return res
          .status(400)
          .json({ error: "zipUrl is required for zip sourceType" });
      }
      await downloadAndExtractZip(zipUrl, targetDir);
    } else {
      return res
        .status(400)
        .json({ error: "sourceType must be 'github' or 'zip'" });
    }

    const botDir = findBotRoot(targetDir);
    injectSessionId(botDir, sessionId);

    await appendLog(safeId, "info", "Installing dependencies...", resolvedUserId);
    const installedWith = await installDependencies(safeId, botDir, resolvedUserId);

    const { commandText: startedCommand, heapMb: allocatedHeapMb } = startBotProcess(
      safeId,
      botDir,
      startCommand,
      sessionId,
      { heapMb, autoRestart, userId: resolvedUserId }
    );
    await updateBotStatus(safeId, "running");
    await appendLog(
      safeId,
      "info",
      `Bot started with: ${startedCommand} (heap cap: ${allocatedHeapMb}MB)`,
      resolvedUserId
    );

    return res.status(200).json({
      deployed: true,
      serverId: safeId,
      installedWith,
      startedCommand,
      heapMb: allocatedHeapMb
    });
  } catch (err) {
    await updateBotStatus(safeId, "error", err.message);
    await appendLog(
      safeId,
      "error",
      `Deployment failed: ${err.message}`,
      resolvedUserId
    );
    return res.status(500).json({
      deployed: false,
      serverId: safeId,
      error: err.message
    });
  }
});

app.post("/api/input", authenticate, async (req, res) => {
  const { serverId, input, data, command } = req.body || {};
  const rawInput = input ?? data ?? command;

  if (!serverId) {
    return res.status(400).json({ error: "serverId is required" });
  }
  if (typeof rawInput !== "string") {
    return res.status(400).json({ error: "input string is required" });
  }

  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const entry = runningBots.get(safeId);
  const stdin = entry?.stdin;

  if (!entry || !stdin || stdin.destroyed || !stdin.writable) {
    return res
      .status(404)
      .json({ error: `Bot ${safeId} is not running or stdin is closed` });
  }

  const payload = rawInput.endsWith("\n") ? rawInput : `${rawInp
