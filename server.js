'use strict';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { Server } = require('socket.io');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

const PORT = Number(process.env.PORT || process.env.APP_PORT || 3000);
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const ALLOWED_SENDER = (process.env.CANARA_FROM_EMAIL || '').trim().toLowerCase();
const MAX_TRANSACTIONS = 50;

if (!DASHBOARD_PASSWORD || DASHBOARD_PASSWORD.length < 12) {
  console.error('ERROR: Set DASHBOARD_PASSWORD to a strong password of at least 12 characters.');
  process.exit(1);
}
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error('ERROR: Set SESSION_SECRET to a random secret of at least 32 characters.');
  process.exit(1);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: false } });
const sessionMiddleware = session({
  name: 'canara.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'strict', secure: 'auto', maxAge: 12 * 60 *  60 * 1000 }
});

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: {
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'"],
    connectSrc: ["'self'", 'wss:', 'ws:'],
    imgSrc: ["'self'", 'data:'],
    objectSrc: ["'none'"],
    frameAncestors: ["'none'"]
  }
}}));
app.use(express.json({ limit: '20kb' }));
app.use(sessionMiddleware);
app.use('/api/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }));

io.engine.use(sessionMiddleware);
io.use((socket, next) => {
  if (socket.request.session && socket.request.session.authenticated) return next();
  next(new Error('Unauthorized'));
});

function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function requireAuth(req, res, next) {
  if (req.session && req.session.authenticated) return next();
  return res.status(401).json({ error: 'Login required' });
}

const state = {
  connected: false,
  connecting: false,
  email: '',
  lastError: '',
  lastEventAt: null,
  transactions: [],
  seenUids: new Set(),
  monitor: null
};

function publicStatus() {
  return {
    connected: state.connected,
    connecting: state.connecting,
    email: state.email,
    lastError: state.lastError,
    lastEventAt: state.lastEventAt,
    transactions: state.transactions
  };
}
function publishStatus() { io.emit('status', publicStatus()); }
function normalizeText(value) { return String(value || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim(); }
function extractTransaction(parsed, uid) {
  const body = normalizeText(parsed.text || parsed.html || '');
  const combined = `${parsed.subject || ''} ${body}`;
  if (!/\bCREDITED\b/i.test(combined)) return null;
  const refMatch = combined.match(/UPI\s*Ref\s*No\.?\s*[:：]?\s*([A-Z0-9-]{6,})/i);
  const amountMatch = combined.match(/INR\s*([0-9,]+(?:\.\d{1,2})?)\s*has\s*been\s*CREDITED/i);
  if (!refMatch || !amountMatch) return null;
  const balanceMatch = combined.match(/Total\s+Available\s+Balance\s+INR\s*([0-9,]+(?:\.\d{1,2})?)/i);
  const senderMatch = combined.match(/\bfrom\s+(.+?)\s+with\s+UPI\s*Ref\s*No/i);
  const fromAddress = (parsed.from?.value || []).map(v => v.address).filter(Boolean).join(', ');
  if (ALLOWED_SENDER && !fromAddress.toLowerCase().split(/[, ]+/).includes(ALLOWED_SENDER)) return null;
  return {
    id: `${uid}-${refMatch[1]}`,
    uid,
    status: 'CREDITED',
    amount: Number(amountMatch[1].replace(/,/g, '')),
    currency: 'INR',
    utr: refMatch[1],
    sender: senderMatch ? senderMatch[1].trim() : 'Not available',
    bankEmailFrom: fromAddress || 'Not available',
    balance: balanceMatch ? Number(balanceMatch[1].replace(/,/g, '')) : null,
    receivedAt: parsed.date ? parsed.date.toISOString() : new Date().toISOString(),
    subject: parsed.subject || ''
  };
}

class GmailIdleMonitor {
  constructor(email, password) {
    this.email = email;
    this.password = password;
    this.client = null;
    this.stopping = false;
    this.fetching = false;
    this.fetchAgain = false;
    this.lastUid = 0;
    this.runPromise = null;
  }
  start() {
    this.runPromise = this.run();
    return this.runPromise;
  }
  async stop() {
    this.stopping = true;
    try { if (this.client) this.client.close(); } catch (_) {}
  }
  async fetchNew(upperUid) {
    if (!this.client || !this.client.mailbox || this.fetching) {
      this.fetchAgain = true;
      return;
    }
    this.fetching = true;
    try {
      const upper = Number(upperUid || (this.client.mailbox.uidNext - 1));
      if (!Number.isFinite(upper) || upper <= this.lastUid) return;
      const range = `${this.lastUid + 1}:${upper}`;
      for await (const msg of this.client.fetch(range, { uid: true, source: true }, { uid: true })) {
        this.lastUid = Math.max(this.lastUid, msg.uid);
        if (!msg.source || state.seenUids.has(msg.uid)) continue;
        state.seenUids.add(msg.uid);
        if (state.seenUids.size > 5000) state.seenUids.delete(state.seenUids.values().next().value);
        try {
          const parsed = await simpleParser(msg.source);
          const tx = extractTransaction(parsed, msg.uid);
          if (!tx) continue;
          if (state.transactions.some(t => t.utr === tx.utr)) continue;
          state.transactions.unshift(tx);
          state.transactions = state.transactions.slice(0, MAX_TRANSACTIONS);
          state.lastEventAt = new Date().toISOString();
          io.emit('transaction', tx);
          publishStatus();
          console.log(`New credited email parsed; UTR=${tx.utr}, amount=${tx.amount}`);
        } catch (err) {
          console.error('Email parse error:', err.message);
        }
      }
      state.lastError = '';
    } finally {
      this.fetching = false;
      if (this.fetchAgain && !this.stopping) {
        this.fetchAgain = false;
        setImmediate(() => this.fetchNew());
      }
    }
  }
  async run() {
    let retryMs = 3000;
    while (!this.stopping) {
      try {
        state.connecting = true;
        state.lastError = '';
        publishStatus();
        this.client = new ImapFlow({
          host: 'imap.gmail.com', port: 993, secure: true,
          auth: { user: this.email, pass: this.password },
          logger: false,
          socketTimeout: 10 * 60 * 1000,
          greetingTimeout: 30000
        });
        this.client.on('error', err => {
          state.lastError = `Gmail connection: ${err.message}`;
          console.error(state.lastError);
          publishStatus();
        });
        await this.client.connect();
        const lock = await this.client.getMailboxLock('INBOX');
        try {
          if (this.lastUid === 0) this.lastUid = Math.max(0, (this.client.mailbox.uidNext || 1) - 1);
          state.connected = true;
          state.connecting = false;
          state.email = this.email;
          state.lastError = '';
          publishStatus();
          console.log(`IMAP IDLE connected for ${this.email}`);
          await this.fetchNew(this.client.mailbox.uidNext - 1);
          this.client.on('exists', () => this.fetchNew());
          retryMs = 3000;
          await new Promise(resolve => {
            this.client.once('close', resolve);
            this.client.once('end', resolve);
          });
        } finally {
          lock.release();
        }
      } catch (err) {
        state.lastError = err.message || 'Gmail connection failed';
        console.error('IMAP reconnect:', state.lastError);
      } finally {
        state.connected = false;
        state.connecting = false;
        publishStatus();
        try { if (this.client) this.client.close(); } catch (_) {}
        this.client = null;
      }
      if (!this.stopping) {
        await new Promise(resolve => setTimeout(resolve, retryMs));
        retryMs = Math.min(retryMs * 2, 60000);
      }
    }
  }
}

app.post('/api/login', (req, res) => {
  const password = req.body && req.body.password;
  if (!safeEqual(password || '', DASHBOARD_PASSWORD)) return res.status(401).json({ error: 'गलत Dashboard Password' });
  req.session.authenticated = true;
  req.session.save(err => err ? res.status(500).json({ error: 'Session error' }) : res.json({ ok: true }));
});
app.post('/api/logout', requireAuth, async (req, res) => {
  if (state.monitor) { await state.monitor.stop(); state.monitor = null; }
  state.connected = false; state.connecting = false; state.email = '';
  req.session.destroy(() => res.json({ ok: true }));
  publishStatus();
});
app.get('/api/status', requireAuth, (req, res) => res.json(publicStatus()));
app.post('/api/connect', requireAuth, async (req, res) => {
  const email = String(req.body?.email || '').trim();
  const password = String(req.body?.appPassword || '').replace(/\s/g, '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'सही Gmail ID डालें' });
  if (password.length < 12) return res.status(400).json({ error: 'Google App Password सही डालें' });
  if (state.monitor) await state.monitor.stop();
  state.transactions = [];
  state.seenUids.clear();
  state.lastEventAt = null;
  state.monitor = new GmailIdleMonitor(email, password);
  state.monitor.start().catch(err => console.error('Monitor stopped:', err.message));
  res.json({ ok: true, message: 'Gmail connection शुरू हो गया है। Status कुछ सेकंड में अपडेट होगा।' });
});
app.use(express.static('public', { extensions: ['html'] }));
app.get('*', (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'index.html')));

server.listen(PORT, '0.0.0.0', () => console.log(`Canara monitor listening on ${PORT}`));
