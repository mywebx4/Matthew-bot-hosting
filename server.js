const express = require("express");
const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");
const AdmZip = require("adm-zip");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const WORKER_API_KEY = process.env.WORKER_API_KEY;
const WORK_ROOT = "/tmp/bots";
const runningBots = new Map();

function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const providedKey = req.headers["x-worker-key"];
  if (providedKey !== WORKER_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function runCommand(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout);
    });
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

  // Sometimes a ZIP extracts into a single subfolder (e.g. bot-main/)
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
    await runCommand("npm", ["install"], botDir);
    return "npm install";
  }
  if (fs.existsSync(path.join(botDir, "requirements.txt"))) {
    await runCommand("pip", ["install", "-r", "requirements.txt"], botDir);
    return "pip install -r requirements.txt";
  }
  return "none";
}

function startBotProcess(serverId, botDir, startCommand) {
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

  const child = spawn(cmd, args, {
    cwd: botDir,
    stdio: "pipe"
  });

  child.stdout.on("data", (data) => {
    console.log(`[${serverId}] ${data.toString().trim()}`);
  });

  child.stderr.on("data", (data) => {
    console.error(`[${serverId} ERR] ${data.toString().trim()}`);
  });

  child.on("exit", (code) => {
    console.log(`[${serverId}] exited with code ${code}`);
    runningBots.delete(serverId);
  });

  runningBots.set(serverId, child);
  return `${cmd} ${args.join(" ")}`.trim();
}

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    uptimeSeconds: Math.floor(process.uptime()),
    activeBots: Array.from(runningBots.keys())
  });
});

app.post("/api/deploy", authenticate, async (req, res) => {
  const { serverId, sourceType, repoUrl, zipUrl, startCommand } = req.body || {};

  if (!serverId || !sourceType) {
    return res.status(400).json({
      error: "serverId and sourceType are required"
    });
  }

  const safeId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, "");
  const targetDir = path.join(WORK_ROOT, safeId);

  try {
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
    const installedWith = await installDependencies(botDir);
    const startedCommand = startBotProcess(safeId, botDir, startCommand);

    return res.status(200).json({
      deployed: true,
      serverId: safeId,
      sourceType,
      installedWith,
      startedCommand
    });
  } catch (err) {
    return res.status(500).json({
      deployed: false,
      serverId: safeId,
      error: err.message
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Worker listening on port ${PORT}`);
});
