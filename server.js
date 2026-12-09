const express = require("express");
const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");
const AdmZip = require("adm-zip");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 10000;
const WORKER_API_KEY = process.env.WORKER_API_KEY;
const WORK_ROOT = "/tmp/bots";
const runningBots = new Map();

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY)
    : null;

async function updateBotStatus(serverId, status, errorMessage = null) {
  if (!supabase) return;
  await supabase.from("bot_servers").upsert({
    id: serverId,
    status,
    error_message: errorMessage,
    updated_at: new Date().toISOString()
  });
}

async function appendLog(serverId, level, text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  console.log(`[${serverId}] [${level}] ${clean}`);
  if (!supabase) return;
  await supabase.from("bot_logs").insert({
    server_id: serverId,
    level,
    message: clean.slice(0, 4000)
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

function runCommand(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        maxBuffer: 10 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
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
  fs.writeFileSync(zipPath, buffer);
  const zip = new AdmZip(zipPath);
  zip.extractAllTo(targetDir, true);
  fs.unlinkSync(zipPath);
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

async function installDependencies(botDir) {
  if (fs.existsSync(path.join(botDir, "package.json"))) {
    await new Promise((resolve, reject) => {
      execFile(
        "npm",
        [
          "install",
          "--omit=dev",
          "--omit=optional",
          "--no-audit",
          "--no-fund",
          "--prefer-offline"
        ],
        {
          cwd: botDir,
          maxBuffer: 10 * 1024 * 1024,
          env: {
            ...process.env,
            NODE_OPTIONS: "--max-old-space-size=256",
            npm_config_loglevel: "notice"
          }
        },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(stderr || err.message));
          resolve(stdout);
        }
      );
    });
    return "npm install --omit=dev --omit=optional --no-audit --no-fund";
  }
  if (fs.existsSync(path.join(botDir, "requirements.txt"))) {
    await runCommand(
      "pip",
      ["install", "--no-cache-dir", "-r", "requirements.txt"],
      botDir
    );
    return "pip install --no-cache-dir -r requirements.txt";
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

function startBotProcess(serverId, botDir, startCommand, sessionId) {
  const existing = runningBots.get(serverId);
  if (existing && !existing.killed) {
    existing.kill("SIGTERM");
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

  const cleanSession = String(sessionId || "").trim();
  const child = spawn(cmd, args, {
    cwd: botDir,
    stdio: "pipe",
    env: {
      ...process.env,
      ...(cleanSession ? { SESSION_ID: cleanSession } : {})
    }
  });

  child.stdout.on("data", (data) => {
    appendLog(serverId, "info", data.toString());
  });

  child.stderr.on("data", (data) => {
    appendLog(serverId, "error", data.toString());
  });

  child.on("exit", (code) => {
    appendLog(serverId, "info", `Process exited with code ${code}`);
    runningBots.delete(serverId);
    updateBotStatus(serverId, code === 0 ? "stopped" : "error");
  });

  runningBots.set(serverId, child);
  return `${cmd} ${args.join(" ")}`.trim();
}

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    supabaseConnected: Boolean(supabase),
    uptimeSeconds: Math.floor(process.uptime()),
    activeBots: Array.from(runningBots.keys())
  });
});

app.post("/api/deploy", authenticate, async (req, res) => {
  const { serverId, sourceType, repoUrl, zipUrl, startCommand, sessionId } =
    req.body || {};

  if (!serverId || !sourceType) {
    return res.status(400).json({ error: "serverId and sourceType are required" });
  }

  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const targetDir = path.join(WORK_ROOT, safeId);

  try {
    await updateBotStatus(safeId, "building");
    await appendLog(safeId, "info", `Starting deployment (${sourceType})...`);

    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });

    if (sourceType === "github") {
      if (!repoUrl) {
        return res.status(400).json({ error: "repoUrl is required for github sourceType" });
      }
      await runCommand("git", ["clone", "--depth", "1", repoUrl, targetDir], WORK_ROOT);
    } else if (sourceType === "zip") {
      if (!zipUrl) {
        return res.status(400).json({ error: "zipUrl is required for zip sourceType" });
      }
      await downloadAndExtractZip(zipUrl, targetDir);
    } else {
      return res.status(400).json({ error: "sourceType must be 'github' or 'zip'" });
    }

    const botDir = findBotRoot(targetDir);
    injectSessionId(botDir, sessionId);

    await appendLog(safeId, "info", "Installing dependencies...");
    const installedWith = await installDependencies(botDir);

    const startedCommand = startBotProcess(safeId, botDir, startCommand, sessionId);
    await updateBotStatus(safeId, "running");
    await appendLog(safeId, "info", `Bot started with: ${startedCommand}`);

    return res.status(200).json({
      deployed: true,
      serverId: safeId,
      installedWith,
      startedCommand
    });
  } catch (err) {
    await updateBotStatus(safeId, "error", err.message);
    await appendLog(safeId, "error", `Deployment failed: ${err.message}`);
    return res.status(500).json({
      deployed: false,
      serverId: safeId,
      error: err.message
    });
  }
});

app.post("/api/stop", authenticate, async (req, res) => {
  const { serverId } = req.body || {};
  if (!serverId) return res.status(400).json({ error: "serverId is required" });

  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const child = runningBots.get(safeId);
  if (child && !child.killed) {
    child.kill("SIGTERM");
    runningBots.delete(safeId);
  }
  await updateBotStatus(safeId, "stopped");
  await appendLog(safeId, "info", "Bot stopped manually.");
  return res.status(200).json({ stopped: true, serverId: safeId });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Worker listening on port ${PORT}`);
});
