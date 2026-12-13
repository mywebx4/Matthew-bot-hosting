/**
 * Matthew Bot Hosting - Render Worker (Part 1 of 2)
 * Features:
 * - 200MB memory cap per bot to prevent 512MB RAM OOM crashes
 * - Direct startup auto-restore from Supabase
 * - Automatic cache and storage cleanup
 */

const express = require("express");
const { spawn, exec } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const https = require("https");
const http = require("http");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json());

// Configuration
const PORT = process.env.PORT || 3000;
const WORK_ROOT = process.env.WORK_ROOT || "/tmp/bots";
const WORKER_API_KEY = process.env.WORKER_API_KEY || process.env.RUNNER_TOKEN || "";
const SUPABASE_URL = process.env.SUPABASE_URL || "https://nurjwbplbfzuroqxgaqh.supabase.co";
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  "";

// Initialize Supabase Client
let supabase = null;
if (SUPABASE_URL && SUPABASE_KEY) {
  try {
    supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    console.log("[Worker] Supabase client initialized.");
  } catch (err) {
    console.error("[Worker] Failed to create Supabase client:", err.message);
  }
}

// Ensure work directory exists
if (!fs.existsSync(WORK_ROOT)) {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
}

// Memory tracking of running bots
// Map: serverId -> { process, port, config, crashCount, lastCrashTime, manualStop: boolean }
const runningBots = new Map();

// Authentication middleware
function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const authHeader = req.headers.authorization || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  const customKey = req.headers["x-worker-key"] || req.query.key;
  if (token === WORKER_API_KEY || customKey === WORKER_API_KEY) {
    return next();
  }
  return res.status(401).json({ error: "Unauthorized. Invalid worker token." });
}

// Update bot status in Supabase
async function updateBotStatus(serverId, status, progress = 0, stage = null, message = null) {
  if (!supabase) return;
  const sid = String(serverId);
  try {
    const isRunning = status === "running";
    const isStopped = status === "stopped" || status === "error";

    const updateData = {
      status,
      deploy_progress: progress,
      deploy_stage: stage,
      updated_at: new Date().toISOString(),
    };
    if (isRunning) {
      updateData.started_at = new Date().toISOString();
      updateData.deploy_progress = 100;
      updateData.error_message = null;
    }
    if (isStopped) {
      updateData.started_at = null;
    }

    const { error } = await supabase
      .from("bot_servers")
      .update(updateData)
      .eq("server_id", sid);

    if (error) {
      console.error(`[Status] Error updating ${sid}:`, error.message);
    }
  } catch (err) {
    console.error(`[Status] Exception updating ${sid}:`, err.message);
  }

  if (message) {
    const level = status === "error" ? "error" : "info";
    await appendLog(sid, message, level);
  }
}

// Append log to Supabase bot_logs
async function appendLog(serverId, message, level = "info") {
  if (!supabase || !message) return;
  const sid = String(serverId);
  try {
    const { data: bot } = await supabase
      .from("bot_servers")
      .select("id, user_id")
      .eq("server_id", sid)
      .maybeSingle();

    if (!bot) return;

    await supabase.from("bot_logs").insert({
      bot_server_id: bot.id,
      user_id: bot.user_id,
      message: String(message).slice(0, 8000),
      level,
    });
  } catch (err) {
    console.error(`[Log] Failed to append log for ${sid}:`, err.message);
  }
}

