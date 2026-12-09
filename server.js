const express = require("express");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const AdmZip = require("adm-zip");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const WORKER_API_KEY = process.env.WORKER_API_KEY;
const WORK_ROOT = "/tmp/bots";

function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const providedKey = req.headers["x-worker-key"];
  if (providedKey !== WORKER_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function runGitClone(repoUrl, targetDir) {
  return new Promise((resolve, reject) => {
    execFile("git", ["clone", "--depth", "1", repoUrl, targetDir], (err, stdout, stderr) => {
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

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    uptimeSeconds: Math.floor(process.uptime())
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
      await runGitClone(repoUrl, targetDir);
    } else if (sourceType === "zip") {
      if (!zipUrl) {
        return res.status(400).json({ error: "zipUrl is required for zip sourceType" });
      }
      await downloadAndExtractZip(zipUrl, targetDir);
    } else {
      return res.status(400).json({ error: "sourceType must be 'github' or 'zip'" });
    }

    const files = fs.readdirSync(targetDir);
    return res.status(200).json({
      deployed: true,
      serverId: safeId,
      sourceType,
      targetDir,
      files,
      startCommand: startCommand || null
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
    
