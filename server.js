const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const app = express();
const PORT = process.env.PORT || 3001;
const REPORT_THRESHOLD = 3; // Auto-ban after 3 reports

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiting for API endpoints
const rateLimits = new Map();
function rateLimit(maxRequests = 10, windowMs = 60000) {
  return (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress;
    const now = Date.now();
    const key = `${ip}:${req.path}`;

    if (!rateLimits.has(key)) {
      rateLimits.set(key, []);
    }

    const requests = rateLimits.get(key).filter(t => now - t < windowMs);
    if (requests.length >= maxRequests) {
      return res.status(429).json({ error: 'Too many requests, please slow down' });
    }

    requests.push(now);
    rateLimits.set(key, requests);
    next();
  };
}

// Cleanup rate limits periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, requests] of rateLimits.entries()) {
    const valid = requests.filter(t => now - t < 60000);
    if (valid.length === 0) rateLimits.delete(key);
    else rateLimits.set(key, valid);
  }
}, 60000);

// ===== BAN SYSTEM =====
const BANS_FILE = path.join(__dirname, 'bans.json');

function loadBans() {
  try {
    const data = fs.readFileSync(BANS_FILE, 'utf8');
    return JSON.parse(data);
  } catch (e) {
    return {};
  }
}

function saveBans(bans) {
  fs.writeFileSync(BANS_FILE, JSON.stringify(bans, null, 2));
}

function isBanned(userId) {
  const bans = loadBans();
  return !!bans[userId];
}

function banUser(userId) {
  const bans = loadBans();
  bans[userId] = true;
  saveBans(bans);
}

function unbanUser(userId) {
  const bans = loadBans();
  delete bans[userId];
  saveBans(bans);
}

// ===== REPORT STORAGE =====
const REPORTS_FILE = path.join(__dirname, 'reports.json');

function loadReports() {
  try {
    const data = fs.readFileSync(REPORTS_FILE, 'utf8');
    return JSON.parse(data);
  } catch (e) {
    return [];
  }
}

function saveReports(reports) {
  fs.writeFileSync(REPORTS_FILE, JSON.stringify(reports, null, 2));
}

function addReport(report) {
  const reports = loadReports();
  reports.push({
    ...report,
    id: Date.now().toString(36) + Math.random().toString(36).slice(2),
    createdAt: new Date().toISOString()
  });
  saveReports(reports);
}

// ===== VERIFICATION API =====
app.post('/verify', rateLimit(5, 60000), (req, res) => {
  const { userId, answers } = req.body;

  if (!userId || !answers) {
    return res.status(400).json({ error: 'Missing userId or answers' });
  }

  if (isBanned(userId)) {
    return res.status(403).json({ error: 'User is permanently banned' });
  }

  const q1 = answers.q1;
  const q2 = answers.q2;
  const q3 = answers.q3;

  const correct = (q1 === '1' && q2 === '2' && q3 === '2');

  if (correct) {
    res.json({ success: true, message: 'Verified' });
  } else {
    banUser(userId);
    res.status(403).json({ error: 'Verification failed – user banned' });
  }
});

app.post('/unban', rateLimit(5, 60000), (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'Missing userId' });

  unbanUser(userId);
  res.json({ success: true, message: 'User unbanned' });
});

// ===== ADMIN ENDPOINTS =====
// Simple admin key check (in production, use proper auth)
const ADMIN_KEY = process.env.ADMIN_KEY || 'chakma-admin-secret';

function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'] || req.query.adminKey;
  if (key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized: invalid admin key' });
  }
  next();
}

// Get all banned users
app.get('/admin/bans', rateLimit(10, 60000), requireAdmin, (req, res) => {
  const bans = loadBans();
  const bannedUsers = Object.keys(bans).filter(id => bans[id]);
  res.json({ bans: bannedUsers, count: bannedUsers.length });
});

// Get all reports
app.get('/admin/reports', rateLimit(10, 60000), requireAdmin, (req, res) => {
  const reports = loadReports();
  res.json({ reports, count: reports.length });
});