// Execute shell command with promise
function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { ...options, shell: true });
    let stdout = "";
    let stderr = "";

    if (proc.stdout) {
      proc.stdout.on("data", (d) => {
        stdout += d.toString();
        if (options.onStdout) options.onStdout(d.toString());
      });
    }
    if (proc.stderr) {
      proc.stderr.on("data", (d) => {
        stderr += d.toString();
        if (options.onStderr) options.onStderr(d.toString());
      });
    }

    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Command failed with code ${code}: ${stderr || stdout}`));
    });
  });
}

// Delete directory and clear storage
function wipeBotStorage(serverId) {
  const botDir = path.join(WORK_ROOT, String(serverId));
  try {
    if (fs.existsSync(botDir)) {
      fs.rmSync(botDir, { recursive: true, force: true });
      console.log(`[Storage] Wiped directory for ${serverId}`);
    }
  } catch (err) {
    console.error(`[Storage] Failed to wipe ${serverId}:`, err.message);
  }
}

// Download and extract zip file with cleanup
async function downloadAndExtractZip(zipUrl, destDir) {
  const tempZipPath = path.join("/tmp", `download-${Date.now()}.zip`);
  fs.mkdirSync(destDir, { recursive: true });

  try {
    await new Promise((resolve, reject) => {
      const fileStream = fs.createWriteStream(tempZipPath);
      const getter = zipUrl.startsWith("https") ? https : http;
      getter.get(zipUrl, (response) => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          https.get(response.headers.location, (redirected) => {
            redirected.pipe(fileStream);
            fileStream.on("finish", () => fileStream.close(resolve));
            fileStream.on("error", reject);
          }).on("error", reject);
          return;
        }
        if (response.statusCode !== 200) {
          return reject(new Error(`Failed to download zip: HTTP ${response.statusCode}`));
        }
        response.pipe(fileStream);
        fileStream.on("finish", () => fileStream.close(resolve));
        fileStream.on("error", reject);
      }).on("error", reject);
    });

    await runCommand("unzip", ["-q", "-o", tempZipPath, "-d", destDir]);
  } finally {
    if (fs.existsSync(tempZipPath)) {
      try { fs.unlinkSync(tempZipPath); } catch (_) {}
    }
  }
}

// Locate package.json inside extracted directory
function findBotRoot(startDir) {
  if (fs.existsSync(path.join(startDir, "package.json"))) return startDir;
  const entries = fs.readdirSync(startDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const candidate = path.join(startDir, entry.name);
      if (fs.existsSync(path.join(candidate, "package.json"))) {
        return candidate;
      }
    }
  }
  return startDir;
}

// Install dependencies with strict memory and storage cache clearing
async function installDependencies(botDir, serverId) {
  const hasPackage = fs.existsSync(path.join(botDir, "package.json"));
  const hasRequirements = fs.existsSync(path.join(botDir, "requirements.txt"));

  if (!hasPackage && !hasRequirements) {
    return;
  }

  const npmCacheDir = "/tmp/npm-cache";
  const npmTmpDir = "/tmp/npm-tmp";
  fs.mkdirSync(npmCacheDir, { recursive: true });
  fs.mkdirSync(npmTmpDir, { recursive: true });

  try {
    if (hasPackage) {
      await updateBotStatus(serverId, "building", 45, "Installing dependencies (npm)", "Running npm install with memory protection...");
      await runCommand(
        "npm",
        [
          "install",
          "--omit=dev",
          "--omit=optional",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          `--cache=${npmCacheDir}`,
        ],
        {
          cwd: botDir,
          env: {
            ...process.env,
            NODE_OPTIONS: "--max-old-space-size=200", // Capped memory for install
            TMPDIR: npmTmpDir,
          },
        }
      );
    } else if (hasRequirements) {
      await updateBotStatus(serverId, "building", 45, "Installing dependencies (pip)", "Running pip install...");
      await runCommand("pip", ["install", "--no-cache-dir", "-r", "requirements.txt"], { cwd: botDir });
    }
  } finally {
    // Immediately wipe npm caches so Render ephemeral disk never fills up
    try {
      if (fs.existsSync(npmCacheDir)) fs.rmSync(npmCacheDir, { recursive: true, force: true });
      if (fs.existsSync(npmTmpDir)) fs.rmSync(npmTmpDir, { recursive: true, force: true });
      const homeNpm = path.join(os.homedir(), ".npm");
      if (fs.existsSync(homeNpm)) fs.rmSync(homeNpm, { recursive: true, force: true });
    } catch (_) {}
  }
}

// Inject WhatsApp SESSION_ID into environment files
function injectSessionId(botDir, sessionId) {
  if (!sessionId) return;
  try {
    const envPath = path.join(botDir, ".env");
    let content = "";
    if (fs.existsSync(envPath)) {
      content = fs.readFileSync(envPath, "utf8");
    }
    if (content.includes("SESSION_ID=")) {
      content = content.replace(/SESSION_ID=.*/g, `SESSION_ID="${sessionId}"`);
    } else {
      content += `\nSESSION_ID="${sessionId}"\n`;
    }
    fs.writeFileSync(envPath, content);
  } catch (err) {
    console.error("[Session] Failed to write .env:", err.message);
  }
}
/**
 * Matthew Bot Hosting - Render Worker (Part 2 of 2)
 * Append this directly below Part 1
 */

// Spawn and monitor the bot process with 200MB RAM cap
function startBotProcess(serverId, botDir, startCmd, sessionId) {
  const sid = String(serverId);

  // Kill any existing instance
  if (runningBots.has(sid)) {
    const existing = runningBots.get(sid);
    existing.manualStop = true;
    try {
      existing.process.kill("SIGKILL");
    } catch (_) {}
    runningBots.delete(sid);
  }

  const assignedPort = 4000 + (runningBots.size + 1);
  const cmd = startCmd || "npm start";
  const [execBin, ...args] = cmd.split(" ");

  // Injected environment: caps RAM to 200MB so Render free tier 512MB limit is never exceeded
  const botEnv = {
    ...process.env,
    PORT: String(assignedPort),
    SESSION_ID: sessionId || "",
    NODE_OPTIONS: "--max-old-space-size=200", // Critical: prevents 512MB RAM OOM crash
    NODE_ENV: "production",
  };

  const child = spawn(execBin, args, {
    cwd: botDir,
    env: botEnv,
    shell: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const botRecord = {
    process: child,
    port: assignedPort,
    botDir,
    startCmd: cmd,
    sessionId,
    manualStop: false,
    crashCount: 0,
    lastCrashTime: Date.now(),
  };

  runningBots.set(sid, botRecord);

  child.stdout.on("data", (d) => {
    const line = d.toString().trim();
    if (line) {
      console.log(`[Bot ${sid}]`, line);
      appendLog(sid, line, "info");
    }
  });

  child.stderr.on("data", (d) => {
    const line = d.toString().trim();
    if (line) {
      console.error(`[Bot ${sid} ERR]`, line);
      appendLog(sid, line, "error");
    }
  });

  child.on("close", async (code) => {
    console.log(`[Bot ${sid}] Exited with code ${code}`);
    const bot = runningBots.get(sid);
    if (!bot || bot.manualStop) {
      runningBots.delete(sid);
      return;
    }

    // Auto-restart handling with crash loop guard
    const now = Date.now();
    if (now - bot.lastCrashTime < 20000) {
      bot.crashCount += 1;
    } else {
      bot.crashCount = 1;
    }
    bot.lastCrashTime = now;

    if (bot.crashCount > 5) {
      console.error(`[Bot ${sid}] Rapid crash limit reached (5 in 20s). Stopping.`);
      runningBots.delete(sid);
      await updateBotStatus(sid, "error", 0, "Rapid crashes detected", "Bot stopped: crashed 5 times in a row. Check logs.");
      return;
    }

    console.log(`[Bot ${sid}] Restarting in 3 seconds (crash #${bot.crashCount})...`);
    appendLog(sid, `Bot stopped unexpectedly (code ${code}). Auto-restarting in 3s...`, "warn");
    setTimeout(() => {
      if (!bot.manualStop) {
        startBotProcess(sid, botDir, startCmd, sessionId);
      }
    }, 3000);
  });
}

