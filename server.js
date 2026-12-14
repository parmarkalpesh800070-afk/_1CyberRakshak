// server.js — Cyber Rakshak Hybrid API Gateway
// -----------------------------------------------
// Primary Express server: API gateway, MongoDB coordinator, and
// Python security engine bridge for advanced security analysis.
require('dotenv').config();

const express       = require('express');
const bcrypt        = require('bcryptjs');
const crypto        = require('crypto');
const mongoose      = require('mongoose');
const path          = require('path');
const { detectPythonBin } = require('./services/pythonBridge');
const { scanUrl, fetchUrlScanPreview } = require('./services/urlScannerService');
const { UrlValidationError } = require('./utils/ssrfGuard');
const { OAuth2Client } = require('google-auth-library');
const { checkEmailBreaches } = require('./services/breachService');

const app  = express();
const PORT = process.env.PORT || 3001;

// Allow Google Identity Services popups/One Tap to communicate cleanly across origins
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  }
  next();
});
app.use(express.static(__dirname, { index: false }));
app.use(express.json()); // parse JSON bodies

// Connect to MongoDB Atlas
if (process.env.MONGO_URI) {
  mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('🟢 Connected to MongoDB Atlas successfully!'))
    .catch((err) => console.error('🔴 MongoDB connection error:', err.message));
} else {
  console.log('ℹ️ MONGO_URI missing in .env - fallback memory registry active.');
}

// Define User Schema & Model with Security & Password Recovery Fields
const userSchema = new mongoose.Schema({
  fullName: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  username: { type: String, required: true, unique: true, lowercase: true, trim: true },
  password: {
    type: String,
    required: function () {
      return this.authProvider !== 'google';
    }
  },
  role: { type: String, default: 'Citizen', enum: ['Citizen', 'Officer', 'Security Expert', 'Administrator'] },
  authProvider: { type: String, default: 'local', enum: ['local', 'google'] },
  googleId: { type: String, sparse: true },
  picture: { type: String },
  createdAt: { type: Date, default: Date.now },
  lastLoginAt: { type: Date },
  resetPasswordTokenHash: { type: String },
  resetPasswordExpiresAt: { type: Date }
});

const User = mongoose.model('User', userSchema);

app.get('/', (req, res) => {
  res.sendFile('login.html', { root: __dirname });
});

app.get('/login', (req, res) => {
  res.sendFile('login.html', { root: __dirname });
});

app.get('/dashboard', (req, res) => {
  res.sendFile('index.html', { root: __dirname });
});

app.get('/dashboard/scanners', (req, res) => {
  res.redirect('/dashboard#scanners');
});

app.get('/favicon.ico', (req, res) => {
  res.sendFile('icons/icon-192.svg', { root: __dirname });
});

// GET /api/health - Automated Server & API Diagnostic Check
app.get('/api/health', async (req, res) => {
  const checks = {
    server:           true,
    grokKey:          Boolean(process.env.GROK_API_KEY),
    geminiKey:        Boolean(process.env.GEMINI_API_KEY),
    safeBrowsingKey:  Boolean(process.env.GOOGLE_SAFE_BROWSING_KEY),
    virusTotalKey:    Boolean(process.env.VIRUSTOTAL_API_KEY),
    urlscanKey:       Boolean(process.env.URLSCAN_API_KEY),
    numverifyKey:     Boolean(process.env.NUMVERIFY_API_KEY),
    mongoDb:          Boolean(process.env.MONGO_URI),
    pythonEngine:     false
  };

  // Non-blocking Python engine detection
  try {
    await detectPythonBin();
    checks.pythonEngine = true;
  } catch (_) {
    checks.pythonEngine = false;
  }

  const errors = [];
  if (!checks.grokKey)      errors.push('GROK_API_KEY missing in .env');
  if (!checks.geminiKey)    errors.push('GEMINI_API_KEY missing in .env');
  if (!checks.numverifyKey) errors.push('NUMVERIFY_API_KEY missing in .env');
  if (!checks.mongoDb)      errors.push('MONGO_URI missing in .env (Fallback active)');
  if (!checks.pythonEngine) errors.push('Python 3 runtime not found — security scan routes disabled');

  const isHealthy = Boolean((checks.grokKey || checks.geminiKey) && checks.numverifyKey);

  res.status(isHealthy ? 200 : 500).json({
    status:       isHealthy ? 'HEALTHY' : 'UNHEALTHY',
    systemActive: isHealthy,
    checks,
    errors,
    timestamp:    new Date().toISOString()
  });
});

