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

const PORT = Number(process.env.PORT) || 10000;
const WORKER_API_KEY = process.env.WORKER_API_KEY || process.env.RUNNER_TOKEN || "";
const WORK_ROOT = "/tmp/bots";
const DEFAULT_BOT_HEAP_MB = 135;
const WORKER_RESERVE_MB = 140;
const MIN_BOT_HEAP_MB = 95;
const INSTALL_TIMEOUT_MS = Number(process.env.INSTALL_TIMEOUT_MS || 240000);
const RESTART_DELAY_MS = 2500;
const MAX_RAPID_CRASHES = 5;
const RAPID_CRASH_WINDOW_MS = 20000;

const runningBots = new Map();
let isInstallingDeps = false;

if (!fs.existsSync(WORK_ROOT)) {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
}

// Support all common Supabase key env names
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY;

const supabase =
  process.env.SUPABASE_URL && supabaseKey
    ? createClient(process.env.SUPABASE_URL, supabaseKey)
    : null;

async function updateBotStatus(serverId, status, errorMessage = null) {
  if (!supabase) return;
  const safeId = String(serverId);
  const numericId = Number(safeId);
  const isNumeric = Number.isSafeInteger(numericId) && numericId > 0;

  const payload = {
    status,
    error_message: errorMessage,
    updated_at: new Date().toISOString()
  };

  if (status === "running") {
    payload.deploy_progress = 100;
    payload.deploy_stage = "Online";
  } else if (status === "building") {
    payload.deploy_progress = 40;
    payload.deploy_stage = "Installing dependencies";
  } else if (status === "error") {
    payload.deploy_stage = "Deployment failed";
  }

  try {
    let query = supabase.from("bot_servers").update(payload);
    if (isNumeric) {
      query = query.or(`server_id.eq.${safeId},id.eq.${numericId}`);
    } else {
      query = query.eq("server_id", safeId);
    }
    await query;
  } catch (err) {
    console.error(`[${serverId}] Status update failed: ${err.message}`);
  }
}

async function appendLog(serverId, level, message, userId = null) {
  const clean = String(message || "");
  console.log(`[${serverId}] [${level}] ${clean}`);
  if (!supabase) return;

  const safeId = String(serverId);
  const numericId = Number(safeId);
  const isNumeric = Number.isSafeInteger(numericId) && numericId > 0;

  try {
    let botRow = null;
    if (isNumeric) {
      const { data } = await supabase
        .from("bot_servers")
        .select("id, user_id")
        .or(`server_id.eq.${safeId},id.eq.${numericId}`)
        .maybeSingle();
      botRow = data;
    } else {
      const { data } = await supabase
        .from("bot_servers")
        .select("id, user_id")
        .eq("server_id", safeId)
        .maybeSingle();
      botRow = data;
    }

    if (botRow) {
      await supabase.from("bot_logs").insert({
        bot_server_id: botRow.id,
        user_id: userId || botRow.user_id,
        level,
        message: clean.slice(0, 4000)
      });
    }
  } catch (err) {
    console.error(`[${serverId}] Error inserting log: ${err.message}`);
  }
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

function runCommand(command, args, cwd, customEnv = process.env, timeout = 240000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, env: customEnv, timeout }, (error, stdout, stderr) => {
      if (error) {
        return reject(new Error(`${error.message}\n${stderr}`));
      }
      resolve(stdout);
    });
  });
}

function wipeBotStorage(serverId) {
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const botPath = path.join(WORK_ROOT, safeId);
  try {
    if (fs.existsSync(botPath)) {
      fs.rmSync(botPath, { recursive: true, force: true });
    }
  } catch (err) {
    console.error(`[${serverId}] Error wiping storage: ${err.message}`);
  }
}