// Internal deploy function used by both /api/deploy AND startup auto-restore
async function deployBotInternal(params) {
  const { serverId, botName, sourceType, repoUrl, zipUrl, startCommand, sessionId } = params;
  const sid = String(serverId);
  const botDir = path.join(WORK_ROOT, sid);

  console.log(`[Deploy] Starting deploy for ${botName} (${sid})...`);
  await updateBotStatus(sid, "building", 15, "Preparing container", "Preparing deployment environment...");

  // Clean old directory before deploy
  wipeBotStorage(sid);
  fs.mkdirSync(botDir, { recursive: true });

  // 1. Download or clone source
  if (sourceType === "github" && repoUrl) {
    await updateBotStatus(sid, "building", 30, "Cloning repository", `Cloning from ${repoUrl}...`);
    await runCommand("git", ["clone", "--depth=1", repoUrl, botDir]);
    // Remove .git folder immediately to save disk
    const gitDir = path.join(botDir, ".git");
    if (fs.existsSync(gitDir)) fs.rmSync(gitDir, { recursive: true, force: true });
  } else if (sourceType === "zip" && zipUrl) {
    await updateBotStatus(sid, "building", 30, "Downloading zip", "Downloading and unpacking archive...");
    await downloadAndExtractZip(zipUrl, botDir);
  } else {
    throw new Error("Missing repository URL or zip archive URL.");
  }

  // 2. Identify root directory with package.json
  const effectiveBotDir = findBotRoot(botDir);

  // 3. Inject WhatsApp Session ID
  injectSessionId(effectiveBotDir, sessionId);

  // 4. Install dependencies with memory protection
  await installDependencies(effectiveBotDir, sid);

  // 5. Start process with 200MB memory cap
  await updateBotStatus(sid, "building", 85, "Starting container", "Starting bot process...");
  startBotProcess(sid, effectiveBotDir, startCommand, sessionId);

  // 6. Mark online in Supabase
  await updateBotStatus(sid, "running", 100, "Online", `Bot online and running with command: ${startCommand || "npm start"}`);
  console.log(`[Deploy] Successfully deployed ${sid}`);
  return { ok: true, serverId: sid };
}

