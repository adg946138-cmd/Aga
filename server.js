
'use strict';

const express = require('express');
const http = require('http');
const cors = require('cors');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

// Altare automatically provides PORT.
// Do not manually set PORT in environment variables.
const PORT = Number(process.env.PORT || 3000);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('CONFIG ERROR: Platform-provided PORT is invalid.');
  process.exit(1);
}

const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || '')
  .split(',')
  .map(v => v.trim())
  .filter(Boolean);

const CANARA_FROM_EMAIL = (process.env.CANARA_FROM_EMAIL || '')
  .trim()
  .toLowerCase();

if (DASHBOARD_PASSWORD.length < 12) {
  console.error('CONFIG ERROR: DASHBOARD_PASSWORD must be at least 12 characters.');
  process.exit(1);
}

if (!ALLOWED_ORIGINS.length) {
  console.error('CONFIG ERROR: Set ALLOWED_ORIGIN to your Wasmer frontend URL.');
  process.exit(1);
}

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: (origin, cb) =>
      cb(null, !origin || ALLOWED_ORIGINS.includes(origin)),
    methods: ['GET', 'POST'],
    allowedHeaders: ['Authorization', 'Content-Type']
  },
  transports: ['websocket', 'polling']
});

app.disable('x-powered-by');

app.use(cors({
  origin(origin, cb) {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      return cb(null, true);
    }
    return cb(new Error('Origin not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type'],
  maxAge: 86400
}));

app.use(express.json({ limit: '20kb' }));

app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// Session and transaction storage
const sessions = new Map();
const transactions = [];
const MAX_TRANSACTIONS = 50;

let monitor = null;
let loginFailures = new Map();

function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));

  return aa.length === bb.length &&
    crypto.timingSafeEqual(aa, bb);
}

function getBearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

function requireAuth(req, res, next) {
  const token = getBearer(req);
  const session = sessions.get(token);

  if (!session || session.expiresAt < Date.now()) {
    if (token) sessions.delete(token);

    return res.status(401).json({
      error: 'लॉगिन समाप्त हो गया। दोबारा लॉगिन करें।'
    });
  }

  session.expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  req.sessionToken = token;

  next();
}

function emitState() {
  io.emit('state', publicState());
}

function publicState() {
  return {
    connected: Boolean(monitor && monitor.connected),
    email: monitor ? monitor.email : '',
    lastError: monitor ? monitor.lastError : '',
    transactions: transactions.slice(0, MAX_TRANSACTIONS)
  };
}

function addTransaction(tx) {
  const duplicate = transactions.some(t =>
    (tx.utr && t.utr === tx.utr) ||
    (tx.messageId && t.messageId === tx.messageId)
  );

  if (duplicate) return;

  transactions.unshift(tx);

  if (transactions.length > MAX_TRANSACTIONS) {
    transactions.length = MAX_TRANSACTIONS;
  }

  emitState();
}

function extractAmount(text) {
  const patterns = [
    /(?:INR|Rs\.?|₹)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i,
    /(?:amount|amt)\s*(?:is|:|-)??\s*(?:INR|Rs\.?|₹)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i
  ];

  for (const re of patterns) {
    const m = text.match(re);

    if (m) {
      return Number(m[1].replace(/,/g, ''));
    }
  }

  return null;
}