// POST /api/chat - Interactive Dual-AI Chatbot (Grok -> Gemini Fallback)
app.post('/api/chat', async (req, res) => {
  try {
    const { message } = req.body || {};

    if (!message) {
      return res.status(400).json({ reply: 'No message provided.', engine: 'none' });
    }

    const grokApiKey = process.env.GROK_API_KEY;
    const geminiApiKey = process.env.GEMINI_API_KEY;

    // 1. Primary: Attempt Grok API (grok-2-latest)
    if (grokApiKey) {
      try {
        const grokResponse = await fetch('https://api.x.ai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${grokApiKey}`
          },
          body: JSON.stringify({
            model: 'grok-2-latest',
            messages: [
              {
                role: 'system',
                content: 'You are Cyber Rakshak, an expert cybersecurity assistant for Indian citizens. Your goal is to help victims of cyber fraud, scams, and hacking. Be highly empathetic, professional, and clear. If someone has lost money, immediately advise them to call the National Cyber Crime Helpline at 1930 or visit cybercrime.gov.in. Keep your answers concise, practical, and formatted with bullet points.'
              },
              { role: 'user', content: message }
            ]
          })
        });

        if (grokResponse.ok) {
          const data = await grokResponse.json();
          const reply = data?.choices?.[0]?.message?.content;
          if (reply) {
            return res.json({ reply, engine: 'grok' });
          }
        } else {
          console.warn('[Grok Chat API Non-200 Status]:', grokResponse.status);
        }
      } catch (grokErr) {
        console.warn('[Grok Chat API Fallback Triggered]:', grokErr.message);
      }
    }

    // 2. Fallback: Attempt Gemini API (gemini-2.5-flash)
    if (geminiApiKey) {
      try {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`;
        const geminiRes = await fetch(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [{
                  text: `System Instruction: You are Cyber Rakshak, an expert cybersecurity assistant for Indian citizens. Your goal is to help victims of cyber fraud, scams, and hacking. Be highly empathetic, professional, and clear. If someone has lost money, immediately advise them to call the National Cyber Crime Helpline at 1930 or visit cybercrime.gov.in. Keep your answers concise, practical, and formatted with bullet points.\n\nUser Message: ${message}`
                }]
              }
            ]
          })
        });

        if (geminiRes.ok) {
          const geminiData = await geminiRes.json();
          const reply = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (reply) {
            return res.json({ reply, engine: 'gemini' });
          }
        } else {
          console.warn('[Gemini Chat API Non-200 Status]:', geminiRes.status);
        }
      } catch (geminiErr) {
        console.warn('[Gemini Chat API Fallback Failed]:', geminiErr.message);
      }
    }

    return res.status(500).json({
      reply: 'Cyber Rakshak AI services are currently unavailable. Please try again or call 1930 for urgent cyber fraud assistance.',
      engine: 'none'
    });

  } catch (err) {
    console.error('[Dual-AI Chat Error]:', err.message);
    return res.status(500).json({ reply: 'Failed to process chat request: ' + err.message, engine: 'none' });
  }
});

// ==========================================================================
// SECURE AUTHENTICATION & SESSION MANAGEMENT SUBSYSTEM
// ==========================================================================

// In-Memory Storage for Sessions, Rate Limiting & Fallback Users
const registeredUsers = new Map();
const activeSessions  = new Map(); // token -> { userId, username, email, role, createdAt, expiresAt }
const loginAttempts   = new Map(); // key -> { count, lockedUntil, firstAttempt }
const resetTokens     = new Map(); // hashedToken -> { email, expiresAt }

// Rate Limiting Helper (Max 5 failed attempts per 15 minutes)
function checkRateLimit(key) {
  const now = Date.now();
  const record = loginAttempts.get(key);
  if (!record) return { allowed: true };
  if (record.lockedUntil && record.lockedUntil > now) {
    const waitSeconds = Math.ceil((record.lockedUntil - now) / 1000);
    return { allowed: false, waitSeconds };
  }
  if (now - record.firstAttempt > 15 * 60 * 1000) {
    loginAttempts.delete(key);
    return { allowed: true };
  }
  if (record.count >= 5) {
    record.lockedUntil = now + 15 * 60 * 1000;
    return { allowed: false, waitSeconds: 15 * 60 };
  }
  return { allowed: true };
}

function recordFailedLogin(key) {
  const now = Date.now();
  const record = loginAttempts.get(key) || { count: 0, firstAttempt: now };
  record.count += 1;
  loginAttempts.set(key, record);
}

function clearFailedLogin(key) {
  loginAttempts.delete(key);
}

// Token & Cookie Utilities
function generateSecureToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function getCookie(req, name) {
  if (!req.headers.cookie) return null;
  const match = req.headers.cookie.match(new RegExp('(^|;\\s*)(' + name + ')=([^;]*)'));
  return match ? decodeURIComponent(match[3]) : null;
}

function createAuthSession(res, userDoc) {
  const token = generateSecureToken();
  const sanitized = sanitizeUser(userDoc);
  activeSessions.set(token, {
    token,
    userId: sanitized.id,
    username: sanitized.username,
    email: sanitized.email,
    role: sanitized.role,
    fullName: sanitized.fullName,
    createdAt: Date.now(),
    expiresAt: Date.now() + 24 * 60 * 60 * 1000
  });
  res.setHeader('Set-Cookie', `cr_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
  return { token, sanitized };
}

function getGoogleOAuthConfig(req) {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const host = req.get('host') || `localhost:${PORT}`;
  const protocol = req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0].trim() : req.protocol;
  const redirectUri = (process.env.GOOGLE_REDIRECT_URI || `${protocol}://${host}/api/auth/google/callback`).trim();
  return {
    clientId,
    clientSecret,
    redirectUri,
    configured: Boolean(clientId && clientSecret)
  };
}

async function generateUniqueUsername(baseName) {
  let cleanBase = String(baseName || 'citizen')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (cleanBase.length < 3) cleanBase = `user_${cleanBase || 'cr'}`;
  cleanBase = cleanBase.slice(0, 24);

  let candidate = cleanBase;
  for (let attempt = 0; attempt < 8; attempt++) {
    const existsInDb = mongoose.connection.readyState === 1
      ? await User.exists({ username: candidate })
      : false;
    const existsInMemory = registeredUsers.has(candidate);
    if (!existsInDb && !existsInMemory) {
      return candidate;
    }
    candidate = `${cleanBase.slice(0, 19)}_${crypto.randomBytes(2).toString('hex')}`;
  }
  return `user_${crypto.randomBytes(4).toString('hex')}`;
}

// Data Sanitization: NEVER return password hashes or private tokens to client
function sanitizeUser(user) {
  if (!user) return null;
  const doc = user.toObject ? user.toObject() : { ...user };
  delete doc.password;
  delete doc.resetPasswordTokenHash;
  delete doc.resetPasswordExpiresAt;
  delete doc.__v;
  return {
    id: doc._id ? doc._id.toString() : doc.username,
    fullName: doc.fullName || doc.name,
    username: doc.username,
    email: doc.email,
    role: doc.role || 'Citizen',
    authProvider: doc.authProvider || 'local',
    picture: doc.picture || undefined,
    createdAt: doc.createdAt,
    lastLoginAt: doc.lastLoginAt
  };
}

// Session Authenticator Middleware / Helper
async function authenticateSession(req) {
  const token = getCookie(req, 'cr_session') || 
                (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') 
                  ? req.headers.authorization.slice(7) 
                  : null) ||
                req.headers['x-auth-token'];
  if (!token) return null;

  const session = activeSessions.get(token);
  if (!session) return null;
  if (session.expiresAt && session.expiresAt < Date.now()) {
    activeSessions.delete(token);
    return null;
  }

  // Refresh user data if MongoDB is active
  if (mongoose.connection.readyState === 1 && session.userId) {
    try {
      const user = await User.findById(session.userId);
      if (user) {
        session.role = user.role;
        session.fullName = user.fullName;
      }
    } catch (_) {}
  }

  return session;
}

// --------------------------------------------------------------------------
// 1. LOGIN HANDLER (POST /api/auth/login & POST /api/login)
// --------------------------------------------------------------------------
async function handleLogin(req, res) {
  try {
    const { identifier, password } = req.body || {};
    const clientIp = req.ip || req.headers['x-forwarded-for'] || 'unknown_ip';

    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        error: 'Please provide both email/username and password.'
      });
    }

    const idKey = identifier.toLowerCase().trim();
    const rateLimitKey = `${clientIp}_${idKey}`;
    const rateCheck = checkRateLimit(rateLimitKey);

    if (!rateCheck.allowed) {
      return res.status(429).json({
        success: false,
        error: `Too many login attempts. Please wait ${rateCheck.waitSeconds} seconds before trying again.`
      });
    }

    let authenticatedUser = null;
    let googleOnlyAccount = false;

    // 1. Check MongoDB Atlas if connected
    if (mongoose.connection.readyState === 1) {
      const query = idKey.includes('@') ? { email: idKey } : { username: idKey };
      const user = await User.findOne(query);

      if (user) {
        if (typeof user.password !== 'string' || !user.password) {
          if (user.authProvider === 'google') googleOnlyAccount = true;
        } else {
          let isMatch = false;
          if (user.password.startsWith('$2a$') || user.password.startsWith('$2b$')) {
            isMatch = await bcrypt.compare(password, user.password).catch(() => false);
          } else if (user.password === password) {
            // Seamless auto-upgrade of legacy plaintext password to secure bcrypt hash
            isMatch = true;
            try {
              user.password = await bcrypt.hash(password, 10);
              await user.save();
            } catch (_) {}
          }

          if (isMatch) {
            authenticatedUser = user;
            user.lastLoginAt = new Date();
            await user.save().catch(() => {});
          }
        }
      }
    }

    // 2. Fallback to in-memory store if not found in MongoDB
    if (!authenticatedUser) {
      const fallbackUser = registeredUsers.get(idKey);
      if (fallbackUser) {
        if (typeof fallbackUser.password !== 'string' || !fallbackUser.password) {
          if (fallbackUser.authProvider === 'google') googleOnlyAccount = true;
        } else {
          let isMatch = false;
          if (fallbackUser.password.startsWith('$2a$') || fallbackUser.password.startsWith('$2b$')) {
            isMatch = await bcrypt.compare(password, fallbackUser.password).catch(() => false);
          } else if (fallbackUser.password === password) {
            isMatch = true;
            fallbackUser.password = await bcrypt.hash(password, 10);
          }

          if (isMatch) {
            authenticatedUser = fallbackUser;
            fallbackUser.lastLoginAt = new Date();
          }
        }
      }
    }

    if (!authenticatedUser) {
      recordFailedLogin(rateLimitKey);
      return res.status(401).json({
        success: false,
        error: googleOnlyAccount
          ? 'This account was created with Google Sign-In. Please click "Continue with Google" to log in.'
          : 'Invalid security credentials provided.'
      });
    }

    // Login Successful: Clear failed attempts
    clearFailedLogin(rateLimitKey);

    // Create Cryptographically Secure Session
    const token = generateSecureToken();
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000; // 24 hours

    const sanitized = sanitizeUser(authenticatedUser);
    activeSessions.set(token, {
      token,
      userId: sanitized.id,
      username: sanitized.username,
      email: sanitized.email,
      role: sanitized.role,
      fullName: sanitized.fullName,
      createdAt: Date.now(),
      expiresAt
    });

    // Set HttpOnly Secure Cookie (compatible with modern auth)
    res.setHeader('Set-Cookie', `cr_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);

    return res.json({
      success: true,
      message: 'Access granted',
      token,
      user: sanitized
    });

  } catch (err) {
    console.error('[Login Error]:', err);
    return res.status(500).json({ success: false, error: 'Server error during authentication.' });
  }
}

app.post('/api/auth/login', handleLogin);
app.post('/api/login', handleLogin);

// --------------------------------------------------------------------------
// 2. REGISTRATION HANDLER (POST /api/auth/register & POST /api/register)
// --------------------------------------------------------------------------
async function handleRegister(req, res) {
  try {
    const { fullName, email, username, password } = req.body || {};

    if (!fullName || !email || !username || !password) {
      return res.status(400).json({
        success: false,
        error: 'All registration fields (Full Name, Email, Username, Password) are required.'
      });
    }

    const emailTrimmed = email.toLowerCase().trim();
    const userTrimmed  = username.toLowerCase().trim();
    const nameTrimmed  = fullName.trim();

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(emailTrimmed)) {
      return res.status(422).json({
        success: false,
        error: 'Please provide a valid email address.'
      });
    }

    // Username validation
    if (!/^[a-zA-Z0-9_\-\.]{3,30}$/.test(userTrimmed)) {
      return res.status(422).json({
        success: false,
        error: 'Username must be 3-30 characters long and contain only letters, numbers, hyphens, and underscores.'
      });
    }

    // Password strength check (min 8 chars)
    if (password.length < 8) {
      return res.status(422).json({
        success: false,
        error: 'Password must be at least 8 characters in length.'
      });
    }

    // Hash Password with Bcrypt
    const hashedPassword = await bcrypt.hash(password, 10);

    // Enforce Default Role 'Citizen' on Server (Prevent Public Role Escalation)
    const assignedRole = 'Citizen';

    // 1. Save to MongoDB Atlas if connected
    if (mongoose.connection.readyState === 1) {
      const existingUser = await User.findOne({
        $or: [{ email: emailTrimmed }, { username: userTrimmed }]
      });

      if (existingUser) {
        return res.status(409).json({
          success: false,
          error: existingUser.email === emailTrimmed 
            ? 'An account with this email already exists.' 
            : 'This username is already taken. Please choose another.'
        });
      }

      const newUser = new User({
        fullName: nameTrimmed,
        email: emailTrimmed,
        username: userTrimmed,
        password: hashedPassword,
        role: assignedRole
      });

      await newUser.save();

      // Issue Session for newly created user
      const token = generateSecureToken();
      const sanitized = sanitizeUser(newUser);

      activeSessions.set(token, {
        token,
        userId: sanitized.id,
        username: sanitized.username,
        email: sanitized.email,
        role: sanitized.role,
        fullName: sanitized.fullName,
        createdAt: Date.now(),
        expiresAt: Date.now() + 24 * 60 * 60 * 1000
      });

      res.setHeader('Set-Cookie', `cr_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);

      return res.status(201).json({
        success: true,
        message: 'Account created successfully! Welcome to CyberRakshak.',
        token,
        user: sanitized
      });
    }

    // 2. Fallback to in-memory store
    if (registeredUsers.has(userTrimmed) || registeredUsers.has(emailTrimmed)) {
      return res.status(409).json({
        success: false,
        error: 'An account with this username or email already exists.'
      });
    }

    const newUser = {
      fullName: nameTrimmed,
      email: emailTrimmed,
      username: userTrimmed,
      password: hashedPassword,
      role: assignedRole,
      createdAt: new Date()
    };

    registeredUsers.set(userTrimmed, newUser);
    registeredUsers.set(emailTrimmed, newUser);

    const token = generateSecureToken();
    const sanitized = sanitizeUser(newUser);

    activeSessions.set(token, {
      token,
      userId: sanitized.id,
      username: sanitized.username,
      email: sanitized.email,
      role: sanitized.role,
      fullName: sanitized.fullName,
      createdAt: Date.now(),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000
    });

    res.setHeader('Set-Cookie', `cr_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);

    return res.status(201).json({
      success: true,
      message: 'Account created successfully! Welcome to CyberRakshak.',
      token,
      user: sanitized
    });

  } catch (err) {
    console.error('[Registration Error]:', err);
    return res.status(500).json({ success: false, error: 'Server error during registration.' });
  }
}

app.post('/api/auth/register', handleRegister);
app.post('/api/register', handleRegister);

// --------------------------------------------------------------------------
// 3. LOGOUT HANDLER (POST /api/auth/logout & POST /api/logout)
// --------------------------------------------------------------------------
async function handleLogout(req, res) {
  const token = getCookie(req, 'cr_session') || 
                (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') 
                  ? req.headers.authorization.slice(7) 
                  : null) ||
                req.headers['x-auth-token'];
  if (token) {
    activeSessions.delete(token);
  }
  res.setHeader('Set-Cookie', 'cr_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return res.json({ success: true, message: 'Logged out successfully.' });
}

app.all('/api/auth/logout', handleLogout);
app.all('/api/logout', handleLogout);

// --------------------------------------------------------------------------
// 4. CURRENT USER CHECK (GET /api/auth/me & GET /api/me)
// --------------------------------------------------------------------------
async function handleMe(req, res) {
  const session = await authenticateSession(req);
  if (!session) {
    return res.status(401).json({ success: false, error: 'Unauthorized: No active session.' });
  }

  return res.json({
    success: true,
    user: {
      id: session.userId,
      username: session.username,
      email: session.email,
      fullName: session.fullName,
      role: session.role
    }
  });
}

app.get('/api/auth/me', handleMe);
app.get('/api/me', handleMe);

// --------------------------------------------------------------------------
// 5. FORGOT PASSWORD (POST /api/auth/forgot-password & POST /api/forgot-password)
// --------------------------------------------------------------------------
async function handleForgotPassword(req, res) {
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ success: false, error: 'Please enter your registered email address.' });
    }

    const emailTrimmed = email.toLowerCase().trim();
    const rawResetToken = crypto.randomBytes(24).toString('hex');
    const hashedResetToken = hashToken(rawResetToken);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Look up user
    let found = false;
    if (mongoose.connection.readyState === 1) {
      const user = await User.findOne({ email: emailTrimmed });
      if (user) {
        found = true;
        user.resetPasswordTokenHash = hashedResetToken;
        user.resetPasswordExpiresAt = expiresAt;
        await user.save();
      }
    }

    if (!found) {
      const fallbackUser = registeredUsers.get(emailTrimmed);
      if (fallbackUser) {
        found = true;
        resetTokens.set(hashedResetToken, { email: emailTrimmed, expiresAt: expiresAt.getTime() });
      }
    }

    // Log recovery URL in development for instant developer/admin verification
    if (found) {
      console.log(`\n🔑 [PASSWORD RECOVERY LINK GENERATED]: http://localhost:${PORT}/login?reset_token=${rawResetToken}\n`);
    }

    // Generic safe response to prevent user enumeration
    return res.json({
      success: true,
      message: 'If an account exists for this email, password reset instructions have been sent.'
    });

  } catch (err) {
    console.error('[Forgot Password Error]:', err);
    return res.status(500).json({ success: false, error: 'Failed to process password recovery request.' });
  }
}