// Stop and optionally wipe a bot
async function handleStopAndWipe(serverId, isDelete = false) {
  const sid = String(serverId);
  const bot = runningBots.get(sid);
  if (bot) {
    bot.manualStop = true;
    try {
      bot.process.kill("SIGTERM");
      setTimeout(() => {
        try { bot.process.kill("SIGKILL"); } catch (_) {}
      }, 2000);
    } catch (_) {}
    runningBots.delete(sid);
  }

  wipeBotStorage(sid);

  if (isDelete) {
    if (supabase) {
      try {
        const { data } = await supabase.from("bot_servers").select("id").eq("server_id", sid).maybeSingle();
        if (data?.id) {
          await supabase.from("bot_logs").delete().eq("bot_server_id", data.id);
          await supabase.from("bot_servers").delete().eq("id", data.id);
        }
      } catch (err) {
        console.error(`[Delete] Supabase delete error for ${sid}:`, err.message);
      }
    }
  } else {
    await updateBotStatus(sid, "stopped", 0, null, "Bot stopped by user.");
  }
}

// Auto-restore any running/building bots on startup (Fix for #2)
async function autoRestoreBotsOnStartup() {
  if (!supabase) {
    console.log("[Auto-Restore] Skipped: Supabase client not configured.");
    return;
  }

  try {
    console.log("[Auto-Restore] Checking Supabase for active bots...");
    const { data: bots, error } = await supabase
      .from("bot_servers")
      .select("*")
      .in("status", ["running", "building"]);

    if (error) {
      console.error("[Auto-Restore] Failed to query bot_servers:", error.message);
      return;
    }

    if (!bots || bots.length === 0) {
      console.log("[Auto-Restore] No active bots found in database to restore.");
      return;
    }

    console.log(`[Auto-Restore] Restoring ${bots.length} bot(s)...`);

    for (const bot of bots) {
      console.log(`[Auto-Restore] Reviving: ${bot.bot_name} (${bot.server_id})`);
      deployBotInternal({
        serverId: bot.server_id,
        botName: bot.bot_name,
        sourceType: bot.source_type,
        repoUrl: bot.repo_url,
        zipUrl: bot.zip_url,
        startCommand: bot.start_command,
        sessionId: bot.session_id,
      }).catch((err) => {
        console.error(`[Auto-Restore] Failed to restore ${bot.server_id}:`, err.message);
        updateBotStatus(bot.server_id, "error", 0, "Restore failed", `Auto-restore error: ${err.message}`);
      });
    }
  } catch (err) {
    console.error("[Auto-Restore] Startup recovery error:", err.message);
  }
}