function extractUtr(text) {
  const patterns = [
    /(?:UPI\s*(?:reference|ref(?:erence)?|txn|transaction)?\s*(?:number|no\.?|id)?|UTR)\s*[:#\-]?\s*([A-Z0-9]{8,24})/i,
    /(?:RRN)\s*[:#\-]?\s*([A-Z0-9]{8,24})/i
  ];

  for (const re of patterns) {
    const m = text.match(re);

    if (m) return m[1].toUpperCase();
  }

  return '';
}

function extractBalance(text) {
  const m = text.match(
    /(?:available\s+balance|avail(?:able)?\.?\s*bal(?:ance)?|closing\s+balance)\s*[:\-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i
  );

  return m ? Number(m[1].replace(/,/g, '')) : null;
}

async function parseMail(source, envelope) {
  const parsed = await simpleParser(source);

  const fromAddress = (
    parsed.from?.value?.[0]?.address ||
    envelope?.from?.[0]?.address ||
    ''
  ).toLowerCase();

  const fromName =
    parsed.from?.value?.[0]?.name ||
    envelope?.from?.[0]?.name ||
    'Canara Bank';

  if (CANARA_FROM_EMAIL && fromAddress !== CANARA_FROM_EMAIL) {
    return null;
  }

  const body = `${parsed.subject || ''}\n${parsed.text || ''}`;

  const fromLooksCanara =
    /canara/i.test(fromAddress) ||
    /canara/i.test(fromName) ||
    /canara/i.test(parsed.subject || '');

  const isCredit =
    /\b(credited|credit(ed)?|deposited|received)\b/i.test(body);

  if (!fromLooksCanara || !isCredit) return null;

  return {
    id: crypto.randomUUID(),
    messageId: parsed.messageId || '',
    date: (parsed.date || new Date()).toISOString(),
    sender: fromName || fromAddress,
    amount: extractAmount(body),
    utr: extractUtr(body),
    balance: extractBalance(body),
    subject: parsed.subject || 'Canara Bank credit alert',
    status: 'CREDIT'
  };
}

// Gmail IMAP Monitor
class GmailMonitor {
  constructor(email, appPassword) {
    this.email = email;
    this.appPassword = appPassword;
    this.client = null;
    this.running = false;
    this.connected = false;
    this.lastError = '';
    this.lastUid = 0;
    this.fetching = false;
    this.fetchAgain = false;
    this.wake = null;
  }

  async start() {
    this.running = true;
    this.loop().catch(err =>
      console.error('IMAP loop:', err.message)
    );
  }

  async stop() {
    this.running = false;

    try {
      if (this.client) await this.client.logout();
    } catch (_) {}

    if (this.wake) this.wake();
  }

  async queueFetch() {
    if (this.fetching) {
      this.fetchAgain = true;
      return;
    }

    this.fetching = true;

    try {
      do {
        this.fetchAgain = false;

        if (
          !this.client ||
          !this.client.usable ||
          !this.client.mailbox
        ) break;

        const fromUid = this.lastUid + 1;

        for await (
          const msg of this.client.fetch(
            `${fromUid}:*`,
            {
              uid: true,
              source: true,
              envelope: true
            },
            { uid: true }
          )
        ) {
          if (msg.uid <= this.lastUid) continue;

          this.lastUid = msg.uid;

          if (!msg.source) continue;

          try {
            const tx = await parseMail(msg.source, msg.envelope);

            if (tx) addTransaction(tx);

          } catch (err) {
            console.error('Email parse error:', err.message);
          }
        }

      } while (this.fetchAgain && this.running);

    } catch (err) {
      this.lastError = `ईमेल पढ़ने में समस्या: ${err.message}`;
      emitState();

    } finally {
      this.fetching = false;
    }
  }

  async loop() {
    let delay = 3000;

    while (this.running) {
      try {
        this.client = new ImapFlow({
          host: 'imap.gmail.com',
          port: 993,
          secure: true,
          auth: {
            user: this.email,
            pass: this.appPassword
          },
          logger: false,
          socketTimeout: 60000,
          tls: {
            rejectUnauthorized: true
          }
        });

        this.client.on('error', err => {
          this.lastError = `Gmail: ${err.message}`;
          emitState();
        });

        this.client.on('close', () => {
          if (this.wake) this.wake();
        });

        await this.client.connect();
        await this.client.mailboxOpen('INBOX');

        // Only monitor new emails, not old emails.
        this.lastUid = Math.max(
          0,
          Number(this.client.mailbox.uidNext || 1) - 1
        );

        this.connected = true;
        this.lastError = '';
        delay = 3000;

        emitState();

        this.client.on('exists', () => this.queueFetch());

        await new Promise(resolve => {
          this.wake = resolve;
        });

      } catch (err) {
        this.connected = false;
        this.lastError = `Gmail कनेक्शन: ${err.message}`;
        emitState();

      } finally {
        this.connected = false;
        emitState();

        const old = this.client;
        this.client = null;

        try {
          if (old && old.usable) await old.logout();
        } catch (_) {}

        this.wake = null;
      }

      if (this.running) {
        await new Promise(r => setTimeout(r, delay));
      }

      delay = Math.min(delay * 2, 60000);
    }
  }
}

// Health check
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'canara-monitor-api'
  });
});

