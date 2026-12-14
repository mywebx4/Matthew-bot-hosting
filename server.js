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
const WORKER_API_KEY = process.env.WORKER_API_KEY || process.env.RUNNER_TOKEN;
const WORK_ROOT = "/tmp/bots";
const DEFAULT_BOT_HEAP_MB = Number(process.env.BOT_HEAP_MB || 200);
const WORKER_RESERVE_MB = Number(process.env.WORKER_RESERVE_MB || 160);
const MIN_BOT_HEAP_MB = Number(process.env.MIN_BOT_HEAP_MB || 100);
const INSTALL_TIMEOUT_MS = Number(process.env.INSTALL_TIMEOUT_MS || 240000);
const RESTART_DELAY_MS = 2000;
const MAX_RAPID_CRASHES = 5;
const RAPID_CRASH_WINDOW_MS = 15000;

const runningBots = new Map();
let isInstallingDeps = false;

if (!fs.existsSync(WORK_ROOT)) {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
}

const SUPABASE_KEY =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY;

const supabase =
  process.env.SUPABASE_URL && SUPABASE_KEY
    ? createClient(process.env.SUPABASE_URL, SUPABASE_KEY)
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
    payload.deploy_progress = 15;
    payload.deploy_stage = "Preparing container";
  } else if (status === "stopped" || status === "error") {
    payload.deploy_progress = 0;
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
    console.error(`[${serverId}] Error updating status: ${err.message}`);
  }
}

async function appendLog(serverId, level, text, userId = null) {
  const clean = String(text || "").trim();
  if (!clean) return;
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

function wipeBotStorage(safeId) {
  const targetDir = path.join(WORK_ROOT, safeId);
  if (fs.existsSync(targetDir)) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      console.log(`[Storage] Cleaned folder: ${targetDir}`);
    } catch (err) {
      console.error(`[Storage] Failed to wipe ${targetDir}: ${err.message}`);
    }
  }
}

function pruneNodeModules(botDir) {
  const nmDir = path.join(botDir, "node_modules");
  if (!fs.existsSync(nmDir)) return;
  try {
    const junkFolders = [".github", "test", "tests", "__tests__", "docs", "example", "examples", ".vscode", ".circleci"];
    function walkAndPrune(dir, depth = 0) {
      if (depth > 4) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const ent of entries) {
        const fullPath = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (junkFolders.includes(ent.name.toLowerCase())) {
            try { fs.rmSync(fullPath, { recursive: true, force: true }); } catch (_) {}
          } else {
            walkAndPrune(fullPath, depth + 1);
          }
        } else if (ent.isFile()) {
          if (ent.name.endsWith(".map") || ent.name.endsWith(".markdown") || ent.name.endsWith(".d.ts.map")) {
            try { fs.unlinkSync(fullPath); } catch (_) {}
          }
        }
      }
    }
    walkAndPrune(nmDir);
    console.log(`[Storage] Pruned node_modules bloat for ${path.basename(botDir)}`);
  } catch (err) {
    console.error(`[Storage] Pruning warning: ${err.message}`);
  }
}

