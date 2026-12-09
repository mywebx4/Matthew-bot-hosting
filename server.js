const express = require("express");
const app = express();

app.use(express.json());

const PORT = process.env.PORT || 3000;
const WORKER_API_KEY = process.env.WORKER_API_KEY;

function authenticate(req, res, next) {
  if (!WORKER_API_KEY) return next();
  const providedKey = req.headers["x-worker-key"];
  if (providedKey !== WORKER_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    uptimeSeconds: Math.floor(process.uptime())
  });
});

app.post("/api/deploy", authenticate, (req, res) => {
  const { serverId, sourceType, repoUrl, zipUrl, startCommand } = req.body || {};

  if (!serverId || !sourceType) {
    return res.status(400).json({
      error: "serverId and sourceType are required"
    });
  }

  return res.status(202).json({
    accepted: true,
    serverId,
    sourceType,
    repoUrl: repoUrl || null,
    zipUrl: zipUrl || null,
    startCommand: startCommand || null
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Worker listening on port ${PORT}`);
});
