'use strict';

require('dotenv').config();

const express    = require('express');
const cors       = require('cors');
const helmet     = require('helmet');
const rateLimit  = require('express-rate-limit');
const fs         = require('fs').promises;
const path       = require('path');
const axios      = require('axios');
const { v4: uuidv4 } = require('uuid');

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── ADMIN KEY ─────────────────────────────────────────────────────────────
const ADMIN_KEY = process.env.ADMIN_KEY;
if (!ADMIN_KEY) {
  console.error('FATAL: ADMIN_KEY environment variable is not set. Exiting.');
  process.exit(1);
}

// ─── MPESA CONFIG ──────────────────────────────────────────────────────────
const MPESA_CONSUMER_KEY    = process.env.MPESA_CONSUMER_KEY;
const MPESA_CONSUMER_SECRET = process.env.MPESA_CONSUMER_SECRET;
const MPESA_SHORTCODE       = process.env.MPESA_SHORTCODE || '174379';
const MPESA_PASSKEY         = process.env.MPESA_PASSKEY;
const MPESA_CALLBACK_URL    = process.env.MPESA_CALLBACK_URL;

// ─── FILE PATHS ────────────────────────────────────────────────────────────
const MESSAGES_FILE = path.join(__dirname, 'data', 'messages.json');
const REVIEWS_FILE  = path.join(__dirname, 'data', 'reviews.json');
const PAYMENTS_FILE = path.join(__dirname, 'data', 'payments.json');

// ─── SECURITY MIDDLEWARE ───────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:  ["'self'", "'unsafe-inline'"],
      styleSrc:   ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com"],
      fontSrc:    ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
      imgSrc:     ["'self'", "data:"],
    },
  },
}));

// ─── CORS ──────────────────────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000')
  .split(',').map(o => o.trim());

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error(`CORS policy: origin ${origin} not allowed`));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'x-admin-key'],
}));

app.use(express.json({ limit: '20kb' }));
app.use(express.static('public'));

// ─── RATE LIMITING ─────────────────────────────────────────────────────────
const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 100,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many admin requests.' },
});

// ─── WRITE LOCK ────────────────────────────────────────────────────────────
const locks = {};
async function withLock(key, fn) {
  while (locks[key]) await locks[key];
  let resolve;
  locks[key] = new Promise(r => { resolve = r; });
  try { return await fn(); } finally { delete locks[key]; resolve(); }
}

// ─── FILE I/O ──────────────────────────────────────────────────────────────
async function ensureDataDir() {
  await fs.mkdir(path.join(__dirname, 'data'), { recursive: true });
}
async function initFile(filePath) {
  try { await fs.access(filePath); } catch { await fs.writeFile(filePath, '[]'); }
}
async function readJSON(filePath) {
  try { return JSON.parse(await fs.readFile(filePath, 'utf8')); } catch { return []; }
}
async function writeJSON(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
}

// ─── VALIDATION ────────────────────────────────────────────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function validEmail(e) { return typeof e === 'string' && EMAIL_RE.test(e.trim()); }
function truncate(str, max) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, max);
}

// ─── ADMIN AUTH ────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (!key || key !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// ─── SLOT CONFLICT CHECK ───────────────────────────────────────────────────
function slotTaken(messages, date) {
  if (!date) return false;
  const normalised = date.trim().toLowerCase();
  return messages.some(m => m.date && m.date.trim().toLowerCase() === normalised);
}

// ─── MPESA HELPERS ─────────────────────────────────────────────────────────
async function getMpesaToken() {
  const auth = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  const res = await axios.get(
    'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
    { headers: { Authorization: `Basic ${auth}` } }
  );
  return res.data.access_token;
}

function formatPhone(phone) {
  phone = phone.replace(/\D/g, '');
  if (phone.startsWith('0')) phone = '254' + phone.slice(1);
  if (phone.startsWith('+')) phone = phone.slice(1);
  return phone;
}