async function downloadAndExtractZip(zipUrl, targetDir) {
  const response = await fetch(zipUrl);
  if (!response.ok) {
    throw new Error(`Failed to download zip: HTTP ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const zipPath = path.join("/tmp", `upload-${Date.now()}.zip`);
  await fsp.writeFile(zipPath, buffer);
  try {
    const zip = new AdmZip(zipPath);
    zip.extractAllTo(targetDir, true);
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

async function installDependencies(serverId, botDir, userId = null) {
  if (fs.existsSync(path.join(botDir, "package.json"))) {
    const npmCacheDir = path.join("/tmp", "npm-cache");
    const npmTmpDir = path.join("/tmp", "npm-tmp");
    try { fs.rmSync(npmCacheDir, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(npmTmpDir, { recursive: true, force: true }); } catch (_) {}
    await fsp.mkdir(npmCacheDir, { recursive: true });
    await fsp.mkdir(npmTmpDir, { recursive: true });

    const npmEnv = {
      ...process.env,
      NODE_ENV: "production",
      NODE_OPTIONS: "--max-old-space-size=180",
      PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "true",
      PUPPETEER_SKIP_DOWNLOAD: "true",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      npm_config_cache: npmCacheDir,
      npm_config_tmp: npmTmpDir,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_yes: "true",
      npm_config_loglevel: "error"
    };

    const args = ["install", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund", "--no-package-lock"];
    isInstallingDeps = true;
    try {
      await runCommand("npm", args, botDir, npmEnv, INSTALL_TIMEOUT_MS);
      pruneNodeModules(botDir);
      return "npm install --omit=dev --omit=optional --no-audit --no-fund";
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
  const existingEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const cleanedEnv = existingEnv.replace(/^SESSION_ID=.*$/gm, "").trim();
  const updatedEnv = `${cleanedEnv}\nSESSION_ID=${cleanSession}\n`.trimStart();
  fs.writeFileSync(envPath, updatedEnv, "utf8");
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
    restarts: existing ? existing.restarts : 0,
    process: child,
    stdin: child.stdin
  };

  child.stdout.on("data", (data) => {
    appendLog(serverId, "info", data.toString(), userId);
  });

  child.stderr.on("data", (data) => {
    appendLog(serverId, "error", data.toString(), userId);
  });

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
      appendLog(serverId, "error", `Bot stopped: crashed ${MAX_RAPID_CRASHES} times in rapid succession.`, userId);
      runningBots.delete(serverId);
      updateBotStatus(serverId, "error", `Crashed ${MAX_RAPID_CRASHES} times in rapid succession`);
      return;
    }

    if (current.autoRestart) {
      const backoffMs = Math.min(30000, RESTART_DELAY_MS * Math.pow(1.5, current.restarts));
      current.restarts += 1;
      appendLog(serverId, "info", `Auto-restarting in ${backoffMs}ms (attempt #${current.restarts})...`, userId);
      setTimeout(() => {
        const latest = runningBots.get(serverId);
        if (!latest || latest.manualStop) return;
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

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    supabaseConnected: Boolean(supabase),
    uptimeSeconds: Math.floor(process.uptime()),
    freeMemoryMb: Math.floor(os.freemem() / (1024 * 1024)),
    activeBots: Array.from(runningBots.keys())
  });
});

async function handleDeploy(req, res) {
  const {
    serverId,
    botId,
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

  const targetServerId = serverId || botId;
  const resolvedUserId = userId || user_id || null;
  if (!targetServerId || !sourceType) {
    return res.status(400).json({ error: "serverId and sourceType are required" });
  }

  const safeId = String(targetServerId).replace(/[^a-zA-Z0-9_-]/g, "");
  const targetDir = path.join(WORK_ROOT, safeId);

  let resolvedSessionId = String(sessionId || "").trim();
  if (!resolvedSessionId && supabase) {
    try {
      const numericId = Number(safeId);
      const isNumeric = Number.isSafeInteger(numericId) && numericId > 0;
      let query = supabase.from("bot_servers").select("session_id");
      if (isNumeric) {
        query = query.or(`server_id.eq.${safeId},id.eq.${numericId}`);
      } else {
        query = query.eq("server_id", safeId);
      }
      const { data: botRow } = await query.maybeSingle();
      if (botRow && botRow.session_id) {
        resolvedSessionId = botRow.session_id.trim();
        console.log(`[${safeId}] Recovered saved session_id from Supabase`);
      }
    } catch (err) {
      console.error(`[${safeId}] Error recovering session_id: ${err.message}`);
    }
  }

  try {
    await updateBotStatus(safeId, "building");
    await appendLog(safeId, "info", `Starting deployment (${sourceType})...`, resolvedUserId);

    const existing = runningBots.get(safeId);
    if (existing && existing.process && !existing.process.killed) {
      existing.manualStop = true;
      existing.process.kill("SIGTERM");
    }

    wipeBotStorage(safeId);
    fs.mkdirSync(targetDir, { recursive: true });

    if (sourceType === "github") {
      if (!repoUrl) {
        return res.status(400).json({ error: "repoUrl is required for github sourceType" });
      }
      await runCommand("git", ["clone", "--depth", "1", repoUrl, targetDir], WORK_ROOT);
      const gitDir = path.join(targetDir, ".git");
      if (fs.existsSync(gitDir)) {
        try { fs.rmSync(gitDir, { recursive: true, force: true }); } catch (_) {}
      }
    } else if (sourceType === "zip") {
      if (!zipUrl) {
        return res.status(400).json({ error: "zipUrl is required for zip sourceType" });
      }
      await downloadAndExtractZip(zipUrl, targetDir);
    } else {
      return res.status(400).json({ error: "sourceType must be github or zip" });
    }

    const botDir = findBotRoot(targetDir);
    injectSessionId(botDir, resolvedSessionId);

    await appendLog(safeId, "info", "Installing dependencies...", resolvedUserId);
    const installedWith = await installDependencies(safeId, botDir, resolvedUserId);

    const { commandText: startedCommand, heapMb: allocatedHeapMb } = startBotProcess(
      safeId,
      botDir,
      startCommand,
      resolvedSessionId,
      { heapMb, autoRestart, userId: resolvedUserId }
    );

    await updateBotStatus(safeId, "running");
    await appendLog(safeId, "info", `Bot online: ${startedCommand}`, resolvedUserId);

    return res.status(200).json({
      deployed: true,
      serverId: safeId,
      installedWith,
      startedCommand,
      heapMb: allocatedHeapMb
    });
  } catch (err) {
    wipeBotStorage(safeId);
    await updateBotStatus(safeId, "error", err.message);
    await appendLog(safeId, "error", `Deployment failed: ${err.message}`, resolvedUserId);
    return res.status(500).json({ deployed: false, serverId: safeId, error: err.message });
  }
}

app.post("/api/deploy", authenticate, handleDeploy);

async function handleStopAndWipe(serverId, res, isDelete = false) {
  if (!serverId) return res.status(400).json({ error: "serverId is required" });
  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const numericId = Number(safeId);
  const isNumeric = Number.isSafeInteger(numericId) && numericId > 0;
  const entry = runningBots.get(safeId);
  const userId = entry?.userId || null;

  if (entry) {
    entry.manualStop = true;
    if (entry.process && !entry.process.killed) {
      entry.process.kill("SIGTERM");
      setTimeout(() => {
        try {
          if (!entry.process.killed) entry.process.kill("SIGKILL");
        } catch (_) {}
      }, 3000);
    }
    runningBots.delete(safeId);
  }

  wipeBotStorage(safeId);

  if (isDelete && supabase) {
    try {
      let query = supabase.from("bot_servers").select("id");
      if (isNumeric) {
        query = query.or(`server_id.eq.${safeId},id.eq.${numericId}`);
      } else {
        query = query.eq("server_id", safeId);
      }
      const { data: row } = await query.maybeSingle();
      if (row) {
        await supabase.from("bot_logs").delete().eq("bot_server_id", row.id);
        await supabase.from("bot_servers").delete().eq("id", row.id);
        console.log(`[Delete] Successfully deleted bot ${safeId} and logs from Supabase.`);
      }
    } catch (err) {
      console.error(`[Delete] Failed to delete from Supabase: ${err.message}`);
    }
  } else {
    await updateBotStatus(safeId, "stopped");
    await appendLog(safeId, "info", "Bot stopped and storage permanently deleted.", userId);
  }

  return res.status(200).json({ stopped: true, serverId: safeId, wiped: true, deleted: isDelete });
}

app.post("/api/stop", authenticate, (req, res) => {
  const { serverId, botId } = req.body || {};
  return handleStopAndWipe(serverId || botId, res, false);
});

app.post("/api/delete", authenticate, (req, res) => {
  const { serverId, botId } = req.body || {};
  return handleStopAndWipe(serverId || botId, res, true);
});

app.post("/", authenticate, async (req, res) => {
  const { action, serverId, botId } = req.body || {};
  const targetId = serverId || botId;
  if (action === "deploy") {
    return handleDeploy(req, res);
  }
  if (action === "stop") {
    return handleStopAndWipe(targetId, res, false);
  }
  if (action === "delete") {
    return handleStopAndWipe(targetId, res, true);
  }
  return res.status(200).json({ ok: true, receivedAction: action });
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
    return res.status(404).json({ error: `Bot ${safeId} not running` });
  }
  const payload = rawInput.endsWith("\n") ? rawInput : `${rawInput}\n`;
  stdin.write(payload, "utf8", async (err) => {
    if (err) return res.status(500).json({ error: err.message });
    await appendLog(safeId, "info", `[input] ${rawInput.replace(/\r?\n$/, "")}`, entry.userId);
    return res.status(200).json({ ok: true, serverId: safeId });
  });
});

setInterval(() => {
  try {
    if (!fs.existsSync(WORK_ROOT)) return;
    const entries = fs.readdirSync(WORK_ROOT, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && !runningBots.has(ent.name)) {
        console.log(`[Storage Cleaner] Wiping orphaned bot folder: ${ent.name}`);
        fs.rmSync(path.join(WORK_ROOT, ent.name), { recursive: true, force: true });
      }
    }
    if (!isInstallingDeps) {
      try { fs.rmSync(path.join("/tmp", "npm-cache"), { recursive: true, force: true }); } catch (_) {}
      try { fs.rmSync(path.join("/tmp", "npm-tmp"), { recursive: true, force: true }); } catch (_) {}
      try { fs.rmSync(path.join(os.homedir(), ".npm"), { recursive: true, force: true }); } catch (_) {}
    }
  } catch (err) {
    console.error("[Storage Cleaner] Error:", err.message);
  }
}, 60 * 60 * 1000);

async function autoRestoreBotsOnStartup() {
  if (!supabase) return;
  console.log("[Auto-Restore] Checking for bots that were running before restart...");
  try {
    const { data: activeBots, error } = await supabase
      .from("bot_servers")
      .select("*")
      .eq("status", "running");

    if (error || !activeBots || activeBots.length === 0) {
      console.log("[Auto-Restore] No active bots to restore.");
      return;
    }

    console.log(`[Auto-Restore] Found ${activeBots.length} active bot(s). Restoring sequentially...`);
    for (const bot of activeBots) {
      const safeId = String(bot.server_id || bot.id).replace(/[^a-zA-Z0-9_-]/g, "");
      console.log(`[Auto-Restore] Restoring ${bot.bot_name} (${safeId})...`);

      fetch(`http://127.0.0.1:${PORT}/api/deploy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(WORKER_API_KEY ? { "x-api-key": WORKER_API_KEY } : {})
        },
        body: JSON.stringify({
          serverId: safeId,
          userId: bot.user_id,
          sourceType: bot.source_type || "github",
          repoUrl: bot.repo_url,
          zipUrl: bot.zip_url,
          startCommand: bot.start_command,
          sessionId: bot.session_id || "",
          autoRestart: bot.auto_restart ?? true
        })
      }).catch((err) => {
        console.error(`[Auto-Restore] Failed to restore ${safeId}:`, err.message);
      });
      // Wait 10 seconds between restores so they do not compete for disk or RAM:
      await new Promise((r) => setTimeout(r, 10000));
    }
  } catch (err) {
    console.error("[Auto-Restore] Error during boot recovery:", err.message);
  }
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Worker listening on port ${PORT}`);
  setTimeout(autoRestoreBotsOnStartup, 5000);
});
      
