const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3001;
const BAN_FILE = path.join(__dirname, 'bans.json');
const REPORTS_FILE = path.join(__dirname, 'reports.json');

// Load bans from disk
function loadBans() {
  try {
    if (fs.existsSync(BAN_FILE)) {
      return new Set(JSON.parse(fs.readFileSync(BAN_FILE, 'utf8')));
    }
  } catch (e) {
    console.error('[bans] Failed to load:', e.message);
  }
  return new Set();
}

// Save bans to disk
function saveBans(bans) {
  try {
    fs.writeFileSync(BAN_FILE, JSON.stringify([...bans], null, 2));
  } catch (e) {
    console.error('[bans] Failed to save:', e.message);
  }
}

// Load reports
function loadReports() {
  try {
    if (fs.existsSync(REPORTS_FILE)) {
      return JSON.parse(fs.readFileSync(REPORTS_FILE, 'utf8'));
    }
  } catch (e) {}
  return [];
}

function saveReports(reports) {
  try {
    fs.writeFileSync(REPORTS_FILE, JSON.stringify(reports, null, 2));
  } catch (e) {
    console.error('[reports] Failed to save:', e.message);
  }
}

const bannedSessions = loadBans();
const reports = loadReports();

// Waiting queue for matching
let waitingQueue = [];
const connections = new Map(); // sessionId -> { ws, peerId, matched }

console.log('[server] Loaded bans:', bannedSessions.size);

// Create HTTP server for REST endpoints (admin API, reports)
const httpServer = http.createServer((req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Admin API: Ban a session
  if (req.method === 'POST' && req.url === '/admin/ban') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { sessionId, reason } = JSON.parse(body);
        if (!sessionId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'sessionId required' }));
          return;
        }
        bannedSessions.add(sessionId);
        saveBans(bannedSessions);

        // Disconnect if currently connected
        const conn = connections.get(sessionId);
        if (conn && conn.ws.readyState === WebSocket.OPEN) {
          conn.ws.send(JSON.stringify({ type: 'banned', reason: reason || 'Banned by admin' }));
          conn.ws.close();
        }

        console.log('[admin] Banned:', sessionId, reason || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Admin API: Unban a session
  if (req.method === 'POST' && req.url === '/admin/unban') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { sessionId } = JSON.parse(body);
        if (!sessionId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'sessionId required' }));
          return;
        }
        bannedSessions.delete(sessionId);
        saveBans(bannedSessions);
        console.log('[admin] Unbanned:', sessionId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Admin API: List bans
  if (req.method === 'GET' && req.url === '/admin/bans') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ bans: [...bannedSessions] }));
    return;
  }

  // Report endpoint (called by client)
  if (req.method === 'POST' && req.url === '/report') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const report = JSON.parse(body);
        report.timestamp = Date.now();
        report.id = crypto.randomUUID();
        reports.push(report);
        saveReports(reports);
        console.log('[report] Received:', report.id, 'from', report.reporterId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Admin API: List reports
  if (req.method === 'GET' && req.url === '/admin/reports') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reports }));
    return;
  }

  // Health check
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      connected: connections.size,
      waiting: waitingQueue.length,
      banned: bannedSessions.size
    }));
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// WebSocket server
const wss = new WebSocket.Server({ server: httpServer });