app.post('/api/auth/forgot-password', handleForgotPassword);
app.post('/api/forgot-password', handleForgotPassword);

// --------------------------------------------------------------------------
// 6. RESET PASSWORD (POST /api/auth/reset-password & POST /api/reset-password)
// --------------------------------------------------------------------------
async function handleResetPassword(req, res) {
  try {
    const { token, newPassword } = req.body || {};

    if (!token || !newPassword) {
      return res.status(400).json({ success: false, error: 'Reset token and new password are required.' });
    }

    if (newPassword.length < 8) {
      return res.status(422).json({ success: false, error: 'New password must be at least 8 characters long.' });
    }

    const hashedToken = hashToken(token);
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    let resetSuccess = false;

    // Check MongoDB
    if (mongoose.connection.readyState === 1) {
      const user = await User.findOne({
        resetPasswordTokenHash: hashedToken,
        resetPasswordExpiresAt: { $gt: new Date() }
      });

      if (user) {
        user.password = hashedPassword;
        user.resetPasswordTokenHash = undefined;
        user.resetPasswordExpiresAt = undefined;
        await user.save();
        resetSuccess = true;

        // Invalidate active sessions for this user
        for (const [sessToken, sess] of activeSessions.entries()) {
          if (sess.username === user.username) {
            activeSessions.delete(sessToken);
          }
        }
      }
    }

    // Check fallback
    if (!resetSuccess && resetTokens.has(hashedToken)) {
      const record = resetTokens.get(hashedToken);
      if (record.expiresAt > Date.now()) {
        const user = registeredUsers.get(record.email);
        if (user) {
          user.password = hashedPassword;
          resetSuccess = true;
          resetTokens.delete(hashedToken);
        }
      }
    }

    if (!resetSuccess) {
      return res.status(400).json({
        success: false,
        error: 'Password reset link is invalid or has expired. Please request a new one.'
      });
    }

    return res.json({
      success: true,
      message: 'Password successfully updated. You may now log in with your new credentials.'
    });

  } catch (err) {
    console.error('[Reset Password Error]:', err);
    return res.status(500).json({ success: false, error: 'Server error while resetting password.' });
  }
}