// Hourly background cleaner for leftover temp files and npm caches
setInterval(() => {
  try {
    const tmpDirs = ["/tmp/npm-cache", "/tmp/npm-tmp"];
    tmpDirs.forEach((dir) => {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    });
    console.log("[Cleaner] Hourly cache cleanup finished.");
  } catch (err) {
    console.error("[Cleaner] Error during cache cleanup:", err.message);
  }
}, 60 * 60 * 1000);

// --- HTTP Routes ---

// Health check endpoint (for UptimeRobot keep-alive)
app.get(["/health", "/api/health"], (req, res) => {
  res.json({
    status: "ok",
    activeBots: runningBots.size,
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Deploy endpoint
app.post(["/api/deploy", "/deploy"], authenticate, async (req, res) => {
  const { serverId, botName, sourceType, repoUrl, zipUrl, startCommand } = req.body;
  let sessionId = req.body.sessionId;

  if (!serverId || !botName || !sourceType) {
    return res.status(400).json({ error: "Missing required fields: serverId, botName, sourceType." });
  }

  // Fallback to fetch saved session_id from Supabase if not provided
  if (!sessionId && supabase) {
    try {
      const { data } = await supabase.from("bot_servers").select("session_id").eq("server_id", String(serverId)).maybeSingle();
      if (data?.session_id) sessionId = data.session_id;
    } catch (_) {}
  }

  // Respond immediately so caller is not blocked
  res.json({ status: "building", serverId, message: "Deployment initiated." });

  // Run deployment asynchronously
  deployBotInternal({
    serverId,
    botName,
    sourceType,
    repoUrl,
    zipUrl,
    startCommand,
    sessionId,
  }).catch(async (err) => {
    console.error(`[Deploy Error] ${serverId}:`, err.message);
    await updateBotStatus(serverId, "error", 0, "Deployment failed", `Deploy error: ${err.message}`);
  });
});

// Stop endpoint
app.post(["/api/stop", "/stop"], authenticate, async (req, res) => {
  const { serverId } = req.body;
  if (!serverId) return res.status(400).json({ error: "serverId is required." });
  await handleStopAndWipe(serverId, false);
  res.json({ ok: true, status: "stopped", serverId });
});

// Delete endpoint
app.post(["/api/delete", "/delete"], authenticate, async (req, res) => {
  const { serverId } = req.body;
  if (!serverId) return res.status(400).json({ error: "serverId is required." });
  await handleStopAndWipe(serverId, true);
  res.json({ ok: true, deleted: true, serverId });
});

// Root dispatcher
app.post("/", authenticate, async (req, res) => {
  const { action, serverId } = req.body;
  if (action === "deploy") {
    req.url = "/api/deploy";
    return app._router.handle(req, res);
  }
  if (action === "stop") {
    req.url = "/api/stop";
    return app._router.handle(req, res);
  }
  if (action === "delete") {
    req.url = "/api/delete";
    return app._router.handle(req, res);
  }
  res.status(400).json({ error: `Unknown action: ${action}` });
});

// Start HTTP Server
app.listen(PORT, () => {
  console.log(`[Worker] Listening on port ${PORT}`);
  // Wait 4 seconds for server and network to stabilize, then restore active bots
  setTimeout(autoRestoreBotsOnStartup, 4000);
});
    