wss.on('connection', (ws, req) => {
  let sessionId = null;
  let peerId = null;
  let matched = false;

  console.log('[ws] New connection');

  ws.on('message', async (data) => {
    try {
      const msg = JSON.parse(data.toString());

      // Handle init first (before sessionId is set)
      if (msg.type === 'init' && msg.sessionId && !sessionId) {
        sessionId = msg.sessionId;

        // CHECK BAN
        if (bannedSessions.has(sessionId)) {
          console.log('[ban] Rejected banned session:', sessionId);
          ws.send(JSON.stringify({ type: 'banned', reason: 'You have been permanently banned. Contact administrator.' }));
          ws.close();
          return;
        }

        connections.set(sessionId, { ws, peerId: null, matched: false });
        console.log('[ws] Registered:', sessionId);

        // Send welcome
        ws.send(JSON.stringify({ type: 'welcome', sessionId }));

        // If they're trying to match, add to queue
        if (msg.action === 'match') {
          waitingQueue.push(sessionId);
          tryMatch(sessionId);
        }
        return;
      }

      // Ignore messages before init
      if (!sessionId) return;

      switch (msg.type) {
        case 'offer':
        case 'answer':
        case 'ice-candidate':
          // Forward to peer if matched
          if (peerId) {
            const peerConn = connections.get(peerId);
            if (peerConn && peerConn.ws.readyState === WebSocket.OPEN) {
              peerConn.ws.send(JSON.stringify({
                type: msg.type,
                payload: msg.payload,
                sessionId: sessionId
              }));
            }
          }
          break;

        case 'leave':
          handleLeave();
          break;

        default:
          console.log('[ws] Unknown message type:', msg.type);
      }
    } catch (e) {
      console.error('[ws] Message error:', e.message);
    }
  });

  ws.on('close', () => {
    handleLeave();
  });

  function handleLeave() {
    if (matched && peerId) {
      // Notify partner
      const peerConn = connections.get(peerId);
      if (peerConn && peerConn.ws.readyState === WebSocket.OPEN) {
        peerConn.ws.send(JSON.stringify({ type: 'partner-left' }));
        // Put peer back in queue
        waitingQueue.push(peerId);
        peerConn.matched = false;
        peerConn.peerId = null;
        tryMatch(peerId);
      }
    }

    // Remove from waiting queue
    waitingQueue = waitingQueue.filter(id => id !== sessionId);

    // Clean up
    connections.delete(sessionId);
    console.log('[ws] Disconnected:', sessionId, '| queue:', waitingQueue.length);
  }

  function tryMatch(id) {
    const conn = connections.get(id);
    if (!conn || conn.matched) return;

    // Find another waiting user
    const otherId = waitingQueue.find(qid => qid !== id);
    if (otherId) {
      const otherConn = connections.get(otherId);
      if (otherConn && !otherConn.matched) {
        // Match them!
        conn.matched = true;
        conn.peerId = otherId;
        otherConn.matched = true;
        otherConn.peerId = id;

        // Remove both from queue
        waitingQueue = waitingQueue.filter(qid => qid !== id && qid !== otherId);

        // Notify both - first one (conn) creates offer, second (otherConn) waits for offer
        conn.ws.send(JSON.stringify({ type: 'matched', sessionId: otherId }));
        otherConn.ws.send(JSON.stringify({ type: 'offer', payload: null, sessionId: id }));

        console.log('[match] Matched:', id, '<->', otherId);
      }
    }
  }

  // Handle initial connection - check ban, then add to queue
  ws.on('message', (data) => {
    if (sessionId) return; // Already initialized

    try {
      const msg = JSON.parse(data.toString());

      // First message should be 'init' with sessionId
      if (msg.type === 'init' && msg.sessionId) {
        sessionId = msg.sessionId;

        // CHECK BAN
        if (bannedSessions.has(sessionId)) {
          console.log('[ban] Rejected banned session:', sessionId);
          ws.send(JSON.stringify({ type: 'banned', reason: 'You have been permanently banned. Contact administrator.' }));
          ws.close();
          return;
        }

        connections.set(sessionId, { ws, peerId: null, matched: false });
        console.log('[ws] Registered:', sessionId);

        // Send welcome
        ws.send(JSON.stringify({ type: 'welcome', sessionId }));

        // If they're trying to match, add to queue
        if (msg.action === 'match') {
          waitingQueue.push(sessionId);
          tryMatch(sessionId);
        }
      }
    } catch (e) {
      // Not JSON or not init - ignore
    }
  });
});

// Periodic cleanup
setInterval(() => {
  // Clean dead connections
  for (const [id, conn] of connections) {
    if (conn.ws.readyState !== WebSocket.OPEN) {
      connections.delete(id);
      waitingQueue = waitingQueue.filter(qid => qid !== id);
    }
  }
}, 10000);

httpServer.listen(PORT, () => {
  console.log(`[server] Signaling + Admin API running on http://localhost:${PORT}`);
  console.log(`[server] WebSocket: ws://localhost:${PORT}`);
  console.log(`[server] Admin endpoints:`);
  console.log(`  POST /admin/ban   - { sessionId, reason? }`);
  console.log(`  POST /admin/unban - { sessionId }`);
  console.log(`  GET  /admin/bans  - list all banned sessions`);
  console.log(`  GET  /admin/reports - list all reports`);
  console.log(`  GET  /health - server status`);
});