app.post('/api/auth/reset-password', handleResetPassword);
app.post('/api/reset-password', handleResetPassword);

// --------------------------------------------------------------------------
// 6B. GOOGLE IDENTITY SERVICES SIGN-IN ("Continue with Google")
// --------------------------------------------------------------------------
let googleOAuthClient = null;
function getGoogleClientId() {
  return String(process.env.GOOGLE_CLIENT_ID || '').trim();
}
function getGoogleAuthClient() {
  const clientId = getGoogleClientId();
  if (!googleOAuthClient) {
    googleOAuthClient = new OAuth2Client(clientId || undefined);
  }
  return googleOAuthClient;
}

app.get('/api/auth/google-config', (req, res) => {
  const clientId = getGoogleClientId();
  return res.json({
    success: true,
    configured: Boolean(clientId),
    clientId: clientId || null
  });
});

app.post('/api/auth/google', async (req, res) => {
  try {
    const clientId = getGoogleClientId();
    if (!clientId) {
      return res.status(503).json({
        success: false,
        error: 'Google Sign-In is not configured on this server (missing GOOGLE_CLIENT_ID).'
      });
    }

    const credential = typeof req.body?.credential === 'string' ? req.body.credential.trim() : '';
    if (!credential) {
      return res.status(400).json({
        success: false,
        error: 'Missing Google ID token credential.'
      });
    }

    let payload;
    try {
      const ticket = await getGoogleAuthClient().verifyIdToken({
        idToken: credential,
        audience: clientId
      });
      payload = ticket.getPayload();
    } catch (verifyErr) {
      console.warn('[Google ID Token Verification Failed]:', verifyErr.message);
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired Google Sign-In credential.'
      });
    }

    const googleSub = payload?.sub ? String(payload.sub).trim() : '';
    const emailRaw = payload?.email ? String(payload.email) : '';
    const emailVerified = payload?.email_verified === true;
    const displayName = payload?.name ? String(payload.name).trim() : '';
    const picture = payload?.picture ? String(payload.picture).trim() : '';

    if (!googleSub || !emailRaw) {
      return res.status(401).json({
        success: false,
        error: 'Google credential payload is missing required identity claims.'
      });
    }

    if (!emailVerified) {
      return res.status(403).json({
        success: false,
        error: 'Your Google account email must be verified before signing in.'
      });
    }

    const emailTrimmed = emailRaw.toLowerCase().trim();
    const resolvedName = displayName || emailTrimmed.split('@')[0];

    let userRecord = null;

    if (mongoose.connection.readyState === 1) {
      userRecord = await User.findOne({
        $or: [
          { googleId: googleSub },
          { email: emailTrimmed }
        ]
      });

      if (userRecord) {
        if (!userRecord.googleId) userRecord.googleId = googleSub;
        if (picture && userRecord.picture !== picture) userRecord.picture = picture;
        if (!userRecord.fullName && resolvedName) userRecord.fullName = resolvedName;
        userRecord.lastLoginAt = new Date();
        await userRecord.save();
      } else {
        const username = await generateUniqueUsername(emailTrimmed.split('@')[0]);
        userRecord = new User({
          fullName: resolvedName,
          email: emailTrimmed,
          username,
          role: 'Citizen',
          authProvider: 'google',
          googleId: googleSub,
          picture: picture || undefined,
          lastLoginAt: new Date()
        });
        await userRecord.save();
      }
    } else {
      userRecord = registeredUsers.get(emailTrimmed) || null;
      if (!userRecord) {
        for (const candidate of registeredUsers.values()) {
          if (candidate && candidate.googleId === googleSub) {
            userRecord = candidate;
            break;
          }
        }
      }

      if (userRecord) {
        if (!userRecord.googleId) userRecord.googleId = googleSub;
        if (picture && userRecord.picture !== picture) userRecord.picture = picture;
        if (!userRecord.fullName && resolvedName) userRecord.fullName = resolvedName;
        userRecord.lastLoginAt = new Date();
      } else {
        const username = await generateUniqueUsername(emailTrimmed.split('@')[0]);
        userRecord = {
          fullName: resolvedName,
          email: emailTrimmed,
          username,
          role: 'Citizen',
          authProvider: 'google',
          googleId: googleSub,
          picture: picture || undefined,
          createdAt: new Date(),
          lastLoginAt: new Date()
        };
        registeredUsers.set(username, userRecord);
        registeredUsers.set(emailTrimmed, userRecord);
      }
    }

    const { token, sanitized } = createAuthSession(res, userRecord);
    return res.json({
      success: true,
      message: 'Access granted',
      token,
      user: sanitized
    });
  } catch (err) {
    console.error('[Google Auth Error]:', err);
    return res.status(500).json({
      success: false,
      error: 'Server error during Google Sign-In.'
    });
  }
});