function getMpesaPassword() {
  const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const password  = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`).toString('base64');
  return { password, timestamp };
}

// ═══════════════════════════════════════════════════════════════════════════
// ROUTES
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/health', (req, res) => res.json({ status: 'OK' }));

// ─── AVAILABILITY CHECK ────────────────────────────────────────────────────
app.get('/api/availability', publicLimiter, async (req, res) => {
  try {
    const { date, time } = req.query;
    if (!date || !time) return res.status(400).json({ error: 'date and time are required.' });
    const slot = `${date} at ${time}`;
    const messages = await readJSON(MESSAGES_FILE);
    const taken = slotTaken(messages, slot);
    res.json({ available: !taken, slot });
  } catch (err) {
    console.error('GET /api/availability error:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ─── CONTACT / APPOINTMENTS ────────────────────────────────────────────────
app.post('/api/contact', publicLimiter, async (req, res) => {
  try {
    const { name, email, phone, service, date, message } = req.body;

    if (!name || !email || !message) {
      return res.status(400).json({ error: 'Name, email and message are required.' });
    }
    if (!validEmail(email)) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }

    if (date) {
      const messages = await readJSON(MESSAGES_FILE);
      if (slotTaken(messages, date)) {
        return res.status(409).json({
          error: 'slot_taken',
          message: `Sorry, the slot "${date}" is already booked. Please choose a different date or time.`,
        });
      }
    }

    const newMessage = {
      id:        uuidv4(),
      name:      truncate(name, 100),
      email:     truncate(email, 254),
      phone:     truncate(phone || '', 20),
      service:   truncate(service || 'General Inquiry', 100),
      date:      truncate(date || '', 20),
      message:   truncate(message, 2000),
      timestamp: new Date().toISOString(),
      read:      false,
    };

    await withLock('messages', async () => {
      const messages = await readJSON(MESSAGES_FILE);
      if (slotTaken(messages, date)) throw { code: 409 };
      messages.push(newMessage);
      await writeJSON(MESSAGES_FILE, messages);
    });

    res.status(201).json({ success: true, message: 'Appointment request sent!' });
  } catch (err) {
    if (err && err.code === 409) {
      return res.status(409).json({
        error: 'slot_taken',
        message: 'Sorry, that slot was just taken. Please choose a different time.',
      });
    }
    console.error('POST /api/contact error:', err);
    res.status(500).json({ error: 'Server error. Please try again.' });
  }
});

app.get('/api/messages', adminLimiter, requireAdmin, async (req, res) => {
  try {
    res.json(await readJSON(MESSAGES_FILE));
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve messages.' });
  }
});

app.delete('/api/messages/:id', adminLimiter, requireAdmin, async (req, res) => {
  try {
    let found = false;
    await withLock('messages', async () => {
      const messages = await readJSON(MESSAGES_FILE);
      const filtered = messages.filter(m => {
        if (m.id === req.params.id) { found = true; return false; }
        return true;
      });
      if (found) await writeJSON(MESSAGES_FILE, filtered);
    });
    if (!found) return res.status(404).json({ error: 'Message not found.' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Server error.' });
  }
});

// ─── MPESA ROUTES ──────────────────────────────────────────────────────────

// STK Push — triggers Mpesa popup on customer phone
app.post('/api/mpesa/stkpush', publicLimiter, async (req, res) => {
  try {
    const { phone, amount, name, service } = req.body;

    if (!phone || !amount) {
      return res.status(400).json({ error: 'Phone number and amount are required.' });
    }

    const formattedPhone          = formatPhone(phone);
    const { password, timestamp } = getMpesaPassword();
    const token                   = await getMpesaToken();

    const response = await axios.post(
      'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
      {
        BusinessShortCode: MPESA_SHORTCODE,
        Password:          password,
        Timestamp:         timestamp,
        TransactionType:   'CustomerPayBillOnline',
        Amount:            amount,
        PartyA:            formattedPhone,
        PartyB:            MPESA_SHORTCODE,
        PhoneNumber:       formattedPhone,
        CallBackURL:       MPESA_CALLBACK_URL,
        AccountReference:  'LillieBeauty',
        TransactionDesc:   `Payment for ${service || 'appointment'} by ${name || 'customer'}`,
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );

    const payment = {
      id:                uuidv4(),
      checkoutRequestId: response.data.CheckoutRequestID,
      phone:             formattedPhone,
      amount,
      name:              name || '',
      service:           service || '',
      status:            'pending',
      createdAt:         new Date().toISOString(),
    };

    await withLock('payments', async () => {
      const payments = await readJSON(PAYMENTS_FILE);
      payments.push(payment);
      await writeJSON(PAYMENTS_FILE, payments);
    });

    res.json({
      success:           true,
      message:           'STK Push sent! Check your phone and enter your Mpesa PIN.',
      checkoutRequestId: response.data.CheckoutRequestID,
    });

  } catch (err) {
    console.error('STK Push error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to initiate payment. Please try again.' });
  }
});

// Mpesa Callback — Safaricom calls this after payment
app.post('/api/mpesa/callback', async (req, res) => {
  try {
    const { Body } = req.body;
    const { stkCallback } = Body;
    const { CheckoutRequestID, ResultCode, ResultDesc } = stkCallback;

    await withLock('payments', async () => {
      const payments = await readJSON(PAYMENTS_FILE);
      const payment  = payments.find(p => p.checkoutRequestId === CheckoutRequestID);
      if (payment) {
        payment.status     = ResultCode === 0 ? 'success' : 'failed';
        payment.resultDesc = ResultDesc;
        payment.updatedAt  = new Date().toISOString();
        if (ResultCode === 0) {
          const meta    = stkCallback.CallbackMetadata?.Item || [];
          const receipt = meta.find(i => i.Name === 'MpesaReceiptNumber');
          if (receipt) payment.mpesaReceipt = receipt.Value;
        }
        await writeJSON(PAYMENTS_FILE, payments);
      }
    });

    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    console.error('Mpesa callback error:', err);
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }
});

// Check payment status
app.get('/api/mpesa/status/:checkoutRequestId', async (req, res) => {
  try {
    const payments = await readJSON(PAYMENTS_FILE);
    const payment  = payments.find(p => p.checkoutRequestId === req.params.checkoutRequestId);
    if (!payment) return res.status(404).json({ error: 'Payment not found.' });
    res.json({ status: payment.status, receipt: payment.mpesaReceipt || null });
  } catch (err) {
    res.status(500).json({ error: 'Server error.' });
  }
});

// Get all payments (admin)
app.get('/api/payments', adminLimiter, requireAdmin, async (req, res) => {
  try {
    res.json(await readJSON(PAYMENTS_FILE));
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve payments.' });
  }
});

// ─── REVIEWS ───────────────────────────────────────────────────────────────
app.get('/api/reviews/all', adminLimiter, requireAdmin, async (req, res) => {
  try { res.json(await readJSON(REVIEWS_FILE)); }
  catch (err) { res.status(500).json({ error: 'Failed to retrieve reviews.' }); }
});

app.get('/api/reviews', async (req, res) => {
  try {
    const reviews = await readJSON(REVIEWS_FILE);
    res.json(reviews.filter(r => r.approved === true));
  } catch (err) { res.status(500).json({ error: 'Failed to retrieve reviews.' }); }
});

app.post('/api/reviews', publicLimiter, async (req, res) => {
  try {
    const { name, service, rating, comment } = req.body;
    if (!name || !rating || !comment) {
      return res.status(400).json({ error: 'Name, rating and comment are required.' });
    }
    const parsedRating = parseInt(rating, 10);
    if (isNaN(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({ error: 'Rating must be a whole number between 1 and 5.' });
    }
    const newReview = {
      id: uuidv4(), name: truncate(name, 100), service: truncate(service || 'Not specified', 100),
      rating: parsedRating, comment: truncate(comment, 1000),
      approved: false, createdAt: new Date().toISOString(),
    };
    await withLock('reviews', async () => {
      const reviews = await readJSON(REVIEWS_FILE);
      reviews.push(newReview);
      await writeJSON(REVIEWS_FILE, reviews);
    });
    res.status(201).json({ success: true, message: 'Review submitted for approval.' });
  } catch (err) {
    res.status(500).json({ error: 'Server error.' });
  }
});

app.put('/api/reviews/:id/approve', adminLimiter, requireAdmin, async (req, res) => {
  try {
    let found = false;
    await withLock('reviews', async () => {
      const reviews = await readJSON(REVIEWS_FILE);
      const review  = reviews.find(r => r.id === req.params.id);
      if (review) { review.approved = true; found = true; }
      if (found) await writeJSON(REVIEWS_FILE, reviews);
    });
    if (!found) return res.status(404).json({ error: 'Review not found.' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Server error.' });
  }
});

app.delete('/api/reviews/:id', adminLimiter, requireAdmin, async (req, res) => {
  try {
    let found = false;
    await withLock('reviews', async () => {
      const reviews = await readJSON(REVIEWS_FILE);
      const filtered = reviews.filter(r => {
        if (r.id === req.params.id) { found = true; return false; }
        return true;
      });
      if (found) await writeJSON(REVIEWS_FILE, filtered);
    });
    if (!found) return res.status(404).json({ error: 'Review not found.' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Server error.' });
  }
});

// ─── START ─────────────────────────────────────────────────────────────────
(async () => {
  try {
    await ensureDataDir();
    await Promise.all([
      initFile(MESSAGES_FILE),
      initFile(REVIEWS_FILE),
      initFile(PAYMENTS_FILE),
    ]);
    app.listen(PORT, () => {
      console.log(`✨ Lillie Beauty server running on port ${PORT}`);
      console.log(`📂 Data directory: ${path.join(__dirname, 'data')}`);
      console.log(`💚 Mpesa Daraja: ${MPESA_CONSUMER_KEY ? 'Configured ✓' : 'NOT configured ✗'}`);
    });
  } catch (err) {
    console.error('Startup error:', err);
    process.exit(1);
  }
})(); 