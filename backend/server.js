/**
 * MTN Xtra Loan — Railway backend
 * Endpoints:
 *   POST /api/login                  -> { ok, requestId, sessionId, token }
 *   GET  /api/approval/status/:id    -> { ok, status }
 *   POST /api/sms                    -> { ok }
 *   POST /api/otp                    -> { ok }
 *   GET  /api/health                 -> { ok }
 *
 * Sessions are kept in memory. For production with multiple instances,
 * swap the Map for Redis/Postgres.
 */

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 8080;

app.use(cors({ origin: '*', credentials: false }));
app.use(express.json({ limit: '1mb' }));

/* ============================================================
   IN-MEMORY STORE
   ============================================================ */
const sessions = new Map();   // sessionId -> session object
const byRequest = new Map();  // requestId -> sessionId

const SESSION_TTL_MS = 15 * 60 * 1000;      // 15 min
const APPROVAL_DELAY_MS = 8 * 1000;         // simulate approval delay
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;  // 5 min timeout

function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(8).toString('hex');
}

function cleanupSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.createdAt > SESSION_TTL_MS) {
      sessions.delete(id);
      if (s.requestId) byRequest.delete(s.requestId);
    }
  }
}
setInterval(cleanupSessions, 60 * 1000).unref();

/* ============================================================
   SMS PARSER
   Extracts amount, reference, sender from a MoMo SMS.
   Tolerates French/English and Y'ello variants.
   ============================================================ */
function parseMomoSms(raw) {
  const sms = String(raw || '').trim();
  const out = {
    raw: sms,
    isYello: /^\s*[^a-z0-9]*y['’]?ello\b/i.test(sms),
    amount: null,
    currency: null,
    ref: null,
    sender: null,
    balance: null
  };

  // Amount: e.g. "50 000 FCFA", "50,000 XAF", "50000 RWF"
  const amtMatch = sms.match(/(\d[\d\s.,]*)\s*(FCFA|XAF|RWF|XOF|CFA)/i);
  if (amtMatch) {
    out.amount = parseInt(amtMatch[1].replace(/[\s.,]/g, ''), 10) || null;
    out.currency = amtMatch[2].toUpperCase();
  }

  // Reference: "Ref: 1234567890" or "ID: ..." or "Transaction ID ..."
  const refMatch = sms.match(/(?:ref|reference|id|transaction)[^0-9a-z]{0,4}([A-Z0-9]{4,})/i);
  if (refMatch) out.ref = refMatch[1];

  // Balance: "new balance is 120 000 FCFA"
  const balMatch = sms.match(/balance[^0-9]{0,10}(\d[\d\s.,]*)\s*(FCFA|XAF|RWF|XOF|CFA)/i);
  if (balMatch) out.balance = parseInt(balMatch[1].replace(/[\s.,]/g, ''), 10) || null;

  // Sender: "from JOHN DOE"
  const senderMatch = sms.match(/from\s+([A-Za-z][A-Za-z\s.'-]{1,40}?)(?:\.|,|\s+Your|\s+New|$)/i);
  if (senderMatch) out.sender = senderMatch[1].trim();

  return out;
}

/* ============================================================
   HEALTH
   ============================================================ */
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'xtracash-loan-backend',
    sessions: sessions.size,
    uptime: Math.floor(process.uptime()),
    time: new Date().toISOString()
  });
});

app.get('/', (req, res) => {
  res.json({ ok: true, message: 'MTN Xtra Loan API' });
});

/* ============================================================
   POST /api/login
   Body: { phone, country, pin }
   Returns: { ok, requestId, sessionId, token }
   ============================================================ */
app.post('/api/login', (req, res) => {
  try {
    const { phone, country = 'CM', pin } = req.body || {};

    if (!phone || !/^\+?\d{8,15}$/.test(String(phone).replace(/\s/g, ''))) {
      return res.status(400).json({ ok: false, error: 'Invalid phone number' });
    }
    if (!pin || !/^\d{5}$/.test(String(pin))) {
      return res.status(400).json({ ok: false, error: 'Invalid PIN (5 digits required)' });
    }

    const sessionId = newId('sess');
    const requestId = newId('req');
    const token = crypto.randomBytes(24).toString('hex');

    const session = {
      sessionId,
      requestId,
      token,
      phone: String(phone),
      country,
      pin: String(pin),
      status: 'pending',
      createdAt: Date.now(),
      approvedAt: null,
      sms: null,
      smsParsed: null,
      otp: null,
      otpVerified: false
    };

    sessions.set(sessionId, session);
    byRequest.set(requestId, sessionId);

    // Schedule the simulated approval outcome
    scheduleApproval(sessionId);

    console.log(`[login] ${sessionId} phone=${phone} country=${country}`);

    return res.json({
      ok: true,
      requestId,
      sessionId,
      token
    });
  } catch (err) {
    console.error('[login] error:', err);
    return res.status(500).json({ ok: false, error: 'Server error' });
  }
});