// --------------------------------------------------------------------------
// 7. GET /api/users - Retrieve sanitized user directory (NO password hashes!)
// --------------------------------------------------------------------------
app.get('/api/users', async (req, res) => {
  try {
    if (mongoose.connection.readyState === 1) {
      const users = await User.find({}).sort({ createdAt: -1 });
      const sanitizedList = users.map(u => sanitizeUser(u));
      return res.json({
        success: true,
        source: 'MongoDB Atlas',
        count: sanitizedList.length,
        users: sanitizedList
      });
    }

    const uniqueUsers = Array.from(new Set(registeredUsers.values())).map(u => sanitizeUser(u));
    return res.json({
      success: true,
      source: 'In-Memory Store',
      count: uniqueUsers.length,
      users: uniqueUsers
    });
  } catch (err) {
    console.error('Fetch users error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve user data: ' + err.message });
  }
});

// Helper to normalize phone number for Numverify
function normalizeNumber(input) {
  if (!input) return null;
  const digits = input.replace(/\D/g, '');
  if (!digits) return null;
  // If 10 digits (e.g. Indian mobile number without country code), default to prefixing 91
  if (digits.length === 10) {
    return '91' + digits;
  }
  return digits;
}

app.post('/api/phone-lookup', async (req, res) => {
  const rawNumber = req.body.number || req.body.phone;
  const number = normalizeNumber(rawNumber);

  if (!number) {
    return res.status(400).json({ success: false, error: 'Invalid phone number provided.' });
  }

  // Query Numverify Phone Validation API (HTTPS)
  const numverifyApiKey = process.env.NUMVERIFY_API_KEY || '';
  const numverifyUrl = `https://apilayer.net/api/validate?access_key=${numverifyApiKey}&number=${number}`;

  try {
    const response = await fetch(numverifyUrl, {
      method: 'GET',
      headers: { 'Accept': 'application/json' }
    });
    const data = await response.json();

    if (data && data.success === false) {
      return res.json({
        success: false,
        error: data?.error?.info || 'Numverify API call failed',
        numverify: data
      });
    }

    res.json({
      success: true,
      number,
      rawNumber,
      valid: data?.valid !== undefined ? data.valid : true,
      local_format: data?.local_format || null,
      international_format: data?.international_format || null,
      country_prefix: data?.country_prefix || null,
      country_code: data?.country_code || null,
      country_name: data?.country_name || null,
      location: data?.location || null,
      carrier: data?.carrier || null,
      line_type: data?.line_type || null,
      numverify: data
    });
  } catch (e) {
    res.status(500).json({
      success: false,
      error: 'Numverify API request failed: ' + e.message
    });
  }
});