// Dashboard status
app.get('/api/status', requireAuth, (_req, res) => {
  res.json(publicState());
});

// Login API
app.post('/api/login', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();

  const entry = loginFailures.get(ip) || {
    count: 0,
    until: 0
  };

  if (entry.until > now) {
    return res.status(429).json({
      error: 'बहुत अधिक प्रयास। 10 मिनट बाद कोशिश करें।'
    });
  }

  const password = String(req.body?.password || '');

  if (!safeEqual(password, DASHBOARD_PASSWORD)) {
    entry.count += 1;

    if (entry.count >= 8) {
      entry.count = 0;
      entry.until = now + 10 * 60 * 1000;
    }

    loginFailures.set(ip, entry);

    return res.status(401).json({
      error: 'पासवर्ड सही नहीं है।'
    });
  }

  loginFailures.delete(ip);

  const token = crypto.randomBytes(32).toString('hex');

  sessions.set(token, {
    expiresAt: now + 12 * 60 * 60 * 1000
  });

  res.json({
    token,
    expiresIn: 43200
  });
});

// Connect Gmail
app.post('/api/connect-gmail', requireAuth, async (req, res) => {
  const email = String(req.body?.email || '')
    .trim()
    .toLowerCase();

  const appPassword = String(req.body?.appPassword || '')
    .replace(/\s/g, '');

  if (!/^[^\s@]+@gmail\.com$/i.test(email)) {
    return res.status(400).json({
      error: 'Gmail address सही दर्ज करें।'
    });
  }

  if (!/^[a-z0-9]{16}$/i.test(appPassword)) {
    return res.status(400).json({
      error: 'Google का 16-character App Password दर्ज करें।'
    });
  }

  if (monitor) await monitor.stop();

  monitor = new GmailMonitor(email, appPassword);

  await monitor.start();

  res.json({
    ok: true,
    message: 'Gmail कनेक्शन शुरू कर दिया गया है।'
  });
});

// Disconnect Gmail
app.post('/api/disconnect-gmail', requireAuth, async (_req, res) => {
  if (monitor) await monitor.stop();

  monitor = null;

  emitState();

  res.json({ ok: true });
});

// Logout
app.post('/api/logout', requireAuth, async (req, res) => {
  sessions.delete(req.sessionToken);

  res.json({ ok: true });
});

// Socket.IO authentication
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;

  const session = sessions.get(String(token || ''));

  if (!session || session.expiresAt < Date.now()) {
    return next(new Error('unauthorized'));
  }

  session.expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  socket.data.token = String(token);

  next();
});

io.on('connection', socket => {
  socket.emit('state', publicState());
});

// Start server on platform-provided PORT
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Canara backend listening on 0.0.0.0:${PORT}`);
  console.log(`Allowed frontend origins: ${ALLOWED_ORIGINS.join(', ')}`);
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  if (monitor) await monitor.stop();

  server.close(() => process.exit(0));
});

process.on('SIGINT', async () => {
  if (monitor) await monitor.stop();

  server.close(() => process.exit(0));
});