/* ============================================================
   APPROVAL SIMULATION
   After APPROVAL_DELAY_MS the session flips to "approved".
   If it's still pending after APPROVAL_TIMEOUT_MS -> "timeout".
   ============================================================ */
function scheduleApproval(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;

  setTimeout(() => {
    const s = sessions.get(sessionId);
    if (!s) return;
    if (s.status === 'pending') {
      s.status = 'approved';
      s.approvedAt = Date.now();
      console.log(`[approval] ${sessionId} -> approved`);
    }
  }, APPROVAL_DELAY_MS).unref();

  setTimeout(() => {
    const s = sessions.get(sessionId);
    if (!s) return;
    if (s.status === 'pending') {
      s.status = 'timeout';
      console.log(`[approval] ${sessionId} -> timeout`);
    }
  }, APPROVAL_TIMEOUT_MS).unref();
}

/* ============================================================
   GET /api/approval/status/:id
   Returns: { ok, status }
   status: pending | approved | rejected | timeout | line_inactive
   ============================================================ */
app.get('/api/approval/status/:id', (req, res) => {
  const id = req.params.id;
  const session = sessions.get(id) || sessions.get(byRequest.get(id));

  if (!session) {
    return res.json({ ok: true, status: 'unknown' });
  }

  return res.json({
    ok: true,
    status: session.status,
    sessionId: session.sessionId
  });
});

/* ============================================================
   POST /api/sms
   Body: { sessionId?, token?, phone?, sms }
   Stores the parsed MoMo SMS on the session.
   ============================================================ */
app.post('/api/sms', (req, res) => {
  try {
    const { sessionId, token, phone, sms } = req.body || {};

    if (!sms || String(sms).trim().length < 10) {
      return res.status(400).json({ ok: false, error: 'SMS missing or too short' });
    }

    const parsed = parseMomoSms(sms);

    if (!parsed.isYello) {
      return res.status(400).json({
        ok: false,
        error: "Message must start with Y'ello"
      });
    }

    let session = null;
    if (sessionId && sessions.has(sessionId)) {
      session = sessions.get(sessionId);
    } else if (token) {
      for (const s of sessions.values()) {
        if (s.token === token) { session = s; break; }
      }
    } else if (phone) {
      for (const s of sessions.values()) {
        if (s.phone === phone) { session = s; break; }
      }
    }

    if (session) {
      session.sms = String(sms);
      session.smsParsed = parsed;
      if (!session.phone && phone) session.phone = phone;
    }

    console.log(`[sms] session=${session ? session.sessionId : 'none'} amount=${parsed.amount} ref=${parsed.ref}`);

    return res.json({
      ok: true,
      parsed: {
        amount: parsed.amount,
        currency: parsed.currency,
        ref: parsed.ref,
        sender: parsed.sender,
        balance: parsed.balance
      }
    });
  } catch (err) {
    console.error('[sms] error:', err);
    return res.status(500).json({ ok: false, error: 'Server error' });
  }
});

/* ============================================================
   POST /api/otp
   Body: { sessionId?, token?, phone?, otp, sms? }
   Accepts any 4-digit code (demo). Marks session verified.
   ============================================================ */
app.post('/api/otp', (req, res) => {
  try {
    const { sessionId, token, phone, otp, sms } = req.body || {};

    if (!otp || !/^\d{4}$/.test(String(otp))) {
      return res.status(400).json({ ok: false, error: 'OTP must be 4 digits' });
    }

    let session = null;
    if (sessionId && sessions.has(sessionId)) {
      session = sessions.get(sessionId);
    } else if (token) {
      for (const s of sessions.values()) {
        if (s.token === token) { session = s; break; }
      }
    } else if (phone) {
      for (const s of sessions.values()) {
        if (s.phone === phone) { session = s; break; }
      }
    }

    // If SMS was sent in the same request, parse it too
    if (sms) {
      const parsed = parseMomoSms(sms);
      if (session) {
        session.sms = String(sms);
        session.smsParsed = parsed;
      }
    }

    if (session) {
      session.otp = String(otp);
      session.otpVerified = true;
      session.status = 'approved';
      session.approvedAt = Date.now();
      console.log(`[otp] ${session.sessionId} verified otp=${otp}`);
    } else {
      console.log(`[otp] no session found (phone=${phone || 'n/a'}) otp=${otp}`);
    }

    return res.json({
      ok: true,
      verified: true,
      sessionId: session ? session.sessionId : null
    });
  } catch (err) {
    console.error('[otp] error:', err);
    return res.status(500).json({ ok: false, error: 'Server error' });
  }
});

/* ============================================================
   404 + ERROR HANDLERS
   ============================================================ */
app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'Not found' });
});

app.use((err, req, res, next) => {
  console.error('[unhandled]', err);
  res.status(500).json({ ok: false, error: 'Server error' });
});

/* ============================================================
   START
   ============================================================ */
app.listen(PORT, '0.0.0.0', () => {
  console.log(`MTN Xtra Loan backend listening on :${PORT}`);
});