// Get active WebSocket connections count
app.get('/admin/stats', rateLimit(10, 60000), requireAdmin, (req, res) => {
  let activePairs = 0;
  let waitingCount = waiting.size;

  wss.clients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN && ws.pair) activePairs++;
  });

  res.json({
    activeConnections: wss.clients.size,
    waitingPeers: waitingCount,
    activePairs: activePairs / 2,
    uptime: process.uptime()
  });
});

// Manually ban a user
app.post('/admin/ban', rateLimit(5, 60000), requireAdmin, (req, res) => {
  const { userId, reason } = req.body;
  if (!userId) return res.status(400).json({ error: 'Missing userId' });

  banUser(userId);
  console.log(`[admin-ban] User ${userId} banned by admin${reason ? ': ' + reason : ''}`);
  res.json({ success: true, message: 'User banned' });
});

// Delete a specific report
app.delete('/admin/reports/:id', rateLimit(5, 60000), requireAdmin, (req, res) => {
  const reports = loadReports();
  const index = reports.findIndex(r => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Report not found' });

  reports.splice(index, 1);
  saveReports(reports);
  res.json({ success: true, message: 'Report deleted' });
});

app.post('/report', rateLimit(5, 60000), (req, res) => {
  const { reporterId, reportedId, reason, sessionId, message } = req.body;
  if (!reporterId || !reportedId || !reason) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  addReport({
    reporterId,
    reportedId,
    reason,
    sessionId,
    message
  });

  // Check if reported user should be auto-banned
  const reports = loadReports();
  const reportsAgainstUser = reports.filter(r => r.reportedId === reportedId).length;

  if (reportsAgainstUser >= REPORT_THRESHOLD) {
    banUser(reportedId);
    console.log(`[auto-ban] User ${reportedId} banned after ${reportsAgainstUser} reports`);
  }

  res.json({ success: true, message: 'Report submitted' });
});

app.get('/', (req, res) => {
  res.send('Chakma Chat Backend is running');
});

// ===== CREATE HTTP SERVER =====
const server = http.createServer(app);

// ===== WEBSOCKET SIGNALING (attached to same port) =====
const wss = new WebSocket.Server({ server });

const waiting = new Map();
const MAX_WAIT = 60000;

console.log(`𑄌𑄋𑄴𑄟𑄳𑄦 Signaling server attached to HTTP server`);

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    switch (msg.type) {
      case 'offer':
        handleOffer(ws, msg.payload, msg.sessionId);
        break;
      case 'answer':
      case 'ice-candidate':
        forwardToPair(ws, msg);
        break;
      case 'leave':
        cleanup(ws);
        break;
    }
  });

  ws.on('close', () => cleanup(ws));
  ws.on('error', (err) => console.error('[ws] error', err.message));
});

// Heartbeat
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on('close', () => clearInterval(interval));

function handleOffer(ws, offer, sessionId) {
  waiting.set(ws, { offer, time: Date.now(), sessionId });
  tryMatch(ws);
}

function tryMatch(ws) {
  for (const [other, data] of waiting) {
    if (other !== ws && other.readyState === WebSocket.OPEN) {
      ws.pair = other;
      other.pair = ws;

      // Send offer to the other peer with sessionId
      other.send(JSON.stringify({ type: 'offer', payload: data.offer, sessionId: data.sessionId }));
      // Notify the offering peer they're matched with the other's sessionId
      ws.send(JSON.stringify({ type: 'matched', sessionId: data.sessionId }));

      waiting.delete(ws);
      waiting.delete(other);
      console.log('[match] paired 2 peers');
      return;
    }
  }
  setTimeout(() => {
    const entry = waiting.get(ws);
    if (entry && Date.now() - entry.time > MAX_WAIT) {
      ws.send(JSON.stringify({ type: 'timeout' }));
      cleanup(ws);
    }
  }, MAX_WAIT);
}

function forwardToPair(ws, msg) {
  if (ws.pair && ws.pair.readyState === WebSocket.OPEN) {
    ws.pair.send(JSON.stringify(msg));
  }
}

function cleanup(ws) {
  if (ws.pair) {
    ws.pair.send(JSON.stringify({ type: 'partner-left' }));
    ws.pair.pair = null;
  }
  waiting.delete(ws);
}

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('[server] shutting down');
  server.close(() => process.exit(0));
});

server.listen(PORT, () => {
  console.log(`Backend + Signaling running on http://localhost:${PORT}`);
});