async function downloadAndExtractZip(zipUrl, destDir) {
  const response = await fetch(zipUrl);
  if (!response.ok) {
    throw new Error(`Failed to download zip: ${response.statusText}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const zipPath = path.join(destDir, "temp_upload.zip");

  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(zipPath, buffer);

  try {
    const zip = new AdmZip(zipPath);
    zip.extractAllTo(destDir, true);
  } finally {
    if (fs.existsSync(zipPath)) {
      try { fs.unlinkSync(zipPath); } catch (_) {}
    }
  }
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

// Low-memory installer: caps heap to 95MB, forces sequential jobs, skips heavy browser downloads
async function installDependencies(serverId, botDir, userId = null) {
  if (fs.existsSync(path.join(botDir, "package.json"))) {
    const npmCacheDir = path.join("/tmp", "npm-cache");
    const npmTmpDir = path.join("/tmp", "npm-tmp");
    await fsp.mkdir(npmCacheDir, { recursive: true });
    await fsp.mkdir(npmTmpDir, { recursive: true });

    const npmEnv = {
      ...process.env,
      NODE_ENV: "production",
      NODE_OPTIONS: "--max-old-space-size=95",
      npm_config_jobs: "1",
      npm_config_cache: npmCacheDir,
      npm_config_tmp: npmTmpDir,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_yes: "true",
      npm_config_loglevel: "notice",
      PUPPETEER_SKIP_DOWNLOAD: "true",
      PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "true",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"
    };

    const args = [
      "install",
      "--omit=dev",
      "--omit=optional",
      "--no-audit",
      "--no-fund",
      "--prefer-offline",
      "--no-package-lock"
    ];

    isInstallingDeps = true;
    try {
      await runCommand("npm", args, botDir, npmEnv, INSTALL_TIMEOUT_MS);
      return "npm install (low-memory)";
    } finally {
      isInstallingDeps = false;
      try { fs.rmSync(npmTmpDir, { recursive: true, force: true }); } catch (_) {}
      try { fs.rmSync(npmCacheDir, { recursive: true, force: true }); } catch (_) {}
      try { fs.rmSync(path.join(os.homedir(), ".npm"), { recursive: true, force: true }); } catch (_) {}
    }
  }

  if (fs.existsSync(path.join(botDir, "requirements.txt"))) {
    isInstallingDeps = true;
    try {
      await runCommand("pip", ["install", "--no-cache-dir", "-r", "requirements.txt"], botDir, process.env, INSTALL_TIMEOUT_MS);
      return "pip install --no-cache-dir";
    } finally {
      isInstallingDeps = false;
    }
  }

  return "none";
}

function injectSessionId(botDir, sessionId) {
  if (!sessionId) return;
  const cleanSession = sessionId.trim();
  const envPath = path.join(botDir, ".env");
  const existingEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const cleanedEnv = existingEnv.replace(/^SESSION_ID=.*$/gm, "").trim();
  const updatedEnv = `${cleanedEnv}\nSESSION_ID=${cleanSession}\n`.trimStart();
  fs.writeFileSync(envPath, updatedEnv, "utf8");
}
  function computeBotHeapMb(requestedHeapMb) {
  const desiredCap = Math.max(MIN_BOT_HEAP_MB, Number(requestedHeapMb || DEFAULT_BOT_HEAP_MB));
  const activeCount = runningBots.size;
  // Divide available memory evenly, guaranteeing max 135 MB per bot
  const share = Math.floor((512 - WORKER_RESERVE_MB) / Math.max(1, activeCount + 1));
  return Math.min(desiredCap, Math.max(MIN_BOT_HEAP_MB, share));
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
    if (!hasHeapFlag) {
      args = [`--max-old-space-size=${heapMb}`, ...args];
    }
  }

  // Assign distinct internal port so bots never clash (e.g. 4001, 4002)
  const botPort = String(4001 + runningBots.size);
  const cleanSession = String(sessionId || "").trim();

  const child = spawn(cmd, args, {
    cwd: botDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      PORT: botPort,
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
    process: child,
    stdin: child.stdin,
    manualStop: false,
    autoRestart: options.autoRestart !== false,
    heapMb
  };

  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    appendLog(serverId, "info", text.trim(), userId);
  });

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    appendLog(serverId, "warn", text.trim(), userId);
  });

  child.on("exit", (code) => {
    const livedMs = Date.now() - lastStartTime;
    appendLog(serverId, "info", `Process exited with code ${code} (after ${livedMs}ms)`, userId);

    const current = runningBots.get(serverId);
    if (!current || current.manualStop) {
      return;
    }

    if (livedMs < RAPID_CRASH_WINDOW_MS) {
      rapidCrashCount += 1;
    } else {
      rapidCrashCount = 0;
    }

    if (rapidCrashCount >= MAX_RAPID_CRASHES) {
      appendLog(serverId, "error", `Stopped auto-restarting: crashed ${MAX_RAPID_CRASHES} times rapidly.`, userId);
      updateBotStatus(serverId, "error", "Crashed repeatedly on startup");
      runningBots.delete(serverId);
      return;
    }

    if (current.autoRestart) {
      appendLog(serverId, "info", `Auto-restarting in ${RESTART_DELAY_MS}ms...`, userId);
      setTimeout(() => {
        const latest = runningBots.get(serverId);
        if (latest && !latest.manualStop) {
          startBotProcess(serverId, botDir, startCommand, sessionId, {
            userId,
            heapMb,
            autoRestart: true,
            rapidCrashCount
          });
        }
      }, RESTART_DELAY_MS);
    } else {
      updateBotStatus(serverId, "stopped");
      runningBots.delete(serverId);
    }
  });

  runningBots.set(serverId, entry);
  return {
    process: child,
    commandText: `${cmd} ${args.join(" ")}`,
    heapMb,
    botPort
  };
}

async function deployBotInternal({ serverId, userId, sourceType, repoUrl, zipUrl, startCommand, sessionId, heapMb, autoRestart }) {
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const targetDir = path.join(WORK_ROOT, safeId);

  let resolvedSessionId = String(sessionId || "").trim();
  if (!resolvedSessionId && supabase) {
    try {
      const { data: botRow } = await supabase.from("bot_servers").select("session_id").eq("server_id", safeId).maybeSingle();
      if (botRow && botRow.session_id) {
        resolvedSessionId = botRow.session_id.trim();
      }
    } catch (_) {}
  }

  await updateBotStatus(safeId, "building");
  await appendLog(safeId, "info", `Starting deployment (${sourceType})...`, userId);

  const existing = runningBots.get(safeId);
  if (existing && existing.process && !existing.process.killed) {
    existing.manualStop = true;
    existing.process.kill("SIGTERM");
  }

  wipeBotStorage(safeId);
  fs.mkdirSync(targetDir, { recursive: true });

  if (sourceType === "github") {
    if (!repoUrl) throw new Error("repoUrl is required for github");
    await runCommand("git", ["clone", "--depth", "1", repoUrl, targetDir], WORK_ROOT);
    const gitDir = path.join(targetDir, ".git");
    if (fs.existsSync(gitDir)) {
      try { fs.rmSync(gitDir, { recursive: true, force: true }); } catch (_) {}
    }
  } else if (sourceType === "zip") {
    if (!zipUrl) throw new Error("zipUrl is required for zip");
    await downloadAndExtractZip(zipUrl, targetDir);
  } else {
    throw new Error("sourceType must be github or zip");
  }

  const botDir = findBotRoot(targetDir);
  injectSessionId(botDir, resolvedSessionId);

  await appendLog(safeId, "info", "Installing dependencies...", userId);
  const installedWith = await installDependencies(safeId, botDir, userId);

  const { commandText: startedCommand, heapMb: allocatedHeapMb, botPort } = startBotProcess(
    safeId,
    botDir,
    startCommand,
    resolvedSessionId,
    { heapMb, autoRestart, userId }
  );

  await updateBotStatus(safeId, "running");
  await appendLog(safeId, "info", `Bot online on port ${botPort}: ${startedCommand}`, userId);

  return { safeId, installedWith, startedCommand, allocatedHeapMb };
}

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    activeBots: Array.from(runningBots.keys()),
    isInstalling: isInstallingDeps,
    freeMemMb: Math.floor(os.freemem() / (1024 * 1024))
  });
});

async function handleDeploy(req, res) {
  const { serverId, userId, user_id, sourceType, repoUrl, zipUrl, startCommand, sessionId, heapMb, autoRestart } = req.body || {};
  const resolvedUserId = userId || user_id || null;

  if (!serverId || !sourceType) {
    return res.status(400).json({ error: "serverId and sourceType are required" });
  }

  // Acknowledge immediately so caller doesn't time out, deploy asynchronously
  res.status(200).json({ deployed: true, serverId, background: true });

  try {
    await deployBotInternal({
      serverId,
      userId: resolvedUserId,
      sourceType,
      repoUrl,
      zipUrl,
      startCommand,
      sessionId,
      heapMb,
      autoRestart
    });
  } catch (err) {
    await updateBotStatus(serverId, "error", err.message);
    await appendLog(serverId, "error", `Deployment failed: ${err.message}`, resolvedUserId);
  }
}

app.post("/api/deploy", authenticate, handleDeploy);

async function handleStopAndWipe(serverId, res, isDelete = false) {
  if (!serverId) return res.status(400).json({ error: "serverId is required" });
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const entry = runningBots.get(safeId);
  const userId = entry?.userId || null;

  if (entry) {
    entry.manualStop = true;
    if (entry.process && !entry.process.killed) {
      entry.process.kill("SIGTERM");
      setTimeout(() => {
        try { if (!entry.process.killed) entry.process.kill("SIGKILL"); } catch (_) {}
      }, 2000);
    }
    runningBots.delete(safeId);
  }

  wipeBotStorage(safeId);

  if (isDelete && supabase) {
    try {
      const { data: row } = await supabase.from("bot_servers").select("id").eq("server_id", safeId).maybeSingle();
      if (row) {
        await supabase.from("bot_logs").delete().eq("bot_server_id", row.id);
        await supabase.from("bot_servers").delete().eq("id", row.id);
      }
    } catch (_) {}
  } else {
    await updateBotStatus(safeId, "stopped");
    await appendLog(safeId, "info", "Bot stopped.", userId);
  }

  return res.status(200).json({ stopped: true, serverId: safeId });
}

app.post("/api/stop", authenticate, (req, res) => handleStopAndWipe(req.body?.serverId || req.body?.botId, res, false));
app.post("/api/delete", authenticate, (req, res) => handleStopAndWipe(req.body?.serverId || req.body?.botId, res, true));

app.post("/", authenticate, async (req, res) => {
  const { action, serverId, botId } = req.body || {};
  const targetId = serverId || botId;
  if (action === "deploy") return handleDeploy(req, res);
  if (action === "stop") return handleStopAndWipe(targetId, res, false);
  if (action === "delete") return handleStopAndWipe(targetId, res, true);
  return res.status(200).json({ ok: true });
});

app.post("/api/input", authenticate, async (req, res) => {
  const { serverId, input, data, command } = req.body || {};
  const rawInput = input ?? data ?? command;
  if (!serverId || typeof rawInput !== "string") {
    return res.status(400).json({ error: "serverId and input required" });
  }
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const entry = runningBots.get(safeId);
  if (!entry || !entry.stdin || entry.stdin.destroyed || !entry.stdin.writable) {
    return res.status(404).json({ error: `Bot ${safeId} not running` });
  }
  const payload = rawInput.endsWith("\n") ? rawInput : `${rawInput}\n`;
  entry.stdin.write(payload, "utf8", async (err) => {
    if (err) return res.status(500).json({ error: err.message });
    await appendLog(safeId, "info", `[input] ${rawInput.replace(/\r?\n$/, "")}`, entry.userId);
    return res.status(200).json({ ok: true, serverId: safeId });
  });
});

// Staggered auto-restore on boot (waits 10s between bots so installs never clash)
async function autoRestoreBotsOnStartup() {
  if (!supabase) return;
  console.log("[Auto-Restore] Checking for bots that were running before restart...");
  try {
    const { data: activeBots } = await supabase
      .from("bot_servers")
      .select("*")
      .in("status", ["running", "building"]);

    if (!activeBots || activeBots.length === 0) {
      console.log("[Auto-Restore] No active bots to restore.");
      return;
    }

    console.log(`[Auto-Restore] Restoring ${activeBots.length} bot(s) sequentially...`);
    for (let i = 0; i < activeBots.length; i++) {
      const bot = activeBots[i];
      const safeId = String(bot.server_id || bot.id).replace(/[^a-zA-Z0-9_-]/g, "");
      console.log(`[Auto-Restore] Restoring (${i + 1}/${activeBots.length}) ${bot.bot_name}...`);
      try {
        await deployBotInternal({
          serverId: safeId,
          userId: bot.user_id,
          sourceType: bot.source_type || "github",
          repoUrl: bot.repo_url,
          zipUrl: bot.zip_url,
          startCommand: bot.start_command,
          sessionId: bot.session_id || "",
          autoRestart: bot.auto_restart ?? true
        });
      } catch (err) {
        console.error(`[Auto-Restore] Failed for ${safeId}:`, err.message);
      }
      // Wait 10s before restoring the next bot so RAM stays low
      if (i < activeBots.length - 1) {
        await new Promise((r) => setTimeout(r, 10000));
      }
    }
  } catch (err) {
    console.error("[Auto-Restore] Error:", err.message);
  }
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Worker listening on port ${PORT}`);
  setTimeout(autoRestoreBotsOnStartup, 4000);
});
    