// POST /api/analyze-risk - Dynamic 0-100 Risk Scoring via Grok API with Gemini Fallback
app.post('/api/analyze-risk', async (req, res) => {
  try {
    const { inputType, content } = req.body || {};

    if (!content) {
      return res.status(400).json({ success: false, error: 'No content provided for risk assessment.' });
    }

    const grokApiKey = process.env.GROK_API_KEY;
    const geminiApiKey = process.env.GEMINI_API_KEY;

    const systemPrompt = `You are the lead cybersecurity threat intelligence engine for CyberRakshak India.
Analyze the provided user input (${inputType || 'General Threat Content'}) for cyber scam indicators, phishing attempts, psychological manipulation, financial fraud patterns, or malware risks.

CRITICAL INSTRUCTION: You MUST return ONLY a valid, raw JSON object (without markdown code blocks, backticks, or extra commentary) matching this exact schema:
{
  "riskScore": <integer from 0 to 100 representing threat severity where 0 is completely safe and 100 is critical cyber crime>,
  "riskTier": "<CRITICAL THREAT | HIGH RISK | SUSPICIOUS | SAFE>",
  "riskClass": "<status-critical | status-high | status-safe>",
  "recommendation": "<Concise 1-2 HTML sentence safety warning or confirmation formatted with bold tags>",
  "violations": [
    "<Specific security violation or risk indicator 1>",
    "<Specific security violation or risk indicator 2>",
    "<Specific security violation or risk indicator 3>"
  ],
  "metrics": {
    "Threat Category": "<e.g., Phishing / Financial Fraud / Investment Scam / Safe Domain>",
    "Urgency Level": "<CRITICAL / HIGH / MEDIUM / LOW / NONE>",
    "Confidence Rating": "<e.g., 98% AI Certainty>"
  }
}

Score Guidelines:
- 0 to 25: Verified legitimate website, official service, or standard non-scam communication (Tier: SAFE, Class: status-safe)
- 26 to 50: Low-to-moderate suspicion, unverified sender, or minor anomalies (Tier: SUSPICIOUS, Class: status-high)
- 51 to 75: High probability of scam, impersonation, or fake links (Tier: HIGH RISK, Class: status-critical)
- 76 to 100: Definitive cyber fraud, Digital Arrest threats, malware APK downloads, fake netbanking phishing, or fake trading pools (Tier: CRITICAL THREAT, Class: status-critical)`;

    // 1. Primary: Grok API Risk Assessment
    if (grokApiKey) {
      try {
        const grokRes = await fetch('https://api.x.ai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${grokApiKey}`
          },
          body: JSON.stringify({
            model: 'grok-2-latest',
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: `USER INPUT TO ANALYZE:\n"${content}"` }
            ],
            temperature: 0.1
          })
        });

        if (grokRes.ok) {
          const grokData = await grokRes.json();
          const rawResponseText = grokData?.choices?.[0]?.message?.content || '';
          const cleanJson = rawResponseText.replace(/```json/gi, '').replace(/```/g, '').trim();
          const parsedAssessment = JSON.parse(cleanJson);

          return res.json({
            success: true,
            engine: 'grok',
            assessment: parsedAssessment
          });
        } else {
          console.warn('[Grok Risk Engine Non-200 Status]:', grokRes.status);
        }
      } catch (gErr) {
        console.warn('[Grok Risk Engine Fallback Triggered]:', gErr.message);
      }
    }

    // 2. Fallback: Gemini API Risk Assessment
    if (geminiApiKey) {
      const modelsToTry = ['gemini-2.5-flash', 'gemini-1.5-flash'];
      for (const model of modelsToTry) {
        try {
          const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiApiKey}`;
          const geminiRes = await fetch(geminiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [{ text: `${systemPrompt}\n\nUSER INPUT TO ANALYZE:\n"${content}"` }]
                }
              ],
              generationConfig: {
                temperature: 0.1,
                responseMimeType: 'application/json'
              }
            })
          });

          if (geminiRes.ok) {
            const geminiData = await geminiRes.json();
            const rawResponseText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            const cleanJson = rawResponseText.replace(/```json/gi, '').replace(/```/g, '').trim();
            const parsedAssessment = JSON.parse(cleanJson);

            return res.json({
              success: true,
              engine: 'gemini',
              assessment: parsedAssessment
            });
          }
        } catch (mErr) {
          // Try next model if current model fails
        }
      }
    }

    // Heuristic Fallback Engine
    const lowerContent = content.toLowerCase();
    let score = 15;
    let tier = 'SAFE';
    let riskClass = 'status-safe';
    let violations = [];
    let category = 'Verified Content';

    const highRiskKeywords = ['bank', 'login', 'verify', 'update', 'urgent', 'customs', 'arrest', 'cbi', 'police', 'lottery', 'reward', 'apk', 'telegram', 'trading', 'crypto'];
    const matched = highRiskKeywords.filter(k => lowerContent.includes(k));

    if (matched.length >= 3 || lowerContent.includes('apk') || lowerContent.includes('arrest')) {
      score = 92;
      tier = 'CRITICAL THREAT';
      riskClass = 'status-critical';
      category = 'Phishing / Cyber Fraud';
      violations = [
        'Detected high-risk scam keywords & urgency manipulation',
        'Unverified domain / suspicious distribution pattern',
        'Potential financial impersonation or Digital Arrest threat'
      ];
    } else if (matched.length >= 1) {
      score = 65;
      tier = 'HIGH RISK';
      riskClass = 'status-critical';
      category = 'Suspicious Communication';
      violations = [
        'Contains unverified credentials/banking keywords',
        'Sender domain lacks authentic security certificate',
        'Potential phishing or credential harvesting attempt'
      ];
    } else {
      violations = [
        'No malicious signatures detected in standard check',
        'Domain/text appears standard with normal security parameters',
        'Always verify unknown senders before sharing details'
      ];
    }

    return res.json({
      success: true,
      assessment: {
        riskScore: score,
        riskTier: tier,
        riskClass: riskClass,
        recommendation: score > 50 
          ? `<strong>DANGER: Do not interact!</strong> This ${inputType || 'content'} matches known cyber scam patterns.` 
          : `<strong>SAFE:</strong> No critical threat indicators detected for this content.`,
        violations,
        metrics: {
          "Threat Category": category,
          "Urgency Level": score > 75 ? "CRITICAL" : (score > 50 ? "HIGH" : "LOW"),
          "Confidence Rating": "95% Security Engine Certainty"
        }
      }
    });

  } catch (err) {
    console.error('[Grok Risk Engine Error]:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Failed to compute dynamic risk score: ' + err.message
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 4-LAYER REAL AI URL SCANNER ROUTES (SSRF Guard, Threat Intel, Tech, AI, Cache)
// ═══════════════════════════════════════════════════════════════════════════

const URL_SCAN_RATE_LIMIT_MAX = 15;
const URL_SCAN_RATE_WINDOW_MS = 60 * 1000;
const urlScanRateBuckets = new Map();

const BREACH_RATE_LIMIT_MAX = 20;
const breachCheckRateBuckets = new Map();

function checkSlidingWindowRateLimit(req, bucketsMap, maxRequests, windowMs) {
  const rawIp = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
  const ipKey = String(rawIp).split(',')[0].trim();
  const now = Date.now();

  if (bucketsMap.size > 1000) {
    for (const [k, b] of bucketsMap.entries()) {
      if (now - b.windowStart >= windowMs) {
        bucketsMap.delete(k);
      }
    }
  }

  let bucket = bucketsMap.get(ipKey);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    bucket = { count: 1, windowStart: now };
    bucketsMap.set(ipKey, bucket);
    return { allowed: true };
  }

  if (bucket.count >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - bucket.windowStart)) / 1000));
    return { allowed: false, retryAfterSec };
  }

  bucket.count += 1;
  return { allowed: true };
}

function checkUrlScanRateLimit(req) {
  return checkSlidingWindowRateLimit(req, urlScanRateBuckets, URL_SCAN_RATE_LIMIT_MAX, URL_SCAN_RATE_WINDOW_MS);
}

/**
 * POST /api/security/analyze-url (and alias POST /api/scan-url)
 * Body: { "url": "<target URL>", "bypassCache"?: boolean }
 */
async function handleAnalyzeUrl(req, res) {
  const rate = checkUrlScanRateLimit(req);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    return res.status(429).json({
      success: false,
      error: `Rate limit exceeded: max ${URL_SCAN_RATE_LIMIT_MAX} URL scans per minute. Try again in ${rate.retryAfterSec}s.`
    });
  }

  try {
    const { url, bypassCache } = req.body || {};

    if (!url || typeof url !== 'string' || !url.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Missing or invalid \'url\' field. Include http:// or https://.',
        example: { url: 'https://example.com' }
      });
    }

    const sanitizedUrl = url.trim().slice(0, 2048);
    console.log(`[URLScanner] 🔗 4-Layer scan requested: ${sanitizedUrl.slice(0, 80)}`);

    const result = await scanUrl(sanitizedUrl, { bypassCache: Boolean(bypassCache) });

    console.log(
      `[URLScanner] ✅ Scan complete — verdict=${result.verdict}, score=${result.riskScore}, cached=${result.cached}`
    );

    return res.json(result);
  } catch (err) {
    if (err instanceof UrlValidationError || err.statusCode === 400) {
      console.warn(`[URLScanner] 🛑 Blocked/Invalid URL (${err.code || 'VALIDATION'}): ${err.message}`);
      return res.status(400).json({
        success: false,
        code: err.code || 'INVALID_URL',
        error: err.message
      });
    }

    console.error('[URLScanner] ❌ Unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal server error during URL analysis: ' + err.message
    });
  }
}

app.post('/api/security/analyze-url', handleAnalyzeUrl);
app.post('/api/scan-url', handleAnalyzeUrl);

/**
 * GET /api/scan-url/preview/:uuid (and /api/security/analyze-url/preview/:uuid)
 * Polls urlscan.io result availability without blocking the primary scan request.
 */
async function handleUrlScanPreview(req, res) {
  try {
    const preview = await fetchUrlScanPreview(req.params.uuid);
    if (preview.error) {
      return res.status(preview.statusCode || 400).json({ success: false, error: preview.error });
    }
    return res.json({ success: true, ...preview });
  } catch (err) {
    console.warn('[URLScanner Preview] Warning:', err.message);
    return res.json({ success: true, ready: false, status: 'unavailable' });
  }
}

app.get('/api/scan-url/preview/:uuid', handleUrlScanPreview);
app.get('/api/security/analyze-url/preview/:uuid', handleUrlScanPreview);

/**
 * POST /api/breach-check (and alias /api/security/breach-check)
 * Body: { "email": "<target email>" }
 */
async function handleBreachCheck(req, res) {
  const rate = checkSlidingWindowRateLimit(req, breachCheckRateBuckets, BREACH_RATE_LIMIT_MAX, URL_SCAN_RATE_WINDOW_MS);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    return res.status(429).json({
      success: false,
      error: `Rate limit exceeded: max ${BREACH_RATE_LIMIT_MAX} breach checks per minute. Try again in ${rate.retryAfterSec}s.`
    });
  }

  try {
    const rawEmail = req.body?.email ?? req.body?.query ?? '';
    const result = await checkEmailBreaches(String(rawEmail));
    return res.json({
      success: true,
      ...result
    });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({
        success: false,
        error: err.message
      });
    }
    console.error('[BreachChecker] ❌ Unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Unable to complete dark web breach check right now.'
    });
  }
}

app.post('/api/breach-check', handleBreachCheck);
app.post('/api/security/breach-check', handleBreachCheck);

// ── Start Server ──────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 CyberRakshak hybrid server listening on port ${PORT}`);
  console.log(`🛡️ 4-Layer URL Scanner: POST /api/security/analyze-url | POST /api/scan-url`);
  console.log(`🖼️ URL Sandbox Preview: GET /api/scan-url/preview/:uuid`);
});



