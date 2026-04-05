require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const nodemailer = require("nodemailer");
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');

const bcrypt = require('bcrypt');

const app = express();

const http = require('http');
const https = require('https');

const twilio = require('twilio');

const AccessToken = twilio.jwt.AccessToken;
const VideoGrant = AccessToken.VideoGrant;

app.set('trust proxy', 1); // Trust first proxy for correct IP detection (important for rate limiting and CORS)
const APP_BASE_URL = String(process.env.APP_BASE_URL || '').trim();
const IS_PRODUCTION = String(process.env.NODE_ENV || '').trim() === 'production';
const twilioRestClient =
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN
        ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
        : null;
const AUTH_COOKIE_NAME = 'access_token';

function getRoleScopedAuthCookieName(role) {
    const normalized = normalizeRole(role);

    if (normalized === 'interpreter') return 'access_token_interpreter';
    if (normalized === 'client') return 'access_token_client';
    if (['manager', 'super_admin', 'workforce', 'recruiter'].includes(normalized)) {
        return 'access_token_manager';
    }

    return '';
}

function getPortalRoleFromRequest(req) {
    const headerRole = normalizeRole(req.headers['x-portal-role'] || '');
    if (headerRole) return headerRole;

    // Check query param (specifically for the validate endpoint)
    const queryRole = normalizeRole(req.query.expectedRole || '');
    if (queryRole) return queryRole;

    const reqPath = String(req.path || '').trim().toLowerCase();

    if (/^\/api\/interpreters(\/|$)/i.test(reqPath)) return 'interpreter';
    if (/^\/api\/clients(\/|$)/i.test(reqPath)) return 'client';
    if (/^\/api\/managers(\/|$)/i.test(reqPath)) return 'manager';

    // Appointment routes that are interpreter-owned
    if (/^\/api\/appointments\/.+\/interpreter-accept$/i.test(reqPath)) return 'interpreter';
    if (/^\/api\/appointments\/.+\/interpreter-join$/i.test(reqPath)) return 'interpreter';
    if (/^\/api\/appointments\/.+\/interpreter-request-join$/i.test(reqPath)) return 'interpreter';

    // Appointment routes that are client-owned
    if (/^\/api\/appointments\/.+\/client-join$/i.test(reqPath)) return 'client';
    if (/^\/api\/appointments\/.+\/select-interpreter$/i.test(reqPath)) return 'client';

    return '';
}

function getAuthCookieOptions(req) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
    const isHttps = req.secure || forwardedProto.includes('https') || IS_PRODUCTION;

    return {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        path: '/',
        maxAge: 12 * 60 * 60 * 1000
    };
}

function normalizeStoredFilePath(storedPath) {
    const raw = String(storedPath || '').trim();
    if (!raw) return '';

    return raw
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/^uploads\/+/i, 'uploads/');
}

function getAbsoluteUploadPath(storedPath) {
    const normalized = normalizeStoredFilePath(storedPath);
    if (!normalized) return '';
    return path.resolve(__dirname, normalized);
}

function ensurePathInsideUploads(absPath) {
    const uploadsRoot = path.resolve(__dirname, 'uploads');
    return absPath === uploadsRoot || absPath.startsWith(uploadsRoot + path.sep);
}

function toProtectedFileUrl(storedPath) {
    const normalized = normalizeStoredFilePath(storedPath);
    if (!normalized) return '';
    return `/api/files/${encodeURIComponent(normalized)}`;
}

function toPublicFileUrl(req, storedPath) {
    const raw = String(storedPath || '').trim();
    if (!raw) return '';

    if (/^https?:\/\//i.test(raw)) {
        return raw;
    }

    return toProtectedFileUrl(raw);
}


function parseJsonSafely(value, fallback = null) {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function normalizeClientAddressForStorage(address) {
    if (address === undefined) return undefined;
    if (address === null || address === '') return JSON.stringify({ address: '' });

    if (typeof address === 'object') {
        return JSON.stringify(address);
    }

    const text = String(address).trim();
    return JSON.stringify({ address: text });
}

function normalizeIncomingPhotoPath(photoURL) {
    const raw = String(photoURL || '').trim();
    if (!raw) return '';

    // Already a stored uploads path
    if (/^uploads\//i.test(raw)) {
        return normalizeStoredFilePath(raw);
    }

    // Absolute URL or relative /api/files/... URL returned by the upload endpoint
    try {
        const parsed = raw.startsWith('http://') || raw.startsWith('https://')
            ? new URL(raw)
            : new URL(raw, 'http://local.test');

        const pathname = String(parsed.pathname || '');
        const match = pathname.match(/^\/api\/files\/(.+)$/i);

        if (match && match[1]) {
            return normalizeStoredFilePath(decodeURIComponent(match[1]));
        }
    } catch (_) {}

    // Fallback: strip origin and decode if someone passed only the api/files path
    const directMatch = raw.match(/\/api\/files\/(.+)$/i);
    if (directMatch && directMatch[1]) {
        return normalizeStoredFilePath(decodeURIComponent(directMatch[1]));
    }

    return normalizeStoredFilePath(raw);
}

function normalizeClientRowForResponse(req, user) {
    if (!user) return null;

    const normalized = { ...user };

    normalized.address = parseJsonSafely(normalized.address, normalized.address || null);
    normalized.photoURL = toPublicFileUrl(req, normalized.photoURL);

    return normalized;
}

function generateEscalationId() {
    return `ESC-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
}

function parseAllowedOrigins(value) {
    return String(value || '')
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);
}

const FRONTEND_ORIGINS = parseAllowedOrigins(process.env.FRONTEND_ORIGINS);

function isAllowedOrigin(origin) {
    if (!origin) return true;
    return FRONTEND_ORIGINS.includes(origin);
}


const corsOptions = {
    origin: (origin, callback) => {
        console.log('CORS origin:', origin);

        if (isAllowedOrigin(origin)) {
            return callback(null, true);
        }

        console.error('Blocked by CORS:', origin);
        return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Portal-Role'],
    credentials: true,
    optionsSuccessStatus: 204
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(cookieParser());

app.use(express.static(__dirname, {
    extensions: ['html'],
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.js')) {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        }
        if (filePath.endsWith('.css')) {
            res.setHeader('Content-Type', 'text/css; charset=utf-8');
        }
    }
}));


// MySQL Connection Pool
const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'interpreter-portal',
    waitForConnections: true,
    connectionLimit: 50,
    queueLimit: 0
});



function normalizeStoredFilePath(storedPath) {
    const raw = String(storedPath || '').trim();
    if (!raw) return '';

    return raw
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/^uploads\/+/i, 'uploads/');
}

function getAbsoluteUploadPath(storedPath) {
    const normalized = normalizeStoredFilePath(storedPath);
    if (!normalized) return '';

    return path.resolve(__dirname, normalized);
}

function ensurePathInsideUploads(absPath) {
    const uploadsRoot = path.resolve(__dirname, 'uploads');
    return absPath.startsWith(uploadsRoot + path.sep) || absPath === uploadsRoot;
}

function toProtectedFileUrl(storedPath) {
    const normalized = normalizeStoredFilePath(storedPath);
    if (!normalized) return '';

    return `/api/files/${encodeURIComponent(normalized)}`;
}




// Multer setup for resource file uploads
const resourceStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = 'uploads/resources/';
        // Ensure the directory exists
        require('fs').mkdirSync(uploadPath, { recursive: true });
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        // Create a unique filename to prevent overwrites and handle spaces
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const safeFilename = file.originalname.replace(/\s/g, '_');
        cb(null, uniqueSuffix + '-' + safeFilename);
    }
});
const upload = multer({ storage: resourceStorage });

// Multer setup for certification file uploads
const certStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = 'uploads/certifications/';
        require('fs').mkdirSync(uploadPath, { recursive: true });
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const safeFilename = file.originalname.replace(/\s/g, '_');
        cb(null, uniqueSuffix + '-' + safeFilename);
    }
});
const uploadCert = multer({ storage: certStorage });

const profilePhotoStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = 'uploads/profile-photos/';
        require('fs').mkdirSync(uploadPath, { recursive: true });
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const safeFilename = file.originalname.replace(/\s/g, '_');
        cb(null, uniqueSuffix + '-' + safeFilename);
    }
});

const uploadProfilePhoto = multer({
    storage: profilePhotoStorage,
    limits: {
        fileSize: 5 * 1024 * 1024
    },
    fileFilter: (req, file, cb) => {
        const allowed = [
            'image/jpeg',
            'image/jpg',
            'image/png',
            'image/webp',
            'image/pjpeg',
            'image/jfif'
        ];

        if (allowed.includes(String(file.mimetype || '').toLowerCase())) {
            return cb(null, true);
        }

        return cb(new Error('Only JPG, JPEG, PNG, WEBP, and JFIF images are allowed.'));
    }
});


const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('JWT_SECRET is required in environment variables');
}

let transporter;

async function initializeTransporter() {
    if (transporter) return transporter;

    const mailUser = String(process.env.MAIL_USER || '').trim();
    const mailPass = String(process.env.MAIL_PASS || '').trim();
    const mailFrom = String(process.env.MAIL_FROM || mailUser).trim();

    if (!mailUser || !mailPass) {
        throw new Error('MAIL_USER and MAIL_PASS must be set in environment variables.');
    }

    transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
            user: mailUser,
            pass: mailPass
        }
    });

    await transporter.verify();
    transporter._mailFrom = mailFrom;

    return transporter;
}


// --- Middleware ---





function normalizeRole(role) {
    return String(role || '')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_');
}

function isManagerRole(role) {
    return ['manager', 'super_admin', 'workforce', 'recruiter'].includes(normalizeRole(role));
}

function requireRoles(...roles) {
    return (req, res, next) => {
        const role = normalizeRole(req.user?.role);
        if (!roles.map(normalizeRole).includes(role)) {
            return res.status(403).json({ message: 'Access denied' });
        }
        next();
    };
}


function isAslLanguage(value) {
    const normalized = normalizeLanguage(value);
    return normalized === 'asl' || normalized === 'american sign language';
}

function normalizeServiceCategory(value, language) {
    const raw = String(value || '').trim().toLowerCase();

    if (isAslLanguage(language) || raw === 'asl' || raw === 'sign language' || raw === 'american sign language') {
        return 'asl';
    }

    if (raw === 'medical') return 'medical';
    if (raw === 'legal') return 'legal';

    return raw || null;
}


function normalizeAppointmentType(value) {
    const raw = String(value || '').trim().toUpperCase();

    if (
        raw === 'VIDEO' ||
        raw === 'VRI' ||
        raw.includes('VIDEO')
    ) {
        return 'VRI';
    }

    if (
        raw === 'AUDIO' ||
        raw === 'OPI' ||
        raw.includes('AUDIO')
    ) {
        return 'OPI';
    }

    return 'OPI';
}

async function getAppointmentByAnyId(connection, anyId) {
    const [rows] = await connection.execute(
        `SELECT * FROM appointments WHERE id = ? OR apptId = ? LIMIT 1`,
        [anyId, anyId]
    );

    return rows[0] || null;
}

async function createAppointmentCallIfMissing(connection, appointment, clientRecord) {
    if (appointment.join_call_id) {
        const existingCall = await fetchCallById(connection, appointment.join_call_id);
        if (existingCall) return existingCall;
    }

    const publicCallId = await generateUniquePublicCallId(connection);

    const [result] = await connection.execute(
        `INSERT INTO calls (
            public_call_id,
            client_id,
            interpreter_id,
            appointment_id,
            language,
            service_category,
            user_timezone,
            status,
            type,
            client_name,
            created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
            publicCallId,
            String(appointment.client_id || ''),
            appointment.assigned_interpreter_id ? String(appointment.assigned_interpreter_id) : null,
            appointment.id,
            appointment.language || null,
            appointment.category || null,
            appointment.timezone || 'UTC',
            'waiting',
            normalizeAppointmentType(appointment.type),
            clientRecord?.name || 'Scheduled Client'
        ]
    );

    await connection.execute(
        `UPDATE appointments
         SET join_call_id = ?
         WHERE id = ?`,
        [result.insertId, appointment.id]
    );

    return await fetchCallById(connection, result.insertId);
}

function requireSelfOrRoles(allowedRoles = []) {
    return async (req, res, next) => {
        const requesterId = String(req.user?.id || '').trim();
        const targetId = String(req.params.id || '').trim();
        const role = normalizeRole(req.user?.role);
        const normalizedAllowedRoles = allowedRoles.map(normalizeRole);

        if (!targetId) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        if (requesterId && requesterId === targetId) {
            return next();
        }

        if (normalizedAllowedRoles.includes(role)) {
            return next();
        }

        let connection;
        try {
            connection = await pool.getConnection();

            if (role === 'client') {
                const [rows] = await connection.execute(
                    `SELECT id, clientId
                     FROM clients
                     WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
                     LIMIT 1`,
                    [targetId, targetId]
                );

                if (rows.length) {
                    const row = rows[0];
                    const dbId = String(row.id || '').trim();
                    const publicId = String(row.clientId || '').trim();

                    if (requesterId === dbId || requesterId === publicId) {
                        return next();
                    }
                }
            }

            if (role === 'interpreter') {
                const [rows] = await connection.execute(
                    `SELECT id, interpreterId
                     FROM interpreters
                     WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
                     LIMIT 1`,
                    [targetId, targetId]
                );

                if (rows.length) {
                    const row = rows[0];
                    const dbId = String(row.id || '').trim();
                    const publicId = String(row.interpreterId || '').trim();

                    if (requesterId === dbId || requesterId === publicId) {
                        return next();
                    }
                }
            }

            if (isManagerRole(role)) {
                const [rows] = await connection.execute(
                    `SELECT id, managerId
                     FROM managers
                     WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
                     LIMIT 1`,
                    [targetId, targetId]
                );

                if (rows.length) {
                    const row = rows[0];
                    const dbId = String(row.id || '').trim();
                    const publicId = String(row.managerId || '').trim();

                    if (requesterId === dbId || requesterId === publicId) {
                        return next();
                    }
                }
            }

            return res.status(403).json({ message: 'Forbidden' });
        } catch (error) {
            console.error('Authorization resolution error:', error);
            return res.status(500).json({ message: 'Authorization check failed.' });
        } finally {
            if (connection) connection.release();
        }
    };
}


function getAllScopedAuthCookies(req) {
    return {
        manager: String(req.cookies?.access_token_manager || '').trim(),
        interpreter: String(req.cookies?.access_token_interpreter || '').trim(),
        client: String(req.cookies?.access_token_client || '').trim()
    };
}

function getExpectedPortalRoles(req) {
    const requested = normalizeRole(getPortalRoleFromRequest(req));
    if (!requested) return [];

    if (isManagerRole(requested)) {
        return ['manager', 'super_admin', 'workforce', 'recruiter'];
    }

    return [requested];
}

function decodeValidJwtToken(token) {
    try {
        return jwt.verify(token, JWT_SECRET);
    } catch (_) {
        return null;
    }
}

function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const bearerToken = authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.split(' ')[1].trim()
        : '';

    if (bearerToken) {
        const bearerUser = decodeValidJwtToken(bearerToken);
        if (!bearerUser) {
            return res.status(403).json({ message: 'Invalid or expired token' });
        }

        req.user = {
            ...bearerUser,
            id: String(bearerUser?.id || '').trim(),
            role: normalizeRole(bearerUser?.role)
        };

        return next();
    }

    const portalRole = getPortalRoleFromRequest(req);
    const expectedRoles = getExpectedPortalRoles(req);
    const cookies = getAllScopedAuthCookies(req);

    const candidateTokens = [
        {
            source: 'expected',
            token: portalRole ? String(req.cookies?.[getRoleScopedAuthCookieName(portalRole)] || '').trim() : ''
        },
        { source: 'manager', token: cookies.manager },
        { source: 'interpreter', token: cookies.interpreter },
        { source: 'client', token: cookies.client }
    ].filter(entry => entry.token);

    if (!candidateTokens.length) {
        return res.status(401).json({ message: 'Authentication token required' });
    }

    for (const candidate of candidateTokens) {
        const decoded = decodeValidJwtToken(candidate.token);
        if (!decoded) continue;

        const decodedRole = normalizeRole(decoded.role);

        if (expectedRoles.length && !expectedRoles.includes(decodedRole)) {
            continue;
        }

        req.user = {
            ...decoded,
            id: String(decoded?.id || '').trim(),
            role: decodedRole
        };

        return next();
    }

    return res.status(403).json({ message: 'Invalid, expired, or wrong-scope token' });
}

function clearAuthCookie(req, res, explicitRole = '') {
    const opts = getAuthCookieOptions(req);
    const normalizedRole = normalizeRole(
        explicitRole ||
        req.user?.role ||
        getPortalRoleFromRequest(req)
    );

    const scopedCookieName = getRoleScopedAuthCookieName(normalizedRole);

    const clearOpts = {
        httpOnly: true,
        secure: opts.secure,
        sameSite: opts.sameSite,
        path: opts.path
    };

    // Clear ONLY the cookie for the current role/portal.
    if (scopedCookieName && scopedCookieName !== AUTH_COOKIE_NAME) {
        res.clearCookie(scopedCookieName, clearOpts);
    }

    // Do not clear every role cookie here.
    // Do not clear AUTH_COOKIE_NAME here, because that causes cross-portal logout.
}

function authorizeRole(roles) {
    const allowedRoles = roles.map(normalizeRole);

    return (req, res, next) => {
        const actualRole = normalizeRole(req.user?.role);

        if (!req.user || !allowedRoles.includes(actualRole)) {
            return res.status(403).json({ message: 'Access denied: Insufficient permissions' });
        }

        req.user.role = actualRole;
        next();
    };
}

function sanitizeIncomingLocation(rawLocation) {
    let loc = rawLocation;

    if (!loc) return null;

    if (typeof loc === 'string') {
        try {
            loc = JSON.parse(loc);
        } catch {
            return null;
        }
    }

    if (!loc || typeof loc !== 'object') return null;

    let lat = Number(
        loc.lat ??
        loc.latitude ??
        loc.coords?.lat ??
        loc.coords?.latitude
    );

    let lng = Number(
        loc.lng ??
        loc.longitude ??
        loc.lon ??
        loc.coords?.lng ??
        loc.coords?.longitude ??
        loc.coords?.lon
    );

    let accuracy = Number(loc.accuracy ?? loc.coords?.accuracy ?? 0);
    let heading = Number(loc.heading ?? loc.coords?.heading ?? 0);
    let speed = Number(loc.speed ?? loc.coords?.speed ?? 0);
    let timestamp = Number(loc.timestamp ?? Date.now());

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

    // Fix obvious lat/lng swap
    if (Math.abs(lat) > 90 && Math.abs(lng) <= 90) {
        const temp = lat;
        lat = lng;
        lng = temp;
    }

    // Final coordinate range check
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;

    // Reject very poor GPS fixes
    if (Number.isFinite(accuracy) && accuracy > 5000) {
        return null;
    }

    return {
        lat,
        lng,
        latitude: lat,
        longitude: lng,
        accuracy: Number.isFinite(accuracy) ? accuracy : null,
        heading: Number.isFinite(heading) ? heading : null,
        speed: Number.isFinite(speed) ? speed : null,
        timestamp: Number.isFinite(timestamp) ? timestamp : Date.now()
    };
}

function normalizeManagerFeaturePermissions(raw) {
    if (!raw) raw = {};
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { raw = {}; }
    }

    return {
        escalations: !!raw.escalations,
        interpreters: !!raw.interpreters,
        clients: !!raw.clients,
        appointments: !!raw.appointments,
        billing: !!raw.billing,
        managers: !!raw.managers,
        'support-calls': !!raw['support-calls'],
        inbox: !!raw.inbox,
        resources: !!raw.resources,
        reports: !!raw.reports,
        logs: !!raw.logs,
        'active-calls': !!raw['active-calls'],
        'create-interpreter': !!raw['create-interpreter'],
        'create-client': !!raw['create-client'],
        'create-manager': !!raw['create-manager'],
        profile: true,
        settings: true
    };
}

function normalizeMapLocation(rawLocation) {
    let loc = rawLocation;

    if (!loc) return null;

    if (typeof loc === 'string') {
        try {
            loc = JSON.parse(loc);
        } catch {
            return null;
        }
    }

    if (!loc || typeof loc !== 'object') return null;

    const candidates = [
        [loc.lat, loc.lng],
        [loc.latitude, loc.longitude],
        [loc.lat, loc.lon],
        [loc.latitude, loc.lon],
        [loc.coords?.lat, loc.coords?.lng],
        [loc.coords?.latitude, loc.coords?.longitude]
    ];

    for (const [rawLat, rawLng] of candidates) {
        const lat = Number(rawLat);
        const lng = Number(rawLng);

        if (Number.isFinite(lat) && Number.isFinite(lng)) {
            return {
                lat,
                lng,
                latitude: lat,
                longitude: lng
            };
        }
    }

    return null;
}


// --- Rate Limiter Middleware ---
const resetLimiter = new Map();
const LIMIT_WINDOW = 15 * 60 * 1000; // 15 minutes
const MAX_REQUESTS = 5;

function rateLimitMiddleware(req, res, next) {
    const ip = req.ip;
    const now = Date.now();
    if (!resetLimiter.has(ip)) resetLimiter.set(ip, []);
    
    const timestamps = resetLimiter.get(ip).filter(t => now - t < LIMIT_WINDOW);
    if (timestamps.length >= MAX_REQUESTS) return res.status(429).json({ message: 'Too many requests. Please try again later.' });
    
    timestamps.push(now);
    resetLimiter.set(ip, timestamps);
    next();
}

// API endpoint to get current logged-in user
async function getUserFromDb(userId, role) {
    let table = '';

    if (role === 'interpreter') {
        table = 'interpreters';
    } else if (role === 'client') {
        table = 'clients';
    } else if (['manager', 'super_admin', 'workforce', 'recruiter'].includes(role)) {
        table = 'managers';
    } else {
        return null;
    }

    const [rows] = await pool.execute(
        `SELECT id, name, email, photoURL AS avatar
         FROM ${table}
         WHERE id = ? OR ${table === 'interpreters' ? 'interpreterId' : table === 'clients' ? 'clientId' : 'managerId'} = ?
         LIMIT 1`,
        [userId, userId]
    );

    return rows[0] || null;
}

// API endpoint to get current logged-in user
app.get('/api/user', authenticateToken, async (req, res) => {
    try {
        const user = await getUserFromDb(req.user.id, req.user.role);

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        res.json(user);
    } catch (err) {
        console.error('API user error:', err);
        res.status(500).json({ error: 'Database error' });
    }
});

function generate12DigitCallId() {
    const first = Math.floor(Math.random() * 9) + 1;
    const rest = Math.floor(Math.random() * 1e11).toString().padStart(11, '0');
    return `${first}${rest}`;
}

async function generateUniquePublicCallId(connection) {
    let callId;
    let exists = true;

    while (exists) {
        callId = generate12DigitCallId();
        const [rows] = await connection.execute(
            'SELECT id FROM calls WHERE public_call_id = ? LIMIT 1',
            [callId]
        );
        exists = rows.length > 0;
    }

    return callId;
}

function formatSecondsToHHMMSS(totalSeconds) {
    const secs = Number(totalSeconds || 0);
    const h = Math.floor(secs / 3600).toString().padStart(2, '0');
    const m = Math.floor((secs % 3600) / 60).toString().padStart(2, '0');
    const s = (secs % 60).toString().padStart(2, '0');
    return `${h}:${m}:${s}`;
}

function formatSecondsToHHMMSS(totalSeconds) {
    const secs = Number(totalSeconds || 0);
    if (!Number.isFinite(secs) || secs <= 0) return '00:00:00';

    const h = Math.floor(secs / 3600).toString().padStart(2, '0');
    const m = Math.floor((secs % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(secs % 60).toString().padStart(2, '0');
    return `${h}:${m}:${s}`;
}

function formatDateTimeForTimezone(dateValue, timezone) {
    try {
        const date = new Date(dateValue);
        return date.toLocaleString('en-US', {
            timeZone: timezone || 'UTC',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
        });
    } catch {
        return '';
    }
}

function normalizePermissions(raw) {
    if (!raw) raw = {};

    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { raw = {}; }
    }

    return {
        videoCall: !!raw.videoCall,
        audioCall: !!raw.audioCall,
        scheduledVideoCall: !!raw.scheduledVideoCall,
        scheduledAudioCall: !!raw.scheduledAudioCall,
        scheduledOnsite: !!raw.scheduledOnsite,
        medical: !!raw.medical,
        legal: !!raw.legal,
        asl: !!raw.asl
    };
}

function interpreterHasCallPermission(interpreter, callType, category) {
    const permissions = normalizePermissions(interpreter.permissions);

    const normalizedType = String(callType || '').trim().toLowerCase();
    const normalizedCategory = String(category || '').trim().toLowerCase();

    if (normalizedType === 'video' || normalizedType === 'vri') {
        if (!permissions.videoCall) return false;
    } else {
        if (!permissions.audioCall) return false;
    }

    if (normalizedCategory === 'medical' && !permissions.medical) return false;
    if (normalizedCategory === 'legal' && !permissions.legal) return false;
    if (normalizedCategory === 'asl' && !permissions.asl) return false;

    return true;
}

function getAppointmentDurationMinutes(appointment) {
    const raw = Number(appointment?.duration || 0);
    return Number.isFinite(raw) && raw > 0 ? raw : 30;
}

function isExternalAppointmentFinished(appointment) {
    const meetingLink = String(appointment?.meeting_link || '').trim();
    if (!meetingLink) return false;

    const status = String(appointment?.status || '').trim().toLowerCase();
    if (status === 'completed') return false;

    const startMs = Number(appointment?.timestamp || 0);
    if (!startMs) return false;

    const endMs = startMs + (getAppointmentDurationMinutes(appointment) * 60 * 1000);
    return Date.now() >= endMs;
}

async function autoCompleteExternalAppointments(connection) {
    await connection.execute(
        `UPDATE appointments
         SET status = 'Completed',
             session_status = 'ended'
         WHERE meeting_link IS NOT NULL
           AND TRIM(meeting_link) <> ''
           AND LOWER(TRIM(COALESCE(status, ''))) = 'scheduled'
           AND timestamp IS NOT NULL
           AND (timestamp + (COALESCE(duration, 30) * 60 * 1000)) <= ?`,
        [Date.now()]
    );
}

function interpreterHasAppointmentPermission(interpreter, appointmentType, category) {
    const permissions = normalizePermissions(interpreter.permissions);

    const normalizedType = String(appointmentType || '').trim().toLowerCase();
    const normalizedCategory = String(category || '').trim().toLowerCase();

    if (normalizedType === 'video' || normalizedType === 'vri') {
        if (!permissions.scheduledVideoCall) return false;
    } else if (normalizedType === 'onsite') {
        if (!permissions.scheduledOnsite) return false;
    } else {
        if (!permissions.scheduledAudioCall) return false;
    }

    if (normalizedCategory === 'medical' && !permissions.medical) return false;
    if (normalizedCategory === 'legal' && !permissions.legal) return false;
    if (normalizedCategory === 'asl' && !permissions.asl) return false;

    return true;
}

// --- API Routes ---


app.get('/api/files/:encodedPath', authenticateToken, async (req, res) => {
    try {
        const storedPath = decodeURIComponent(String(req.params.encodedPath || '').trim());
        const normalized = normalizeStoredFilePath(storedPath);

        if (!normalized) {
            return res.status(400).json({ message: 'File path is required.' });
        }

        const absPath = getAbsoluteUploadPath(normalized);

        if (!absPath || !ensurePathInsideUploads(absPath)) {
            return res.status(400).json({ message: 'Invalid file path.' });
        }

        if (!fs.existsSync(absPath)) {
            return res.status(404).json({ message: 'File not found.' });
        }

        return res.sendFile(absPath, {
            headers: {
                'Cache-Control': 'private, no-store, no-cache, must-revalidate',
                'X-Content-Type-Options': 'nosniff'
            }
        });
    } catch (error) {
        console.error('Protected file read error:', error);
        return res.status(500).json({ message: 'Failed to load file.' });
    }
});

app.get('/api/webrtc-config', authenticateToken, (req, res) => {
    const rawTurnUrls = String(
        process.env.TURN_URLS || process.env.TURN_URL || ''
    ).trim();

    const turnUsername = String(process.env.TURN_USERNAME || '').trim();
    const turnCredential = String(process.env.TURN_CREDENTIAL || '').trim();

    const iceServers = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ];

    const parsedTurnUrls = rawTurnUrls
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);

    if (parsedTurnUrls.length && turnUsername && turnCredential) {
        iceServers.push({
            urls: parsedTurnUrls,
            username: turnUsername,
            credential: turnCredential
        });
    }

    return res.json({
        iceServers,
        iceCandidatePoolSize: 10,
        iceTransportPolicy: 'all'
    });
});


// 2. Handle Escalation (Cron job or API endpoint)


app.post('/api/escalate/:callId', authenticateToken, async (req, res) => {
    let connection;

    try {
        const routeCallId = String(req.params.callId || '').trim();
        const role = normalizeRole(req.user?.role);

        if (!routeCallId) {
            return res.status(400).json({ success: false, message: 'Call ID is required.' });
        }

        connection = await pool.getConnection();

        const [callRows] = await connection.execute(
            `SELECT
                c.id,
                c.public_call_id,
                c.client_id,
                c.interpreter_id,
                c.language,
                c.status,
                COALESCE(c.client_name, cl.name, 'Unknown Client') AS clientName,
                i.name AS interpreterName
             FROM calls c
             LEFT JOIN clients cl
               ON CAST(c.client_id AS CHAR) = CAST(cl.id AS CHAR)
               OR CAST(c.client_id AS CHAR) = CAST(cl.clientId AS CHAR)
             LEFT JOIN interpreters i
               ON CAST(c.interpreter_id AS CHAR) = CAST(i.id AS CHAR)
               OR CAST(c.interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
             WHERE c.id = ? OR c.public_call_id = ?
             LIMIT 1`,
            [routeCallId, routeCallId]
        );

        if (!callRows.length) {
            return res.status(404).json({ success: false, message: 'Call not found.' });
        }

        const call = callRows[0];

        const requesterId = String(req.user?.id || '').trim();
        
        const isClientOwner =
        role === 'client' &&
        String(call.client_id || '').trim() === requesterId;

        const isManagerRequester = isManagerRole(role);

        if (!isClientOwner && !isManagerRequester) {
            return res.status(403).json({ success: false, message: 'Forbidden' });
        }

        const reason = String(req.body?.reason || 'Long wait / no interpreter response').trim();
        const details = String(req.body?.details || '').trim() || null;
        const severity = ['normal', 'urgent', 'critical'].includes(String(req.body?.severity || '').toLowerCase())
            ? String(req.body.severity).toLowerCase()
            : 'urgent';
        const source = String(req.body?.source || 'auto').toLowerCase() === 'manual' ? 'manual' : 'auto';

        const [existingRows] = await connection.execute(
            `SELECT id, escalationId, status
             FROM escalations
             WHERE call_id = ?
               AND status IN ('new', 'acknowledged', 'in_progress')
             ORDER BY id DESC
             LIMIT 1`,
            [call.id]
        );

        if (existingRows.length) {
            return res.json({
                success: true,
                message: 'Escalation already exists for this active call.',
                escalationId: existingRows[0].escalationId,
                id: existingRows[0].id
            });
        }

        const escalationId = generateEscalationId();

        const [result] = await connection.execute(
            `INSERT INTO escalations (
                escalationId,
                call_id,
                client_id,
                interpreter_id,
                client_name,
                interpreter_name,
                language,
                reason,
                details,
                severity,
                status,
                source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)`,
            [
                escalationId,
                call.id,
                String(call.client_id || ''),
                call.interpreter_id ? String(call.interpreter_id) : null,
                call.clientName || null,
                call.interpreterName || null,
                call.language || null,
                reason,
                details,
                severity,
                source
            ]
        );

        try {
            const [managerRows] = await connection.execute(
                `SELECT id
                 FROM managers
                 WHERE COALESCE(is_disabled, 0) = 0`
            );

            if (managerRows.length) {
                const values = managerRows.map(() => '(?, ?, ?, ?, ?, NOW())').join(', ');
                const params = [];

                managerRows.forEach(manager => {
                    params.push(
                        manager.id,
                        'Escalation Alert',
                        `${reason}${call.clientName ? ` - ${call.clientName}` : ''}`,
                        'escalation',
                        0
                    );
                });
            }


    
        } catch (notifyErr) {
            console.warn('Escalation notification insert skipped:', notifyErr.message);
        }

        return res.json({
            success: true,
            id: result.insertId,
            escalationId,
            message: 'Escalation created successfully.'
        });
    } catch (e) {
        console.error('Escalation create error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to create escalation.'
        });
    } finally {
        if (connection) connection.release();
    }
});

app.get('/api/escalations', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT
                e.id,
                e.escalationId,
                e.call_id,
                e.appointment_id,
                e.client_id,
                e.interpreter_id,
                e.client_name,
                e.interpreter_name,
                e.language,
                e.reason,
                e.details,
                e.severity,
                e.status,
                e.source,
                e.manager_id,
                e.created_at,
                e.updated_at,
                e.acknowledged_at,
                e.resolved_at
             FROM escalations e
             WHERE e.status IN ('new', 'acknowledged', 'in_progress')
             ORDER BY
                CASE e.severity
                    WHEN 'critical' THEN 1
                    WHEN 'urgent' THEN 2
                    ELSE 3
                END,
                e.created_at DESC`
        );

        return res.json(rows);
    } catch (e) {
        console.error('Fetch escalations error:', e);
        return res.status(500).json([]);
    } finally {
        if (connection) connection.release();
    }
});

app.patch('/api/escalations/:id/status', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        const nextStatus = String(req.body?.status || '').trim().toLowerCase();
        const allowed = ['acknowledged', 'in_progress', 'resolved', 'closed'];

        if (!allowed.includes(nextStatus)) {
            return res.status(400).json({ success: false, message: 'Invalid escalation status.' });
        }

        connection = await pool.getConnection();

        const updates = ['status = ?', 'manager_id = ?'];
        const params = [nextStatus, String(req.user.id || '').trim()];

        if (nextStatus === 'acknowledged') {
            updates.push('acknowledged_at = NOW()');
        }

        if (nextStatus === 'resolved' || nextStatus === 'closed') {
            updates.push('resolved_at = NOW()');
        }

        params.push(req.params.id);

        const [result] = await connection.execute(
            `UPDATE escalations
             SET ${updates.join(', ')}
             WHERE id = ?`,
            params
        );

        if (!result.affectedRows) {
            return res.status(404).json({ success: false, message: 'Escalation not found.' });
        }

        return res.json({ success: true });
    } catch (e) {
        console.error('Update escalation status error:', e);
        return res.status(500).json({ success: false, message: e.message });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/escalations', authenticateToken, requireRoles('client'), async (req, res) => {
    let connection;

    try {
        const {
            callId,
            appointmentId,
            reason,
            details,
            severity
        } = req.body || {};

        if (!reason || (!callId && !appointmentId)) {
            return res.status(400).json({
                success: false,
                message: 'Reason and related call or appointment are required.'
            });
        }

        connection = await pool.getConnection();

        let call = null;

        if (callId) {
            const [callRows] = await connection.execute(
                `SELECT
                    c.id,
                    c.client_id,
                    c.interpreter_id,
                    c.language,
                    COALESCE(c.client_name, cl.name, 'Unknown Client') AS clientName,
                    i.name AS interpreterName
                 FROM calls c
                 LEFT JOIN clients cl
                   ON CAST(c.client_id AS CHAR) = CAST(cl.id AS CHAR)
                   OR CAST(c.client_id AS CHAR) = CAST(cl.clientId AS CHAR)
                 LEFT JOIN interpreters i
                   ON CAST(c.interpreter_id AS CHAR) = CAST(i.id AS CHAR)
                   OR CAST(c.interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
                 WHERE c.id = ? OR c.public_call_id = ?
                 LIMIT 1`,
                [callId, callId]
            );

            if (!callRows.length) {
                return res.status(404).json({ success: false, message: 'Call not found.' });
            }

            call = callRows[0];

            if (String(call.client_id || '').trim() !== String(req.user.id || '').trim()) {
                return res.status(403).json({ success: false, message: 'Forbidden' });
            }
        }

        const [existingRows] = await connection.execute(
            `SELECT id, escalationId
             FROM escalations
             WHERE (
                (call_id IS NOT NULL AND call_id = ?)
                OR
                (appointment_id IS NOT NULL AND appointment_id = ?)
             )
             AND status IN ('new', 'acknowledged', 'in_progress')
             ORDER BY id DESC
             LIMIT 1`,
            [call ? call.id : null, appointmentId || null]
        );

        if (existingRows.length) {
            return res.json({
                success: true,
                message: 'Escalation already exists.',
                id: existingRows[0].id,
                escalationId: existingRows[0].escalationId
            });
        }

        const escalationId = generateEscalationId();

        const [result] = await connection.execute(
            `INSERT INTO escalations (
                escalationId,
                call_id,
                appointment_id,
                client_id,
                interpreter_id,
                client_name,
                interpreter_name,
                language,
                reason,
                details,
                severity,
                status,
                source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'manual')`,
            [
                escalationId,
                call ? call.id : null,
                appointmentId || null,
                String(req.user.id || '').trim(),
                call?.interpreter_id ? String(call.interpreter_id) : null,
                call?.clientName || null,
                call?.interpreterName || null,
                call?.language || null,
                String(reason).trim(),
                String(details || '').trim() || null,
                ['normal', 'urgent', 'critical'].includes(String(severity || '').toLowerCase())
                    ? String(severity).toLowerCase()
                    : 'urgent'
            ]
        );

        return res.json({
            success: true,
            id: result.insertId,
            escalationId
        });
    } catch (e) {
        console.error('Manual escalation error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to submit escalation.'
        });
    } finally {
        if (connection) connection.release();
    }
});

// 3. Support Ticket
app.post('/api/support', authenticateToken, async (req, res) => {
    const { clientId, subject, message } = req.body;
    
    try {
        const connection = await pool.getConnection();
        
        // Ensure table exists before inserting
        await connection.execute(`
            CREATE TABLE IF NOT EXISTS support_tickets (
                id INT AUTO_INCREMENT PRIMARY KEY,
                client_id VARCHAR(255),
                subject VARCHAR(255),
                message TEXT,
                status VARCHAR(50) DEFAULT 'open',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await connection.execute(
            'INSERT INTO support_tickets (client_id, subject, message, status, created_at) VALUES (?, ?, ?, ?, NOW())',
            [clientId, subject, message, 'open']
        );
        connection.release();

        if (!transporter) await initializeTransporter();
        // Send email...
        
        res.json({ success: true });
    } catch (e) {
        console.error("Error creating support ticket:", e);
        res.status(500).send(e.message);
    }
});

app.get('/api/support/tickets', authenticateToken, authorizeRole(['super_admin', 'manager', 'workforce', 'recruiter']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        // Use alias to match frontend property 'clientId'
        const [rows] = await connection.execute('SELECT id, client_id as clientId, subject, message, status, created_at FROM support_tickets ORDER BY created_at DESC');
        connection.release();
        res.json(rows);
    } catch (e) {
        console.error("Error fetching tickets:", e);
        res.json([]); 
    }
});

app.delete('/api/support/tickets/:id', authenticateToken, authorizeRole(['super_admin', 'manager', 'workforce', 'recruiter']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('DELETE FROM support_tickets WHERE id = ?', [req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) {
        res.status(500).send(e.message);
    }
});

// 8. Password Reset Request
app.post('/api/auth/reset-password', rateLimitMiddleware, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();

    if (!email) {
        return res.status(400).json({
            success: false,
            message: 'Email is required.'
        });
    }

    let connection;

    try {
        connection = await pool.getConnection();

        let user = null;
        const tables = ['interpreters', 'clients', 'managers'];

        for (const table of tables) {
            const [rows] = await connection.execute(
                `SELECT id, email, name FROM ${table} WHERE LOWER(email) = ? LIMIT 1`,
                [email]
            );

            if (rows.length > 0) {
                user = rows[0];
                break;
            }
        }

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'No account was found with that email address.'
            });
        }

        const token = jwt.sign(
            {
                email: String(user.email).trim().toLowerCase(),
                type: 'reset'
            },
            JWT_SECRET,
            { expiresIn: '1h' }
        );

        const mailer = await initializeTransporter();
        const resetLink = `${APP_BASE_URL.replace(/\/+$/, '')}/reset-password.html?token=${encodeURIComponent(token)}`;

        await mailer.sendMail({
            from: `"Sacasta Security" <${mailer._mailFrom}>`,
            to: user.email,
            subject: 'Password Reset Request',
            html: `
                <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #222;">
                    <h2>Password Reset</h2>
                    <p>Hello${user.name ? ` ${user.name}` : ''},</p>
                    <p>We received a request to reset your password.</p>
                    <p>
                        <a href="${resetLink}" style="display:inline-block;padding:10px 18px;background:#0d6efd;color:#fff;text-decoration:none;border-radius:6px;">
                            Reset Password
                        </a>
                    </p>
                    <p>Or copy and paste this link into your browser:</p>
                    <p>${resetLink}</p>
                    <p>This link will expire in 1 hour.</p>
                    <p>If you did not request this, you can ignore this email.</p>
                </div>
            `
        });

        return res.json({
            success: true,
            message: 'Password reset email sent successfully.'
        });
    } catch (e) {
        console.error('Reset password request error:', e);
        return res.status(500).json({
            success: false,
            message: 'Failed to send reset email.'
        });
    } finally {
        if (connection) connection.release();
    }
});



// 9. Confirm Password Reset
app.post('/api/auth/reset-password/confirm', async (req, res) => {
    const { token, newPassword } = req.body;

    if (!token || !newPassword) {
        return res.status(400).json({ message: 'Token and new password are required.' });
    }

    let connection;
    try {
        const decoded = jwt.verify(token, JWT_SECRET);

        if (decoded.type !== 'reset') {
            return res.status(400).json({ message: 'Invalid token type' });
        }

        const hashed = await bcrypt.hash(newPassword, 12);
        connection = await pool.getConnection();

        const tables = ['interpreters', 'clients', 'managers'];
        let updated = false;

        for (const table of tables) {
            const [result] = await connection.execute(
                `UPDATE ${table} SET password = ? WHERE email = ?`,
                [hashed, decoded.email]
            );
            if (result.affectedRows > 0) updated = true;
        }

        if (!updated) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({ success: true, message: 'Password updated successfully' });
    } catch (e) {
        console.error('Reset confirm error:', e);
        res.status(400).json({ message: 'Invalid or expired token' });
    } finally {
        if (connection) connection.release();
    }
});

// 10. Change Password (Authenticated)
app.post('/api/auth/change-password', authenticateToken, async (req, res) => {
    const { newPassword } = req.body;

    if (!newPassword) {
        return res.status(400).json({ message: 'New password required' });
    }

    let connection;
    try {
        const role = normalizeRole(req.user.role);
        const email = req.user.email;
        const hashed = await bcrypt.hash(newPassword, 12);

        let table = '';
        if (role === 'interpreter') table = 'interpreters';
        else if (role === 'client') table = 'clients';
        else if (isManagerRole(role)) table = 'managers';
        else return res.status(403).json({ message: 'Invalid role' });

        connection = await pool.getConnection();
        await connection.execute(
            `UPDATE ${table} SET password = ? WHERE email = ?`,
            [hashed, email]
        );

        res.json({ success: true, message: 'Password updated successfully' });
    } catch (e) {
        console.error('Change password error:', e);
        res.status(500).json({ message: 'Server error' });
    } finally {
        if (connection) connection.release();
    }
});

// 4. Auth / Welcome Email
app.post('/api/auth/welcome', authenticateToken, authorizeRole(['super_admin', 'manager']), async (req, res) => {
    const { email, password, id, name, role } = req.body;
    
    try {
        const connection = await pool.getConnection();
        
        let table = '';
        let idField = '';
        // Clean the role to be safe against whitespace or casing issues
        const cleanRole = role ? role.trim().toLowerCase() : '';

        if (cleanRole === 'interpreter') {
            table = 'interpreters';
            idField = 'interpreterId';
        } else if (cleanRole === 'client') {
            table = 'clients';
            idField = 'clientId';
        } else if (['manager', 'super_admin', 'workforce', 'recruiter'].includes(cleanRole)) {
            table = 'managers';
            idField = 'managerId';
        } else {
            // If the role is unknown, stop and return an error.
            return res.status(400).json({ message: `Invalid role specified for account creation: ${role}` });
        }

        // Only the 'managers' table definitely requires the 'role' column to distinguish types.
        // For interpreters and clients, the table itself implies the role, so we skip inserting 'role' to prevent SQL errors if the column is missing.
        if (table === 'managers') {
            await connection.execute(
                `INSERT INTO ${table} (name, email, password, ${idField}, role, address) VALUES (?, ?, ?, ?, ?, JSON_OBJECT())`,
                [name, email, password, id, cleanRole]
            );
        } else if (table === 'interpreters') {
            await connection.execute(
                `INSERT INTO ${table} (name, email, password, ${idField}, is_online, languages, address) VALUES (?, ?, ?, ?, ?, JSON_ARRAY(), JSON_OBJECT())`,
                [name, email, password, id, 0]
            );
        } else {
            await connection.execute(
                `INSERT INTO ${table} (name, email, password, ${idField}, address) VALUES (?, ?, ?, ?, JSON_OBJECT())`,
                [name, email, password, id]
            );
        }
        connection.release();

        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});


app.post('/api/login', async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const requestedRole = normalizeRole(req.body.role);

    if (!email || !password) {
        return res.status(400).json({ message: 'Email and password are required.' });
    }

    const roleTableMap = {
        interpreter: 'interpreters',
        client: 'clients',
        manager: 'managers',
        super_admin: 'managers',
        workforce: 'managers',
        recruiter: 'managers'
    };

    if (!requestedRole || !roleTableMap[requestedRole]) {
        return res.status(400).json({ message: 'Please select a valid role.' });
    }

    let connection;
    try {
        connection = await pool.getConnection();

        let query = '';
      if (requestedRole === 'interpreter') {
    query = `
        SELECT
            id,
            interpreterId,
            name,
            email,
            password,
            COALESCE(deactivated, 0) AS is_disabled,
            'interpreter' AS role
        FROM interpreters
        WHERE LOWER(email) = ?
        LIMIT 1
    `;
} else if (requestedRole === 'client') {
    query = `
        SELECT
            id,
            clientId,
            name,
            email,
            password,
            0 AS is_disabled,
            'client' AS role
        FROM clients
        WHERE LOWER(email) = ?
        LIMIT 1
    `;
} else {
    query = `
        SELECT
            id,
            managerId,
            name,
            email,
            password,
            COALESCE(is_disabled, 0) AS is_disabled,
            role
        FROM managers
        WHERE LOWER(email) = ? AND LOWER(role) = ?
        LIMIT 1
    `;
}

        const [rows] = requestedRole === 'interpreter' || requestedRole === 'client'
            ? await connection.execute(query, [email])
            : await connection.execute(query, [email, requestedRole]);

        if (rows.length === 0) {
            return res.status(401).json({ message: 'Invalid credentials.' });
        }

        const user = rows[0];

        if (Number(user.is_disabled) === 1) {
    return res.status(403).json({
        message: requestedRole === 'interpreter'
            ? 'This interpreter account has been deactivated.'
            : 'This account has been disabled.'
    });
}

        const storedPassword = String(user.password || '');
        let isMatch = false;

        if (
            storedPassword.startsWith('$2a$') ||
            storedPassword.startsWith('$2b$') ||
            storedPassword.startsWith('$2y$')
        ) {
            isMatch = await bcrypt.compare(password, storedPassword);
        } else {
            isMatch = password === storedPassword;
        }

        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid credentials.' });
        }

        const finalRole = normalizeRole(user.role);

       const token = jwt.sign(
    {
        id: String(user.id),
        role: finalRole,
        email: user.email
    },
    JWT_SECRET,
    { expiresIn: '12h' }
);

const scopedCookieName = getRoleScopedAuthCookieName(finalRole);

if (!scopedCookieName) {
    return res.status(500).json({ message: 'Unable to determine auth cookie scope.' });
}

res.cookie(scopedCookieName, token, getAuthCookieOptions(req));

return res.json({
    user: {
        id: String(user.id),
        name: user.name,
        email: user.email,
        role: finalRole
    }
});

    } catch (e) {
        console.error('Login error:', e);
        return res.status(500).json({ message: 'Login error: ' + e.message });
    } finally {
        if (connection) connection.release();
    }
});


                 // 6. Validate Route
app.get('/api/auth/validate', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const role = String(req.user?.role || '').trim().toLowerCase();
        const id = String(req.user?.id || '').trim();
        const expectedRole = String(req.query.expectedRole || '').trim().toLowerCase();

        if (!id) {
            return res.status(401).json({ message: 'Invalid token payload: missing user id.' });
        }

        if (expectedRole) {
            const expectedManagerRoles = ['manager', 'super_admin', 'workforce', 'recruiter'];
            const actualManagerRoles = ['manager', 'super_admin', 'workforce', 'recruiter'];

            const expectedIsManager = expectedManagerRoles.includes(expectedRole);
            const actualIsManager = actualManagerRoles.includes(role);

            const matches =
                expectedRole === role ||
                (expectedIsManager && actualIsManager);

            if (!matches) {
    return res.status(403).json({ message: 'Session role does not match this portal.' });
}
        }
        let query = '';
        let params = [];

        if (role === 'interpreter') {
    query = `
        SELECT
            id,
            interpreterId,
            email,
            name,
            COALESCE(deactivated, 0) AS is_disabled,
            'interpreter' AS role
        FROM interpreters
        WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
        LIMIT 1
    `;
    params = [id, id];
} else if (role === 'client') {
            query = `
                SELECT id, clientId, email, name, 0 AS is_disabled, 'client' AS role
                FROM clients
                WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
                LIMIT 1
            `;
            params = [id, id];
        } else if (['manager', 'super_admin', 'workforce', 'recruiter'].includes(role)) {
            query = `
                SELECT id, managerId, email, name, COALESCE(role, ?) AS role, COALESCE(is_disabled, 0) AS is_disabled
                FROM managers
                WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
                LIMIT 1
            `;
            params = [role, id, id];
        } else {
            return res.status(403).json({ message: 'Invalid role' });
        }

        const [rows] = await connection.execute(query, params);

        if (!rows.length) {
            return res.status(401).json({ message: 'User not found' });
        }

        const user = rows[0];

        if (Number(user.is_disabled) === 1) {
    return res.status(403).json({
        message: role === 'interpreter'
            ? 'Interpreter account deactivated'
            : 'Account disabled'
    });
}

        return res.json({
    id: String(user.id || ''),
    publicId: String(user.interpreterId || user.clientId || user.managerId || ''),
    clientId: String(user.clientId || ''),
    interpreterId: String(user.interpreterId || ''),
    managerId: String(user.managerId || ''),
    email: user.email || '',
    name: user.name || '',
    role: String(user.role || role).trim().toLowerCase()
});
    } catch (e) {
        console.error('Validate error:', e);
        return res.status(500).json({ message: e.message || 'Validation failed' });
    } finally {
        if (connection) connection.release();
    }
});


app.post('/api/logout', authenticateToken, (req, res) => {
    clearAuthCookie(req, res, req.user?.role);
    return res.json({ message: 'Logged out successfully.' });
});


app.get('/api/chat/presence', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [managerRows] = await connection.execute(`
            SELECT COUNT(*) AS total
            FROM managers
            WHERE is_online = 1
        `);

        const [interpreterRows] = await connection.execute(`
            SELECT COUNT(*) AS total
            FROM interpreters
            WHERE is_online = 1
        `);

        res.json({
            success: true,
            onlineManagers: managerRows[0]?.total || 0,
            onlineInterpreters: interpreterRows[0]?.total || 0
        });
    } catch (error) {
        console.error('Chat presence error:', error);
        res.status(500).json({
            success: false,
            onlineManagers: 0,
            onlineInterpreters: 0,
            message: 'Failed to load chat presence'
        });
    } finally {
        if (connection) connection.release();
    }
});

// --- 1. Consultation System ---
app.post('/api/consultations', authenticateToken, async (req, res) => {
    // Logic to create a consultation record
    res.json({ success: true, id: 'cons_' + Date.now() });
});

app.post('/api/consultations/:id/accept', authenticateToken, async (req, res) => {
    // Logic to update consultation status to accepted
    res.json({ success: true });
});

app.patch('/api/consultations/:id', authenticateToken, async (req, res) => {
    // Logic to update consultation status (e.g., rejected, completed)
    res.json({ success: true });
});


function postJson(targetUrl, payload) {
    return new Promise((resolve, reject) => {
        try {
            const parsed = new URL(targetUrl);
            const lib = parsed.protocol === 'https:' ? https : http;

            const body = JSON.stringify(payload);

            const req = lib.request({
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: `${parsed.pathname}${parsed.search || ''}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body)
                }
            }, (res) => {
                let raw = '';
                res.on('data', chunk => raw += chunk);
                res.on('end', () => {
                    let parsedBody = {};
                    try { parsedBody = raw ? JSON.parse(raw) : {}; } catch {}
                    resolve({
                        status: res.statusCode || 500,
                        ok: (res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300,
                        data: parsedBody
                    });
                });
            });

            req.on('error', reject);
            req.write(body);
            req.end();
        } catch (err) {
            reject(err);
        }
    });
}

function normalizeLanguage(value) {
    return String(value || '').trim().toLowerCase();
}

function normalizeCallType(value) {
    const raw = String(value || '').trim().toUpperCase();

    if (raw === 'VRI' || raw === 'VIDEO' || raw.includes('VIDEO')) return 'VRI';
    if (raw === 'OPI' || raw === 'AUDIO' || raw.includes('AUDIO')) return 'OPI';

    return 'OPI';
}

async function getInterpreterLanguageSet(connection, interpreterDbId) {
    const [langRows] = await connection.execute(
        `SELECT DISTINCT LOWER(TRIM(lang2)) AS lang2
         FROM interpreter_languages
         WHERE CAST(interpreter_id AS CHAR) = ?`,
        [String(interpreterDbId)]
    );

    return langRows
        .map(r => normalizeLanguage(r.lang2))
        .filter(Boolean);
}

async function getInterpreterRecord(connection, anyId) {
    const [rows] = await connection.execute(
        `SELECT id, interpreterId, name, is_online, permissions
         FROM interpreters
         WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
         LIMIT 1`,
        [String(anyId).trim(), String(anyId).trim()]
    );

    return rows[0] || null;
}

async function getClientRecord(connection, anyId) {
    const [rows] = await connection.execute(
        `SELECT id, clientId, name
         FROM clients
         WHERE id = ? OR clientId = ?
         LIMIT 1`,
        [String(anyId).trim(), String(anyId).trim()]
    );

    return rows[0] || null;
}

async function fetchCallById(connection, callId) {
    const [rows] = await connection.execute(
    `SELECT
        c.*,
        COALESCE(c.client_name, cl.name, 'Incoming Client') AS clientName,
        cl.photoURL AS clientPhotoURL,
        i.name AS interpreterName
     FROM calls c
     LEFT JOIN clients cl
       ON CAST(c.client_id AS CHAR) = CAST(cl.id AS CHAR)
       OR CAST(c.client_id AS CHAR) = CAST(cl.clientId AS CHAR)
     LEFT JOIN interpreters i
       ON CAST(c.interpreter_id AS CHAR) = CAST(i.id AS CHAR)
       OR CAST(c.interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
     WHERE c.id = ?
     LIMIT 1`,
    [callId]
);

    if (!rows.length) return null;

    const call = rows[0];

    if (call.offer && typeof call.offer === 'string') {
        try { call.offer = JSON.parse(call.offer); } catch {}
    }

    if (call.answer && typeof call.answer === 'string') {
        try { call.answer = JSON.parse(call.answer); } catch {}
    }

    if (call.location && typeof call.location === 'string') {
        try { call.location = JSON.parse(call.location); } catch {}
    }

    return call;
}


app.post('/api/livekit/token/:callId', authenticateToken, async (req, res) => {
    let connection;

    try {
        const signalingUrl = String(process.env.PYTHON_SIGNALING_URL || '').trim();
        const sharedSecret = String(process.env.CALL_SERVICE_SHARED_SECRET || '').trim();

        if (!signalingUrl || !sharedSecret) {
            return res.status(500).json({ message: 'Python signaling service is not configured.' });
        }

        connection = await pool.getConnection();

        const routeId = String(req.params.callId || '').trim();

        const [rows] = await connection.execute(
            `
            SELECT *
            FROM calls
            WHERE CAST(id AS CHAR) = ? OR CAST(public_call_id AS CHAR) = ?
            LIMIT 1
            `,
            [routeId, routeId]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'Call not found.' });
        }

        const call = rows[0];
        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();

        const isClient =
            role === 'client' &&
            String(call.client_id || '').trim() === userId;

        const isInterpreter =
            role === 'interpreter' &&
            String(call.interpreter_id || '').trim() === userId;

        if (!isClient && !isInterpreter) {
            return res.status(403).json({ message: 'You are not allowed to join this call.' });
        }

        const wantsVideo = String(call.type || '').trim().toUpperCase() === 'VRI';

        const userName =
            role === 'client'
                ? String(call.client_name || call.clientName || 'Client').trim()
                : String(call.interpreter_name || call.interpreterName || 'Interpreter').trim();

        const upstream = await postJson(
            `${signalingUrl.replace(/\/+$/, '')}/internal/livekit/token`,
            {
                shared_secret: sharedSecret,
                db_call_id: String(call.id || '').trim(),
                public_call_id: String(call.public_call_id || '').trim(),
                role,
                user_id: userId,
                user_name: userName,
                wants_video: wantsVideo
            }
        );

        if (!upstream.ok) {
            return res.status(upstream.status || 500).json({
                message: upstream.data?.detail || upstream.data?.message || 'Failed to create LiveKit token.'
            });
        }

        return res.json(upstream.data);
    } catch (e) {
        console.error('LiveKit token error:', e);
        return res.status(500).json({
            message: e.message || 'Failed to create LiveKit token.'
        });
    } finally {
        if (connection) connection.release();
    }
});



app.post('/api/twilio/video-token/:callId', authenticateToken, async (req, res) => {
    let connection;

    try {
        if (
            !process.env.TWILIO_ACCOUNT_SID ||
            !process.env.TWILIO_API_KEY_SID ||
            !process.env.TWILIO_API_KEY_SECRET
        ) {
            return res.status(500).json({ message: 'Twilio Video is not configured.' });
        }

        connection = await pool.getConnection();

        const routeId = String(req.params.callId || '').trim();

        const [rows] = await connection.execute(
            `
            SELECT *
            FROM calls
            WHERE CAST(id AS CHAR) = ? OR CAST(public_call_id AS CHAR) = ?
            LIMIT 1
            `,
            [routeId, routeId]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'Call not found.' });
        }

        const call = rows[0];
        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();

        const isClient =
            role === 'client' &&
            String(call.client_id || '').trim() === userId;

        const isInterpreter =
            role === 'interpreter' &&
            String(call.interpreter_id || '').trim() === userId;

        if (!isClient && !isInterpreter) {
            return res.status(403).json({ message: 'You are not allowed to join this call.' });
        }

        const roomName = `call-${String(call.public_call_id || call.id).trim()}`;

        if (twilioRestClient) {
            try {
                await twilioRestClient.video.v1.rooms(roomName).fetch();
            } catch (e) {
                if (e && e.status === 404) {
                    await twilioRestClient.video.v1.rooms.create({
                        uniqueName: roomName,
                        type: 'group'
                    });
                } else {
                    throw e;
                }
            }
        }

        const identity = `${role}-${userId}-call-${String(call.id).trim()}`;

        const token = new AccessToken(
            process.env.TWILIO_ACCOUNT_SID,
            process.env.TWILIO_API_KEY_SID,
            process.env.TWILIO_API_KEY_SECRET,
            {
                identity,
                ttl: 60 * 60 * 4
            }
        );

        token.addGrant(new VideoGrant({ room: roomName }));

        return res.json({
            token: token.toJwt(),
            roomName,
            identity
        });
    } catch (e) {
        console.error('Twilio token error:', e);
        return res.status(500).json({
            message: e.message || 'Failed to create Twilio Video token.'
        });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/calls', authenticateToken, requireRoles('client'), async (req, res) => {
    let connection;

    try {
        const {
            language,
            type,
            serviceCategory,
            languagePair,
            userTimezone,
            clientName,
            dialOutNeeded,
            location
        } = req.body || {};

        const normalizedLanguage = String(language || '').trim();
        const normalizedType = normalizeCallType(type);
        const normalizedCategory = normalizeServiceCategory(serviceCategory, normalizedLanguage);
        const clientId = String(req.user.id || '').trim();

        if (!normalizedLanguage || !normalizedType) {
            return res.status(400).json({
                message: 'Missing required fields: language, type'
            });
        }

        const cleanLocation = sanitizeIncomingLocation(location);

        connection = await pool.getConnection();

        const publicCallId = await generateUniquePublicCallId(connection);

        const [result] = await connection.execute(
            `INSERT INTO calls (
                public_call_id,
                client_id,
                language,
                language_pair,
                service_category,
                user_timezone,
                status,
                type,
                client_name,
                dial_out_needed,
                location,
                created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
            [
                publicCallId,
                clientId,
                normalizedLanguage,
                languagePair || null,
                normalizedCategory,
                userTimezone || null,
                'ringing',
                normalizedType,
                clientName || null,
                dialOutNeeded ? 1 : 0,
                cleanLocation ? JSON.stringify(cleanLocation) : null
            ]
        );

        return res.json({
            success: true,
            callId: result.insertId,
            publicCallId
        });
    } catch (e) {
        console.error('Create call error:', e);
        return res.status(500).json({ message: e.message || 'Failed to create call.' });
    } finally {
        if (connection) connection.release();
    }
});

app.get('/api/calls/ringing', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();

        if (role === 'interpreter') {
            const interpreter = await getInterpreterRecord(connection, userId);
            if (!interpreter) return res.json([]);

            const isOnline = Number(interpreter.is_online || 0) === 1;
            if (!isOnline) return res.json([]);

            await connection.execute(
                `UPDATE calls
                 SET status = 'missed'
                 WHERE LOWER(TRIM(COALESCE(status, ''))) = 'ringing'
                   AND (interpreter_id IS NULL OR interpreter_id = '' OR interpreter_id = '0')
                   AND created_at < (NOW() - INTERVAL 2 MINUTE)`
            );

            const langs = await getInterpreterLanguageSet(connection, interpreter.id);
            if (!langs.length) return res.json([]);

            const placeholders = langs.map(() => '?').join(',');

           const [rows] = await connection.execute(
    `SELECT
        c.*,
        COALESCE(c.client_name, cl.name, 'Incoming Client') AS clientName,
        cl.photoURL AS clientPhotoURL
     FROM calls c
     LEFT JOIN clients cl
       ON CAST(c.client_id AS CHAR) = CAST(cl.id AS CHAR)
       OR CAST(c.client_id AS CHAR) = CAST(cl.clientId AS CHAR)
     WHERE LOWER(TRIM(COALESCE(c.status, ''))) = 'ringing'
       AND (c.interpreter_id IS NULL OR c.interpreter_id = '' OR c.interpreter_id = '0')
       AND LOWER(TRIM(COALESCE(c.language, ''))) IN (${placeholders})
       AND c.created_at >= (NOW() - INTERVAL 2 MINUTE)
       AND (
            c.transfer_to IS NULL
            OR c.transfer_to = ''
            OR CAST(c.transfer_to AS CHAR) = ?
       )
       AND (
            c.rejected_by IS NULL
            OR c.rejected_by = ''
            OR CAST(c.rejected_by AS CHAR) <> ?
       )
     ORDER BY c.created_at ASC`,
    [...langs, String(interpreter.id), String(interpreter.id)]
);

const permissions = normalizePermissions(interpreter.permissions);

const allowedRows = rows.filter(row => {
    const effectiveCategory = normalizeServiceCategory(row.service_category, row.language);
    const normalizedType = normalizeCallType(row.type);

    const hasCallPermission = interpreterHasCallPermission(
        interpreter,
        normalizedType,
        effectiveCategory
    );

    if (!hasCallPermission) {
        return false;
    }

    const assignedInterpreterId = String(row.interpreter_id || '').trim();
    if (assignedInterpreterId && assignedInterpreterId !== '0' && assignedInterpreterId !== String(interpreter.id)) {
        return false;
    }

    return true;
});

const normalizedRows = allowedRows.map(row => ({
    ...row,
    
}));

return res.json(normalizedRows);


return res.json(normalizedRows);

        }

        if (role === 'client') {
            const [rows] = await connection.execute(
    `SELECT
        c.*,
        COALESCE(c.client_name, cl.name, 'Incoming Client') AS clientName,
        cl.photoURL AS clientPhotoURL,
        i.name AS interpreterName
     FROM calls c
     LEFT JOIN clients cl
       ON CAST(c.client_id AS CHAR) = CAST(cl.id AS CHAR)
       OR CAST(c.client_id AS CHAR) = CAST(cl.clientId AS CHAR)
     LEFT JOIN interpreters i
       ON CAST(c.interpreter_id AS CHAR) = CAST(i.id AS CHAR)
       OR CAST(c.interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
     WHERE CAST(c.client_id AS CHAR) = ?
       AND LOWER(TRIM(COALESCE(c.status, ''))) IN ('ringing', 'active', 'cancelled', 'completed', 'rejected')
     ORDER BY c.created_at DESC`,
    [userId]
);

            return res.json(rows);
        }

        if (isManagerRole(role)) {
            const [rows] = await connection.execute(
                `SELECT * FROM calls
                 WHERE LOWER(TRIM(COALESCE(status, ''))) = 'ringing'
                 ORDER BY created_at ASC`
            );


     const normalizedRows = rows.map(row => ({
    ...row,
    
}));


    return res.json(normalizedRows);
        }



        return res.status(403).json({ message: 'Forbidden' });
    } catch (e) {
        console.error('Ringing calls error:', e);
        return res.status(500).json({ message: e.message || 'Failed to fetch ringing calls.' });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/calls/test', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        const {
            interpreterId,
            interpreterPublicId,
            type,
            language,
            offer
        } = req.body || {};

        const dbId = String(interpreterId || '').trim();
        const publicId = String(interpreterPublicId || '').trim();
        const selectedLanguage = String(language || '').trim();

        if (!dbId && !publicId) {
            return res.status(400).json({ message: 'Interpreter identifier is required.' });
        }

        if (!selectedLanguage) {
            return res.status(400).json({
                success: false,
                message: 'Language is required for test call.'
            });
        }

        if (!offer) {
            return res.status(400).json({
                success: false,
                message: 'Offer is required for test call.'
            });
        }

        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT id, interpreterId, name, is_online
             FROM interpreters
             WHERE id = ? OR interpreterId = ? OR interpreterId = ? OR id = ?
             LIMIT 1`,
            [dbId, dbId, publicId, publicId]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'Interpreter not found.' });
        }

        const interpreter = rows[0];

        if (Number(interpreter.is_online || 0) !== 1) {
            return res.status(400).json({ message: 'Interpreter is offline.' });
        }

        const publicCallId = await generateUniquePublicCallId(connection);
        const normalizedType = normalizeCallType(type);

        const [result] = await connection.execute(
            `INSERT INTO calls (
                public_call_id,
                client_id,
                interpreter_id,
                language,
                service_category,
                user_timezone,
                status,
                type,
                client_name,
                transfer_to,
                offer,
                created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
            [
                publicCallId,
                String(req.user.id || '').trim(),
                null,
                selectedLanguage,
                'Manager Test Call',
                'UTC',
                'ringing',
                normalizedType,
                'Manager Test Call',
                String(interpreter.id),
                JSON.stringify(offer)
            ]
        );

        return res.json({
            success: true,
            callId: result.insertId,
            publicCallId,
            interpreterId: interpreter.id,
            interpreterPublicId: interpreter.interpreterId || null
        });
    } catch (e) {
        console.error('Create test call error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to create test call.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/calls/stats/today', authenticateToken, async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute(
            "SELECT COUNT(*) as count FROM calls WHERE created_at >= CURDATE()"
        );
        connection.release();
        res.json(rows[0]);
    } catch (e) {
        res.json({ count: 0 });
    }
});

app.get('/api/calls/active', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(`
            SELECT
                c.id,
                c.public_call_id,
                c.language,
                c.type,
                c.service_category,
                c.status,
                c.client_name,
                c.location,
                cl.name AS client_db_name,
                i.name AS interpreter_name,
                c.created_at,
                c.start_time
            FROM calls c
            LEFT JOIN clients cl
                ON CAST(c.client_id AS CHAR) = CAST(cl.id AS CHAR)
                OR CAST(c.client_id AS CHAR) = CAST(cl.clientId AS CHAR)
            LEFT JOIN interpreters i
                ON CAST(c.interpreter_id AS CHAR) = CAST(i.id AS CHAR)
                OR CAST(c.interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
            WHERE LOWER(TRIM(COALESCE(c.status, ''))) IN ('active', 'connected')
            ORDER BY
                CASE
                    WHEN c.start_time IS NOT NULL THEN c.start_time
                    ELSE UNIX_TIMESTAMP(c.created_at) * 1000
                END DESC
        `);

        const normalized = (Array.isArray(rows) ? rows : []).map(row => {
    let parsedLocation = null;

    if (row.location) {
        try {
            parsedLocation = typeof row.location === 'string'
                ? JSON.parse(row.location)
                : row.location;
        } catch {
            parsedLocation = null;
        }
    }

    let clientLocation = null;
    let interpreterLocation = null;

    if (parsedLocation) {
        // old format: { lat, lng }
        if (
            Number.isFinite(Number(parsedLocation.lat)) &&
            Number.isFinite(Number(parsedLocation.lng))
        ) {
            clientLocation = {
                lat: Number(parsedLocation.lat),
                lng: Number(parsedLocation.lng)
            };
        }

        // new format: { client: {...}, interpreter: {...} }
        if (
            parsedLocation.client &&
            Number.isFinite(Number(parsedLocation.client.lat)) &&
            Number.isFinite(Number(parsedLocation.client.lng))
        ) {
            clientLocation = {
                lat: Number(parsedLocation.client.lat),
                lng: Number(parsedLocation.client.lng)
            };
        }

        if (
            parsedLocation.interpreter &&
            Number.isFinite(Number(parsedLocation.interpreter.lat)) &&
            Number.isFinite(Number(parsedLocation.interpreter.lng))
        ) {
            interpreterLocation = {
                lat: Number(parsedLocation.interpreter.lat),
                lng: Number(parsedLocation.interpreter.lng)
            };
        }
    }

    return {
        id: row.id,
        public_call_id: row.public_call_id || '',
        callId: row.public_call_id || row.id,
        language: row.language || '-',
        type: row.type || 'OPI',
        service_category: row.service_category || '-',
        category: row.service_category || '-',
        status: row.status || 'active',
        interpreterName: row.interpreter_name || 'Pending',
        clientName: row.client_name || row.client_db_name || 'Unknown Client',
        location: {
            client: clientLocation,
            interpreter: interpreterLocation
        }
    };
});

        return res.json(normalized);
    } catch (error) {
        console.error('Fetch active calls error:', error);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to fetch active calls.'
        });
    } finally {
        if (connection) connection.release();
    }
});



app.get('/api/calls/stats/today', authenticateToken, async (req, res) => {
    // Get daily call stats
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute("SELECT COUNT(*) as count FROM calls WHERE created_at >= CURDATE()");
        connection.release();
        res.json(rows[0]);
    } catch (e) { res.json({ count: 0 }); }
});

app.get('/api/calls/:id', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const call = await fetchCallById(connection, req.params.id);

        if (!call) {
            return res.status(404).json({ message: 'Call not found' });
        }

        call.clientPhotoURL = toPublicFileUrl(req, call.clientPhotoURL);

        return res.json(call);
    } catch (e) {
        console.error('Get call error:', e);
        return res.status(500).json({ message: e.message || 'Failed to fetch call.' });
    } finally {
        if (connection) connection.release();
    }
});

app.patch('/api/calls/:id', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();

        const {
            status,
            interpreterId,
            interpreterPublicId,
            startTime,
            rejectedBy,
            transferTo,
            transferFrom,
            transferTime
        } = req.body || {};

        const nextStatus = String(status || '').trim().toLowerCase();
        const routeId = String(req.params.id || '').trim();

        const [callRows] = await connection.execute(
            `SELECT *
             FROM calls
             WHERE id = ? OR public_call_id = ?
             LIMIT 1`,
            [routeId, routeId]
        );

        if (!callRows.length) {
            return res.status(404).json({ message: 'Call not found.' });
        }

        const existing = callRows[0];
        const realCallId = String(existing.id || '').trim();

        if (nextStatus === 'active') {
            if (role !== 'interpreter') {
                return res.status(403).json({ message: 'Only interpreters can accept calls.' });
            }

            const expectedCurrentStatus = String(
                req.body?.expectedCurrentStatus || 'ringing'
            ).trim().toLowerCase();

            const interpreterLookupId =
                String(interpreterId || '').trim() ||
                String(interpreterPublicId || '').trim() ||
                userId;

            const interpreter = await getInterpreterRecord(connection, interpreterLookupId);

            if (!interpreter) {
                return res.status(404).json({ message: 'Interpreter not found.' });
            }

            if (Number(interpreter.is_online || 0) !== 1) {
                return res.status(400).json({ message: 'Interpreter must be online to accept call.' });
            }

            const langs = await getInterpreterLanguageSet(connection, interpreter.id);
            const callLang = normalizeLanguage(existing.language);

            if (!langs.includes(callLang)) {
                return res.status(400).json({ message: 'Interpreter language does not match this call.' });
            }

            const interpreterDbId = String(interpreter.id || '').trim();
            const interpreterPublicIdValue = String(interpreter.interpreterId || '').trim();

            const requesterMatchesInterpreter =
                userId === interpreterDbId ||
                userId === interpreterPublicIdValue;

            if (!requesterMatchesInterpreter) {
                return res.status(403).json({ message: 'Authenticated interpreter does not match accepted interpreter.' });
            }

            const [claimResult] = await connection.execute(
                `UPDATE calls
                 SET status = 'active',
                     interpreter_id = ?,
                     start_time = ?,
                     rejected_by = NULL,
                     answer = NULL,
                     end_time = NULL,
                     duration_seconds = NULL,
                     transfer_to = NULL,
                     transfer_from = NULL,
                     transfer_time = NULL
                 WHERE id = ?
                   AND LOWER(TRIM(COALESCE(status, ''))) = ?
                   AND (
                        transfer_to IS NULL
                        OR TRIM(CAST(transfer_to AS CHAR)) = ''
                        OR TRIM(CAST(transfer_to AS CHAR)) = '0'
                        OR TRIM(CAST(transfer_to AS CHAR)) = ?
                        OR TRIM(CAST(transfer_to AS CHAR)) = ?
                   )`,
                [
                    interpreterDbId,
                    Number(startTime || Date.now()),
                    realCallId,
                    expectedCurrentStatus,
                    interpreterDbId,
                    interpreterPublicIdValue
                ]
            );

            if (claimResult.affectedRows === 0) {
                const fresh = await fetchCallById(connection, realCallId);
                const freshStatus = String(fresh?.status || '').trim().toLowerCase();
                const freshInterpreterId = String(fresh?.interpreter_id || '').trim();
                const freshTransferTo = String(fresh?.transfer_to || '').trim();

                if (freshStatus && freshStatus !== expectedCurrentStatus) {
                    return res.status(409).json({
                        message: `Call is no longer ${expectedCurrentStatus}. Current status: ${freshStatus || 'unknown'}.`,
                        call: fresh || null
                    });
                }

                if (
                    freshInterpreterId &&
                    freshInterpreterId !== interpreterDbId &&
                    freshInterpreterId !== interpreterPublicIdValue
                ) {
                    return res.status(409).json({
                        message: 'This call was already accepted by another interpreter.',
                        call: fresh || null
                    });
                }

                if (
                    freshTransferTo &&
                    freshTransferTo !== '0' &&
                    freshTransferTo !== interpreterDbId &&
                    freshTransferTo !== interpreterPublicIdValue
                ) {
                    return res.status(409).json({
                        message: 'This transferred call is assigned to another interpreter.',
                        call: fresh || null
                    });
                }

                return res.status(409).json({
                    message: 'Failed to claim call.',
                    call: fresh || null
                });
            }

            const updated = await fetchCallById(connection, realCallId);

            return res.json({
                success: true,
                message: 'Call accepted successfully.',
                call: updated || null,
                interpreterId: interpreterDbId,
                interpreterPublicId: interpreterPublicIdValue
            });
        }

        if (nextStatus === 'rejected') {
            if (role !== 'interpreter') {
                return res.status(403).json({ message: 'Only interpreters can reject calls.' });
            }

            const callInterpreterId = String(existing.interpreter_id || '').trim();
            const allowedReject =
                !callInterpreterId ||
                callInterpreterId === '0' ||
                callInterpreterId === userId;

            if (!allowedReject) {
                const interpreter = await getInterpreterRecord(connection, userId).catch(() => null);
                const interpreterDbId = String(interpreter?.id || '').trim();
                const interpreterPublicIdValue = String(interpreter?.interpreterId || '').trim();

                if (
                    callInterpreterId !== interpreterDbId &&
                    callInterpreterId !== interpreterPublicIdValue
                ) {
                    return res.status(403).json({ message: 'Call not found or not assigned to this interpreter.' });
                }
            }

            await connection.execute(
                `UPDATE calls
                 SET status = 'rejected',
                     rejected_by = ?
                 WHERE id = ?`,
                [String(rejectedBy || userId || '').trim(), realCallId]
            );

            const updated = await fetchCallById(connection, realCallId);

            return res.json({
                success: true,
                message: 'Call rejected successfully.',
                call: updated || null
            });
        }

        if (nextStatus === 'cancelled') {
            if (role !== 'client') {
                return res.status(403).json({ message: 'Only clients can cancel calls.' });
            }

            if (String(existing.client_id || '').trim() !== userId) {
                return res.status(403).json({ message: 'Call not found or not owned by this client.' });
            }

            await connection.execute(
                `UPDATE calls
                 SET status = 'cancelled'
                 WHERE id = ?`,
                [realCallId]
            );

            const updated = await fetchCallById(connection, realCallId);

            return res.json({
                success: true,
                message: 'Call cancelled successfully.',
                call: updated || null
            });
        }

        if (nextStatus === 'ringing' && isManagerRole(role)) {
            await connection.execute(
                `UPDATE calls
                 SET status = 'ringing',
                     transfer_to = ?,
                     transfer_from = ?,
                     transfer_time = ?,
                     interpreter_id = NULL,
                     answer = NULL
                 WHERE id = ?`,
                [
                    transferTo ? String(transferTo).trim() : null,
                    transferFrom ? String(transferFrom).trim() : null,
                    Number(transferTime || Date.now()),
                    realCallId
                ]
            );

            const updated = await fetchCallById(connection, realCallId);

            return res.json({
                success: true,
                message: 'Call transferred back to ringing successfully.',
                call: updated || null
            });
        }

        return res.status(400).json({ message: 'Unsupported call status update.' });
    } catch (e) {
        console.error('Update call error:', e);
        return res.status(500).json({ message: e.message || 'Failed to update call.' });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/calls/:id/offer', authenticateToken, async (req, res) => {
    const { offer } = req.body || {};
    let connection;

    try {
        connection = await pool.getConnection();

        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();
        const routeId = String(req.params.id || '').trim();

        if (!offer || typeof offer !== 'object' || !offer.sdp || !offer.type) {
            return res.status(400).json({ message: 'A valid WebRTC offer is required.' });
        }

        const [callRows] = await connection.execute(
            `SELECT c.id, c.public_call_id, c.status, c.interpreter_id, c.client_id, c.appointment_id
             FROM calls c
             WHERE c.id = ? OR c.public_call_id = ?
             LIMIT 1`,
            [routeId, routeId]
        );

        if (!callRows.length) {
            return res.status(404).json({ message: 'Call not found.' });
        }

        const call = callRows[0];
        const realCallId = String(call.id || '').trim();
        const status = String(call.status || '').trim().toLowerCase();

        const allowedStatuses = ['ringing', 'pending', 'waiting', 'active', 'connected'];

        let canUseCall = false;

        // Client can send offer
        if (
            role === 'client' &&
            String(call.client_id || '').trim() === userId &&
            allowedStatuses.includes(status)
        ) {
            canUseCall = true;
        }

        // Interpreter can send offer
        if (
            role === 'interpreter' &&
            String(call.interpreter_id || '').trim() === userId &&
            allowedStatuses.includes(status)
        ) {
            canUseCall = true;
        }

        // Manager test-call compatibility
        if (
            isManagerRole(role) &&
            String(call.client_id || '').trim() === userId &&
            allowedStatuses.includes(status)
        ) {
            canUseCall = true;
        }

        if (!canUseCall) {
            return res.status(403).json({
                message: 'Call not found or not assigned to this user.'
            });
        }

        await connection.execute(
            `UPDATE calls
             SET offer = ?,
                 answer = NULL,
                 status = CASE
                     WHEN LOWER(TRIM(COALESCE(status, ''))) IN ('ringing', 'pending', 'waiting')
                     THEN 'active'
                     ELSE status
                 END
             WHERE id = ?`,
            [JSON.stringify(offer), realCallId]
        );

        return res.json({ success: true });
    } catch (e) {
        console.error('Save offer error:', e);
        return res.status(500).json({ message: e.message || 'Failed to save offer.' });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/calls/:id/answer', authenticateToken, async (req, res) => {
    const { answer } = req.body || {};
    let connection;

    try {
        connection = await pool.getConnection();

        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();
        const routeId = String(req.params.id || '').trim();

        if (!answer || typeof answer !== 'object' || !answer.sdp || !answer.type) {
            return res.status(400).json({ message: 'A valid WebRTC answer is required.' });
        }

        const [callRows] = await connection.execute(
            `SELECT id, public_call_id, status, client_id, interpreter_id, appointment_id
             FROM calls
             WHERE id = ? OR public_call_id = ?
             LIMIT 1`,
            [routeId, routeId]
        );

        if (!callRows.length) {
            return res.status(404).json({ message: 'Call not found.' });
        }

        const call = callRows[0];
        const realCallId = String(call.id || '').trim();
        const status = String(call.status || '').trim().toLowerCase();
        const allowedStatuses = ['ringing', 'pending', 'waiting', 'active', 'connected'];

        let canUseCall = false;

        if (role === 'interpreter' && allowedStatuses.includes(status)) {
            const callInterpreterId = String(call.interpreter_id || '').trim();

            if (callInterpreterId === userId) {
                canUseCall = true;
            } else {
                const interpreter = await getInterpreterRecord(connection, userId).catch(() => null);
                const interpreterDbId = String(interpreter?.id || '').trim();
                const interpreterPublicId = String(interpreter?.interpreterId || '').trim();

                if (
                    callInterpreterId &&
                    (
                        callInterpreterId === interpreterDbId ||
                        callInterpreterId === interpreterPublicId
                    )
                ) {
                    canUseCall = true;
                }
            }
        }

        if (
            role === 'client' &&
            String(call.client_id || '').trim() === userId &&
            allowedStatuses.includes(status)
        ) {
            canUseCall = true;
        }

        if (
            isManagerRole(role) &&
            String(call.client_id || '').trim() === userId &&
            allowedStatuses.includes(status)
        ) {
            canUseCall = true;
        }

        if (!canUseCall) {
            return res.status(403).json({
                message: 'Call not found or not assigned to this user.'
            });
        }

        await connection.execute(
            `UPDATE calls
             SET answer = ?,
                 status = CASE
                     WHEN LOWER(TRIM(COALESCE(status, ''))) IN ('ringing', 'pending', 'waiting', 'active')
                     THEN 'active'
                     ELSE status
                 END
             WHERE id = ?`,
            [JSON.stringify(answer), realCallId]
        );

        return res.json({ success: true });
    } catch (e) {
        console.error('Save answer error:', e);
        return res.status(500).json({ message: e.message || 'Failed to save answer.' });
    } finally {
        if (connection) connection.release();
    }
});


app.patch('/api/calls/:id/location', authenticateToken, async (req, res) => {
    let connection;

    try {
        const role = normalizeRole(req.user?.role);
        const userId = String(req.user?.id || '').trim();
        const routeId = String(req.params.id || '').trim();
        const { location } = req.body || {};

        const lat = Number(location?.lat);
        const lng = Number(location?.lng);

        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            return res.status(400).json({
                success: false,
                message: 'Valid latitude and longitude are required.'
            });
        }

        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT id, client_id, interpreter_id, location
             FROM calls
             WHERE id = ? OR public_call_id = ?
             LIMIT 1`,
            [routeId, routeId]
        );

        if (!rows.length) {
            return res.status(404).json({
                success: false,
                message: 'Call not found.'
            });
        }

        const call = rows[0];
        const callInterpreterId = String(call.interpreter_id || '').trim();

        let allowed = false;

        if (role === 'interpreter') {
            if (callInterpreterId === userId) {
                allowed = true;
            } else {
                const interpreter = await getInterpreterRecord(connection, userId).catch(() => null);
                const interpreterDbId = String(interpreter?.id || '').trim();
                const interpreterPublicId = String(interpreter?.interpreterId || '').trim();

                if (
                    callInterpreterId &&
                    (
                        callInterpreterId === interpreterDbId ||
                        callInterpreterId === interpreterPublicId
                    )
                ) {
                    allowed = true;
                }
            }
        }

        if (!allowed) {
            return res.status(403).json({
                success: false,
                message: 'Only the assigned interpreter can update interpreter location.'
            });
        }

        let storedLocation = {};
        try {
            storedLocation = call.location
                ? (typeof call.location === 'string' ? JSON.parse(call.location) : call.location)
                : {};
        } catch {
            storedLocation = {};
        }

        if (
            Number.isFinite(Number(storedLocation?.lat)) &&
            Number.isFinite(Number(storedLocation?.lng)) &&
            !storedLocation.client
        ) {
            storedLocation = {
                client: {
                    lat: Number(storedLocation.lat),
                    lng: Number(storedLocation.lng)
                }
            };
        }

        storedLocation.interpreter = {
            lat,
            lng,
            updatedAt: Date.now()
        };

        await connection.execute(
            `UPDATE calls
             SET location = ?
             WHERE id = ?`,
            [JSON.stringify(storedLocation), call.id]
        );

        return res.json({
            success: true,
            location: storedLocation
        });
    } catch (e) {
        console.error('Update interpreter location error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to update interpreter location.'
        });
    } finally {
        if (connection) connection.release();
    }
});



// --- 3. Interpreter History Routes ---
app.get('/api/interpreters/:id/history', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce']), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [interpRows] = await connection.execute(
    `SELECT id, interpreterId, pay_rate_minute, pay_rate_hour
     FROM interpreters
     WHERE id = ? OR interpreterId = ?
     LIMIT 1`,
    [req.params.id, req.params.id]
);

        if (interpRows.length === 0) {
            return res.status(404).json({ message: 'Interpreter not found' });
        }

        const interpreterDbId = String(interpRows[0].id || '').trim();
        const interpreterPublicId = String(interpRows[0].interpreterId || '').trim();

        const [rows] = await connection.execute(`
            SELECT 
                c.id,
                c.public_call_id,
                c.client_id,
                c.interpreter_id,
                c.language,
                c.language_pair,
                c.service_category,
                c.type,
                c.status,
                c.created_at,
                c.start_time,
                c.end_time,
                c.duration_seconds,
                c.queue_seconds,
                c.hold_seconds,
                c.conference_seconds,
                c.client_rating,
                c.comments,
                c.user_timezone,
                cl.name AS client_name,
                cl.clientId AS client_public_id
            FROM calls c
            LEFT JOIN clients cl
                ON CAST(c.client_id AS CHAR) = CAST(cl.id AS CHAR)
                OR CAST(c.client_id AS CHAR) = CAST(cl.clientId AS CHAR)
            WHERE (
        CAST(c.interpreter_id AS CHAR) = ?
        OR CAST(c.interpreter_id AS CHAR) = ?
      )
  AND c.appointment_id IS NULL
            ORDER BY c.created_at DESC
        `, [interpreterDbId, interpreterPublicId]);

        const formattedRows = rows.map(row => {
    const timezone = row.user_timezone || 'UTC';

    const createdMs = toMillis(row.created_at);
    const startMs = toMillis(row.start_time);
    const endMs = toMillis(row.end_time);
    const bestDateMs = createdMs || startMs || endMs || 0;

    const durationSeconds =
        Number(row.duration_seconds) > 0
            ? Number(row.duration_seconds)
            : (startMs && endMs ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0);

    const isManagerTestCall =
        String(row.service_category || '').trim().toLowerCase() === 'manager test call';

    let payAmount = 0;

    if (!isManagerTestCall && String(row.status || '').trim().toLowerCase() === 'completed') {
        const minuteRate = Number(interpRows[0].pay_rate_minute || 0);
        const hourRate = Number(interpRows[0].pay_rate_hour || 0);

        if (minuteRate > 0) {
            const minutes = durationSeconds / 60;
            payAmount = minutes * minuteRate;
        } else if (hourRate > 0) {
            const hours = durationSeconds / 3600;
            payAmount = hours * hourRate;
        }
    }

    return {
        id: String(row.id || ''),
        callId: String(row.public_call_id || row.id || ''),
        timestamp: bestDateMs,
        date: bestDateMs ? formatDateTimeForTimezone(bestDateMs, timezone) : '-',
        duration: formatSecondsToHHMMSS(durationSeconds),
        status: row.status || 'unknown',
        requestor: row.client_name || 'Unknown Client',
        clientId: row.client_id || null,
        clientPublicId: row.client_public_id || null,
        rating: Number(row.client_rating || 0),
        service: row.service_category || 'Unspecified',
        language: row.language_pair || row.language || '-',
        type: row.type || '-',
        queueHold: formatSecondsToHHMMSS((Number(row.queue_seconds) || 0) + (Number(row.hold_seconds) || 0)),
        conf: formatSecondsToHHMMSS(Number(row.conference_seconds) || 0),
        pay: `$${payAmount.toFixed(2)}`,
        ratings: row.comments ? safeParseJSON(row.comments) : null
    };
});

        res.json(formattedRows);
    } catch (e) {
        console.error('History fetch error:', e);
        res.status(500).json([]);
    } finally {
        if (connection) connection.release();
    }
});

function safeParseJSON(value) {
    try {
        return typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
        return null;
    }
}

app.post('/api/managers/:id/photo', authenticateToken, async (req, res) => {
    uploadProfilePhoto.single('photo')(req, res, async (err) => {
        let connection;

        try {
            if (err) {
                return res.status(400).json({
                    success: false,
                    message: err.message || 'Failed to upload profile photo.'
                });
            }

            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'No photo uploaded.'
                });
            }

            connection = await pool.getConnection();

            const [managerRows] = await connection.execute(
                `SELECT id, managerId
                 FROM managers
                 WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
                 LIMIT 1`,
                [String(req.params.id).trim(), String(req.params.id).trim()]
            );

            if (!managerRows.length) {
                return res.status(404).json({
                    success: false,
                    message: 'Manager not found.'
                });
            }

            const manager = managerRows[0];
            const requesterId = String(req.user?.id || '').trim();
            const requesterRole = String(req.user?.role || '').trim().toLowerCase();

            if (requesterRole !== 'super_admin' && requesterId !== String(manager.id).trim()) {
                return res.status(403).json({
                    success: false,
                    message: 'Forbidden'
                });
            }

            const filePath = String(req.file.path || '').replace(/\\/g, '/');

            await connection.execute(
                `UPDATE managers
                 SET photoURL = ?
                 WHERE id = ?`,
                [filePath, manager.id]
            );

                        return res.json({
                success: true,
                storedPath: normalizeStoredFilePath(filePath),
                photoURL: toPublicFileUrl(req, filePath)
            });
        } catch (e) {
            console.error('Manager profile photo upload error:', e);
            return res.status(500).json({
                success: false,
                message: e.message || 'Failed to upload manager profile photo.'
            });
        } finally {
            if (connection) connection.release();
        }
    });
});

app.post('/api/interpreters/:id/photo', authenticateToken, requireSelfOrRoles(['interpreter', 'manager', 'super_admin']), (req, res) => {
    uploadProfilePhoto.single('photo')(req, res, async (err) => {
        let connection;

        try {
            if (err) {
                return res.status(400).json({
                    success: false,
                    message: err.message || 'Failed to upload profile photo.'
                });
            }

            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'No photo uploaded.'
                });
            }

            const filePath = req.file.path.replace(/\\/g, "/");

            connection = await pool.getConnection();

            const [result] = await connection.execute(
                'UPDATE interpreters SET photoURL = ? WHERE id = ? OR interpreterId = ?',
                [filePath, req.params.id, req.params.id]
            );

            if (result.affectedRows === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Interpreter not found.'
                });
            }

            return res.json({
                success: true,
                photoURL: toPublicFileUrl(req, filePath)
            });
        } catch (e) {
            console.error('Profile photo upload error:', e);
            return res.status(500).json({
                success: false,
                message: e.message || 'Failed to upload profile photo.'
            });
        } finally {
            if (connection) connection.release();
        }
    });
});


app.post('/api/clients/:id/photo', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), (req, res) => {
    uploadProfilePhoto.single('photo')(req, res, async (err) => {
        let connection;

        try {
            if (err) {
                return res.status(400).json({
                    success: false,
                    message: err.message || 'Failed to upload profile photo.'
                });
            }

            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'No photo uploaded.'
                });
            }

            const filePath = req.file.path.replace(/\\/g, '/');

            connection = await pool.getConnection();

            const [result] = await connection.execute(
                'UPDATE clients SET photoURL = ? WHERE id = ? OR clientId = ?',
                [filePath, req.params.id, req.params.id]
            );

            if (result.affectedRows === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Client not found.'
                });
            }

            return res.json({
                success: true,
                photoURL: toPublicFileUrl(req, filePath)
            });
        } catch (e) {
            console.error('Client profile photo upload error:', e);
            return res.status(500).json({
                success: false,
                message: e.message || 'Failed to upload profile photo.'
            });
        } finally {
            if (connection) connection.release();
        }
    });
});

// Managers: Toggle Status (Disable/Enable)


app.patch('/api/managers/:id/status', authenticateToken, authorizeRole(['super_admin']), async (req, res) => {
    const { id } = req.params;
    const { isDisabled } = req.body; // Expecting { isDisabled: true } or { isDisabled: false }

    if (typeof isDisabled !== 'boolean') {
        return res.status(400).json({ message: 'Invalid status provided.' });
    }

    try {
        const connection = await pool.getConnection();
        // Prevent a user from disabling their own account
        if (req.user.id == id) {
            connection.release();
            return res.status(403).json({ message: "You cannot disable your own account." });
        }
        
        const [result] = await connection.execute('UPDATE managers SET is_disabled = ? WHERE id = ?', [isDisabled ? 1 : 0, id]);
        connection.release();

        if (result.affectedRows > 0) {
            res.json({ success: true, message: `Manager status updated.` });
        } else {
            res.status(404).json({ message: 'Manager not found.' });
        }
    } catch (e) { res.status(500).send(e.message); }
});


// --- 4. Interpreter Languages Routes ---
app.get('/api/interpreters/:id/languages', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute("SELECT * FROM interpreter_languages WHERE interpreter_id = ?", [req.params.id]);
        connection.release();
        res.json(rows);
    } catch (e) { res.json([]); }
});

app.post('/api/interpreters/:id/languages', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    const { lang1, lang2, types, exp } = req.body;
    try {
        const connection = await pool.getConnection();
        await connection.execute('INSERT INTO interpreter_languages (interpreter_id, lang1, lang2, types, exp) VALUES (?, ?, ?, ?, ?)', [req.params.id, lang1, lang2, types, exp]);
        
        // Also update the main interpreter record's languages JSON array for search
        // This is a simplification; ideally, we'd fetch all languages and update the JSON
        await connection.execute(`UPDATE interpreters SET languages = JSON_ARRAY_APPEND(COALESCE(languages, JSON_ARRAY()), '$', ?) WHERE id = ?`, [lang2, req.params.id]);
        
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.delete('/api/interpreters/:id/languages/:docId', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('DELETE FROM interpreter_languages WHERE id = ?', [req.params.docId]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// --- 5. Interpreter Certifications Routes ---

app.post('/api/interpreters/:id/certifications', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter', 'interpreter']), (req, res) => {
    uploadCert.single('certFile')(req, res, async (err) => {
        let connection;

        try {
            if (err) {
                return res.status(400).json({
                    success: false,
                    message: err.message || 'Failed to upload certification.'
                });
            }

            const routeId = String(req.params.id || '').trim();
            const name = String(req.body?.name || '').trim();
            const description = String(req.body?.description || '').trim();

            if (!routeId) {
                return res.status(400).json({
                    success: false,
                    message: 'Interpreter ID is required.'
                });
            }

            if (!name) {
                return res.status(400).json({
                    success: false,
                    message: 'Certification name is required.'
                });
            }

            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'Certification file is required.'
                });
            }

            connection = await pool.getConnection();

            const [interpreterRows] = await connection.execute(
                `SELECT id, interpreterId
                 FROM interpreters
                 WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
                 LIMIT 1`,
                [routeId, routeId]
            );

            if (!interpreterRows.length) {
                return res.status(404).json({
                    success: false,
                    message: 'Interpreter not found.'
                });
            }

            const interpreterDbId = String(interpreterRows[0].id || '').trim();
            const filePath = String(req.file.path || '').replace(/\\/g, '/');
            const originalFileName = String(req.file.originalname || '').trim();

            const [result] = await connection.execute(
                `INSERT INTO interpreter_certifications
                 (interpreter_id, name, description, file_name, file_url, timestamp)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    interpreterDbId,
                    name,
                    description || null,
                    originalFileName,
                    filePath,
                    Date.now()
                ]
            );

            return res.status(201).json({
                success: true,
                certification: {
                    id: result.insertId,
                    interpreter_id: interpreterDbId,
                    name,
                    description,
                    file_name: originalFileName,
                    file_url: toPublicFileUrl(req, filePath),
                    timestamp: Date.now()
                }
            });
        } catch (e) {
            console.error('Certification upload error:', e);
            return res.status(500).json({
                success: false,
                message: e.message || 'Failed to upload certification.'
            });
        } finally {
            if (connection) connection.release();
        }
    });
});

app.get('/api/interpreters/:id/certifications', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter', 'interpreter']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute(
            "SELECT * FROM interpreter_certifications WHERE interpreter_id = ? ORDER BY timestamp DESC",
            [req.params.id]
        );
        const normalizedRows = rows.map(row => ({
    ...row,
    file_url: toPublicFileUrl(req, row.file_url)
}));

connection.release();
return res.json(normalizedRows);


    } catch (e) {
        console.error('Certifications fetch error:', e);
        res.json([]);
    }
});


app.get('/api/interpreters/:id/certifications', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute(
            "SELECT * FROM interpreter_certifications WHERE interpreter_id = ? ORDER BY timestamp DESC",
            [req.params.id]
        );

        const requesterRole = String(req.user?.role || '').toLowerCase();
        const isSuperAdmin = requesterRole === 'super_admin';

        const normalizedRows = rows.map(row => ({
            ...row,
            file_url: isSuperAdmin ? toPublicFileUrl(req, row.file_url) : ''
        }));

        connection.release();
        return res.json(normalizedRows);
    } catch (e) {
        console.error('Certifications fetch error:', e);
        res.json([]);
    }
});

app.delete('/api/interpreters/:id/certifications/:docId', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute(
            'DELETE FROM interpreter_certifications WHERE id = ? AND interpreter_id = ?',
            [req.params.docId, req.params.id]
        );
        connection.release();
        res.json({ success: true });
    } catch (e) {
        res.status(500).send(e.message);
    }
});

// --- 6. Manager Data Routes ---
app.get('/api/interpreters', authenticateToken, requireRoles('client', 'interpreter', 'manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    const { language, status, limit } = req.query;
    try {
        const connection = await pool.getConnection();
        let query = "SELECT * FROM interpreters";
        const params = [];
        const conditions = [];

        if (language) {
            conditions.push("JSON_SEARCH(languages, 'one', ?) IS NOT NULL");
            params.push(language);
        }
        if (status === 'online') {
            conditions.push("is_online = 1");
        }

        if (conditions.length > 0) {
            query += " WHERE " + conditions.join(" AND ");
        }

        if (limit) {
            query += " LIMIT ?";
            params.push(parseInt(limit));
        }

        const [rows] = await connection.execute(query, params);
        connection.release();

        // Map database rows to the format expected by the frontend
        const frontendInterpreters = rows.map(interpreter => {
    let parsedLanguages = [];

    if (typeof interpreter.languages === 'object' && interpreter.languages !== null) {
        parsedLanguages = interpreter.languages;
    } else if (typeof interpreter.languages === 'string') {
        try {
            parsedLanguages = JSON.parse(interpreter.languages);
        } catch (e) {
            parsedLanguages = [];
        }
    }

    let parsedLocation = null;
    const rawLocation =
    interpreter.currentLocation ??
    interpreter.location ??
    interpreter.lastLocation ??
    interpreter.coordinates ??
    null;

parsedLocation = normalizeMapLocation(rawLocation);

    if (rawLocation && typeof rawLocation === 'object') {
        parsedLocation = rawLocation;
    } else if (typeof rawLocation === 'string' && rawLocation.trim()) {
        try {
            parsedLocation = JSON.parse(rawLocation);
        } catch (e) {
            parsedLocation = null;
        }
    }

    return {
        ...interpreter,
        pay_rate_minute: interpreter.pay_rate_minute,
        pay_rate_hour: interpreter.pay_rate_hour,
        photoURL: toPublicFileUrl(req, interpreter.photoURL),
        isOnline: Number(interpreter.is_online) === 1,
        is_online: Number(interpreter.is_online) === 1,
        languagePairs: parsedLanguages,

        currentLocation: parsedLocation,
        location: parsedLocation,
        lastLocation: parsedLocation,
        coordinates: parsedLocation
    };
});


        res.json(frontendInterpreters);
    } catch (e) { 
        console.error("Error fetching interpreters:", e);
        res.status(500).json([]); 
    }
});


app.patch('/api/interpreters/:id/location', authenticateToken, async (req, res) => {
    let connection;

    try {
        const role = normalizeRole(req.user?.role);
        const requesterId = String(req.user?.id || '').trim();
        const routeId = String(req.params.id || '').trim();

        if (role !== 'interpreter' && !isManagerRole(role)) {
            return res.status(403).json({
                success: false,
                message: 'Forbidden'
            });
        }

        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT id, interpreterId
             FROM interpreters
             WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
             LIMIT 1`,
            [routeId, routeId]
        );

        if (!rows.length) {
            return res.status(404).json({
                success: false,
                message: 'Interpreter not found.'
            });
        }

        const interpreter = rows[0];
        const interpreterDbId = String(interpreter.id || '').trim();

        if (role === 'interpreter' && requesterId !== interpreterDbId) {
            return res.status(403).json({
                success: false,
                message: 'You can only update your own location.'
            });
        }

        const cleanLocation = sanitizeIncomingLocation(req.body?.location);

        if (!cleanLocation) {
            return res.status(400).json({
                success: false,
                message: 'Valid location is required.'
            });
        }

        await connection.execute(
            `UPDATE interpreters
             SET currentLocation = ?,
                 location = ?,
                 lastLocation = ?,
                 coordinates = ?,
                 lastSeen = NOW()
             WHERE id = ?`,
            [
                JSON.stringify(cleanLocation),
                JSON.stringify(cleanLocation),
                JSON.stringify(cleanLocation),
                JSON.stringify(cleanLocation),
                interpreterDbId
            ]
        );

        return res.json({
            success: true,
            currentLocation: cleanLocation
        });
    } catch (e) {
        console.error('Update interpreter location error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to update interpreter location.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/clients', authenticateToken, requireRoles('manager', 'super_admin'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(`
            SELECT *
            FROM clients
            ORDER BY name ASC
        `);

        const normalizedRows = (Array.isArray(rows) ? rows : []).map(row =>
            normalizeClientRowForResponse(req, row)
        );

        return res.json(normalizedRows);
    } catch (e) {
        console.error('Fetch clients error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to fetch clients.'
        });
    } finally {
        if (connection) connection.release();
    }
});

app.get('/api/managers', authenticateToken, requireRoles('super_admin', 'manager'), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute("SELECT * FROM managers");
        connection.release();
        res.json(rows);
    } catch (e) { res.json([]); }
});



// Reports Statistics Route
app.get('/api/reports/stats', authenticateToken, async (req, res) => {
    try {
        const connection = await pool.getConnection();

        const [calls] = await connection.execute(
            "SELECT COUNT(*) as count FROM calls WHERE created_at >= CURDATE()"
        );

        const [interpreters] = await connection.execute(
            "SELECT COUNT(*) as count FROM interpreters WHERE is_online = 1"
        );

        const [appts] = await connection.execute(
            "SELECT COUNT(*) as count FROM appointments WHERE status = 'Scheduled'"
        );

        connection.release();

        res.json({
            callsToday: calls[0].count,
            onlineInterpreters: interpreters[0].count,
            appointments: appts[0].count
        });

    } catch (error) {
        console.error("Stats error:", error);
        res.json({
            callsToday: 0,
            onlineInterpreters: 0,
            appointments: 0
        });
    }
});



// --- 17. System Logs Routes ---
// --- 17. System Logs Routes ---
async function ensureSystemLogsTable(connection) {
    await connection.execute(`
        CREATE TABLE IF NOT EXISTS system_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            admin VARCHAR(255) NULL,
            action VARCHAR(255) NULL,
            details TEXT NULL,
            level VARCHAR(50) NULL DEFAULT 'info',
            message VARCHAR(255) NULL,
            timestamp DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
}

app.post('/api/logs', authenticateToken, async (req, res) => {
    const { action, details } = req.body || {};
    let connection;

    try {
        connection = await pool.getConnection();
        await ensureSystemLogsTable(connection);

        const actorId = String(req.user?.id || '').trim();
        const actorRole = normalizeRole(req.user?.role);
        let actorName = 'System';

        if (isManagerRole(actorRole) && actorId) {
            const [managerRows] = await connection.execute(
                `
                SELECT name
                FROM managers
                WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
                LIMIT 1
                `,
                [actorId, actorId]
            );

            if (managerRows.length && String(managerRows[0].name || '').trim()) {
                actorName = String(managerRows[0].name).trim();
            }
        }

        const cleanAction = String(action || 'System action').trim() || 'System action';
        const cleanDetails = String(details || '').trim() || null;

        await connection.execute(
            `
            INSERT INTO system_logs (
                admin,
                action,
                details,
                level,
                message,
                timestamp
            ) VALUES (?, ?, ?, ?, ?, NOW())
            `,
            [
                actorName,
                cleanAction,
                cleanDetails,
                'info',
                cleanAction
            ]
        );

        res.json({ success: true });
    } catch (e) {
        console.error('Log insert error:', e);
        res.status(500).json({ message: e.message || 'Failed to save log.' });
    } finally {
        if (connection) connection.release();
    }
});

app.get('/api/logs', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();
        await ensureSystemLogsTable(connection);

        const [rows] = await connection.execute(`
            SELECT
                id,
                COALESCE(NULLIF(TRIM(admin), ''), 'System') AS admin,
                COALESCE(NULLIF(TRIM(action), ''), NULLIF(TRIM(message), ''), 'System action') AS action,
                COALESCE(NULLIF(TRIM(details), ''), '-') AS details,
                timestamp
            FROM system_logs
            ORDER BY timestamp DESC
            LIMIT 500
        `);

        res.json(Array.isArray(rows) ? rows : []);
    } catch (e) {
        console.error('Fetch logs error:', e);
        res.status(500).json({ message: e.message || 'Failed to fetch logs.' });
    } finally {
        if (connection) connection.release();
    }
});

app.delete('/api/logs', authenticateToken, requireRoles('manager', 'super_admin'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();
        await ensureSystemLogsTable(connection);

        await connection.execute(`DELETE FROM system_logs`);
        res.json({ success: true });
    } catch (e) {
        console.error('Clear logs error:', e);
        res.status(500).json({ message: e.message || 'Failed to clear logs.' });
    } finally {
        if (connection) connection.release();
    }
});



// --- 7. Notifications Route ---
app.get('/api/notifications', authenticateToken, async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute("SELECT * FROM notifications WHERE user_id = ? ORDER BY timestamp DESC", [req.user.id]);
        connection.release();
        res.json(rows);
    } catch (e) { res.json([]); }
});

app.patch('/api/notifications/:id', authenticateToken, async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE notifications SET read_status = 1 WHERE id = ?', [req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// --- 8. General Updates ---
app.put('/api/interpreters/:id', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    const {
    name,
    email,
    mobile,
    phone,
    address,
    qualifications,
    payrollEmail,
    direct_holder_name,
    direct_bank_name,
    direct_account_number,
    direct_routing_number,
    direct_account_type,
    direct_bank_address,
    wire_beneficiary_name,
    wire_beneficiary_address,
    wire_bank_name,
    wire_bank_address,
    wire_account_number,
    wire_swift,
    wire_routing_number,
    wire_intermediary_bank,
    overview,
    notes,
    photoURL
} = req.body || {};

    let connection;
    try {
        connection = await pool.getConnection();

        const [emailRows] = await connection.execute(
            'SELECT id FROM interpreters WHERE email = ? AND id <> ?',
            [email, req.params.id]
        );
        if (email && emailRows.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'This email is already being used by another interpreter.'
            });
        }

        const [mobileRows] = await connection.execute(
            'SELECT id FROM interpreters WHERE mobile = ? AND id <> ?',
            [mobile, req.params.id]
        );
        if (mobile && mobileRows.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'This mobile number is already being used by another interpreter.'
            });
        }

        const [payrollRows] = await connection.execute(
            'SELECT id FROM interpreters WHERE payrollEmail = ? AND id <> ?',
            [payrollEmail, req.params.id]
        );
        if (payrollEmail && payrollRows.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'This payroll email is already being used by another interpreter.'
            });
        }

        let query = 'UPDATE interpreters SET name = ?, email = ?, mobile = ?, phone = ?';
        const params = [name, email, mobile, phone];

        if (address !== undefined) {
            query += ', address = ?';
            params.push(JSON.stringify(address));
        }

        if (qualifications !== undefined) {
            query += ', qualifications = ?';
            params.push(JSON.stringify(qualifications));
        }

        if (payrollEmail !== undefined) {
            query += ', payrollEmail = ?';
            params.push(payrollEmail);
        }

        if (direct_holder_name !== undefined) {
            query += ', direct_holder_name = ?';
            params.push(direct_holder_name || null);
        }

        if (direct_bank_name !== undefined) {
            query += ', direct_bank_name = ?';
            params.push(direct_bank_name || null);
        }

        if (direct_account_number !== undefined) {
            query += ', direct_account_number = ?';
            params.push(direct_account_number || null);
        }

        if (direct_routing_number !== undefined) {
            query += ', direct_routing_number = ?';
            params.push(direct_routing_number || null);
        }

        if (direct_account_type !== undefined) {
            query += ', direct_account_type = ?';
            params.push(direct_account_type || null);
        }

        if (direct_bank_address !== undefined) {
            query += ', direct_bank_address = ?';
            params.push(direct_bank_address || null);
        }

        if (wire_beneficiary_name !== undefined) {
            query += ', wire_beneficiary_name = ?';
            params.push(wire_beneficiary_name || null);
        }

        if (wire_beneficiary_address !== undefined) {
            query += ', wire_beneficiary_address = ?';
            params.push(wire_beneficiary_address || null);
        }

        if (wire_bank_name !== undefined) {
            query += ', wire_bank_name = ?';
            params.push(wire_bank_name || null);
        }

        if (wire_bank_address !== undefined) {
            query += ', wire_bank_address = ?';
            params.push(wire_bank_address || null);
        }

        if (wire_account_number !== undefined) {
            query += ', wire_account_number = ?';
            params.push(wire_account_number || null);
        }

        if (wire_swift !== undefined) {
            query += ', wire_swift = ?';
            params.push(wire_swift || null);
        }

        if (wire_routing_number !== undefined) {
            query += ', wire_routing_number = ?';
            params.push(wire_routing_number || null);
        }

        if (wire_intermediary_bank !== undefined) {
            query += ', wire_intermediary_bank = ?';
            params.push(wire_intermediary_bank || null);
        }

        if (notes !== undefined) {
    const cleanNotes = String(notes || '').trim();
    const noteWordCount = cleanNotes ? cleanNotes.split(/\s+/).filter(Boolean).length : 0;

    if (noteWordCount > 500) {
        return res.status(400).json({
            success: false,
            message: 'Notes cannot exceed 500 words.'
        });
    }

    query += ', notes = ?';
    params.push(cleanNotes || null);
}

        if (overview !== undefined) {
            query += ', overview = ?';
            params.push(overview);
        }

               if (photoURL !== undefined) {
    const normalizedPhotoURL = normalizeIncomingPhotoPath(photoURL);

    // Only overwrite when a real value is provided.
    // Empty string should not erase an already saved photo during normal profile saves.
    if (normalizedPhotoURL) {
        query += ', photoURL = ?';
        params.push(normalizedPhotoURL);
    }
}

        query += ' WHERE id = ? OR interpreterId = ?';
        params.push(req.params.id, req.params.id);

        const [updateResult] = await connection.execute(query, params);

        if (updateResult.affectedRows === 0) {
            return res.status(404).json({ success: false, message: 'Interpreter not found for update' });
        }

        const [rows] = await connection.execute(
            'SELECT * FROM interpreters WHERE id = ? OR interpreterId = ?',
            [req.params.id, req.params.id]
        );

        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Interpreter not found after update' });
        }

        const user = rows[0];

        if (typeof user.address === 'string') {
            try { user.address = JSON.parse(user.address); } catch {}
        }
        if (typeof user.qualifications === 'string') {
            try { user.qualifications = JSON.parse(user.qualifications); } catch {}
        }
        if (typeof user.languages === 'string') {
            try { user.languages = JSON.parse(user.languages); } catch {}
        }

        user.photoURL = toPublicFileUrl(req, user.photoURL);
        res.json({ success: true, updatedUser: user });

    } catch (e) {
        console.error('Interpreter update error:', e);

        if (e.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({
                success: false,
                message: 'Duplicate value detected. One of the profile fields must be unique.'
            });
        }

        res.status(500).json({ success: false, message: e.message });
    } finally {
        if (connection) connection.release();
    }
});


// 7. Client Profile Route
app.get('/api/clients/:id', authenticateToken, requireSelfOrRoles(['client', 'manager', 'super_admin', 'workforce', 'recruiter']), async (req, res) => {
    const { id } = req.params;
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT *
             FROM clients
             WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
             LIMIT 1`,
            [String(id).trim(), String(id).trim()]
        );

        if (!rows.length) {
            return res.status(404).json({
                success: false,
                message: 'Client not found'
            });
        }

        return res.json(normalizeClientRowForResponse(req, rows[0]));
    } catch (error) {
        console.error('Client profile error:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to fetch client profile'
        });
    } finally {
        if (connection) connection.release();
    }
});

app.put('/api/clients/:id', authenticateToken, requireSelfOrRoles(['client', 'manager', 'super_admin']), async (req, res) => {
    const { name, email, phone, address, notes, photoURL } = req.body || {};
    const normalizedPhotoURL =
    photoURL !== undefined ? normalizeIncomingPhotoPath(photoURL) : undefined;
    let connection;

    try {
        connection = await pool.getConnection();

        const [existingRows] = await connection.execute(
            `SELECT id, clientId
             FROM clients
             WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
             LIMIT 1`,
            [String(req.params.id).trim(), String(req.params.id).trim()]
        );

        if (!existingRows.length) {
            return res.status(404).json({ success: false, message: 'Client not found' });
        }

        const clientDbId = String(existingRows[0].id).trim();

        if (email !== undefined && String(email).trim()) {
            const [emailRows] = await connection.execute(
                `SELECT id
                 FROM clients
                 WHERE LOWER(email) = LOWER(?)
                   AND CAST(id AS CHAR) <> ?
                 LIMIT 1`,
                [String(email).trim(), clientDbId]
            );

            if (emailRows.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: 'This email is already being used by another client.'
                });
            }
        }

        const updates = [];
        const params = [];

        if (name !== undefined) {
            updates.push('name = ?');
            params.push(String(name || '').trim() || null);
        }

        if (email !== undefined) {
            updates.push('email = ?');
            params.push(String(email || '').trim() || null);
        }

        if (phone !== undefined) {
            updates.push('phone = ?');
            params.push(String(phone || '').trim() || null);
        }

        if (address !== undefined) {
            updates.push('address = ?');
            params.push(normalizeClientAddressForStorage(address));
        }

        if (normalizedPhotoURL !== undefined) {
    updates.push('photoURL = ?');
    params.push(normalizedPhotoURL || null);
}


        if (notes !== undefined) {
    const cleanNotes = String(notes || '').trim();
    const noteWordCount = cleanNotes ? cleanNotes.split(/\s+/).filter(Boolean).length : 0;

    if (noteWordCount > 500) {
        return res.status(400).json({
            success: false,
            message: 'Notes cannot exceed 500 words.'
        });
    }

    updates.push('notes = ?');
    params.push(cleanNotes || null);
}


        if (!updates.length) {
            return res.status(400).json({
                success: false,
                message: 'No profile fields provided.'
            });
        }

        params.push(String(req.params.id).trim(), String(req.params.id).trim());

        const [updateResult] = await connection.execute(
            `UPDATE clients
             SET ${updates.join(', ')}
             WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?`,
            params
        );

        if (!updateResult.affectedRows) {
            return res.status(404).json({ success: false, message: 'Client not found' });
        }

        const [rows] = await connection.execute(
            `SELECT *
             FROM clients
             WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
             LIMIT 1`,
            [String(req.params.id).trim(), String(req.params.id).trim()]
        );

        if (!rows.length) {
            return res.status(404).json({
                success: false,
                message: 'Client not found after update'
            });
        }

        return res.json({
            success: true,
            updatedUser: normalizeClientRowForResponse(req, rows[0])
        });
    } catch (e) {
        console.error('Client update error:', e);

        if (e.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({
                success: false,
                message: 'Duplicate value detected. One of the profile fields must be unique.'
            });
        }

        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to update client profile.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.post('/api/clients/:id/photo', authenticateToken, async (req, res) => {
    uploadProfilePhoto.single('photo')(req, res, async (err) => {
        let connection;

        try {
            if (err) {
                return res.status(400).json({
                    success: false,
                    message: err.message || 'Failed to upload profile photo.'
                });
            }

            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'No photo uploaded.'
                });
            }

            const requesterId = String(req.user?.id || '').trim();
            const requesterRole = normalizeRole(req.user?.role);
            const targetId = String(req.params.id || '').trim();

            connection = await pool.getConnection();

            const [rows] = await connection.execute(
                `SELECT id, clientId, photoURL
                 FROM clients
                 WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
                 LIMIT 1`,
                [targetId, targetId]
            );

            if (!rows.length) {
                return res.status(404).json({
                    success: false,
                    message: 'Client not found.'
                });
            }

            const client = rows[0];
            const clientDbId = String(client.id || '').trim();
            const clientPublicId = String(client.clientId || '').trim();

            const isSelf =
                requesterId === clientDbId ||
                requesterId === clientPublicId;

            const isAllowedManager = isManagerRole(requesterRole);

            if (!isSelf && !isAllowedManager) {
                return res.status(403).json({
                    success: false,
                    message: 'Forbidden'
                });
            }

            const storedPath = normalizeStoredFilePath(req.file.path);

            await connection.execute(
                `UPDATE clients
                 SET photoURL = ?
                 WHERE id = ?`,
                [storedPath, clientDbId]
            );

            return res.json({
                success: true,
                photoURL: toPublicFileUrl(req, storedPath),
                storedPath
            });
        } catch (error) {
            console.error('Client photo upload error:', error);
            return res.status(500).json({
                success: false,
                message: error.message || 'Failed to upload client photo.'
            });
        } finally {
            if (connection) connection.release();
        }
    });
});


app.patch('/api/clients/:id/rate', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        const { talkRatePerMinute } = req.body || {};
        const rate = Number(talkRatePerMinute);

        if (!Number.isFinite(rate) || rate < 0) {
            return res.status(400).json({
                success: false,
                message: 'A valid talk rate per minute is required.'
            });
        }

        connection = await pool.getConnection();

        const [result] = await connection.execute(
            `UPDATE clients
             SET talk_rate_per_minute = ?
             WHERE id = ? OR clientId = ?`,
            [Number(rate.toFixed(2)), req.params.id, req.params.id]
        );

        if (!result.affectedRows) {
            return res.status(404).json({
                success: false,
                message: 'Client not found.'
            });
        }

        const [rows] = await connection.execute(
            `SELECT id, clientId, name, email, talk_rate_per_minute
             FROM clients
             WHERE id = ? OR clientId = ?
             LIMIT 1`,
            [req.params.id, req.params.id]
        );

        return res.json({
            success: true,
            client: rows[0] || null
        });
    } catch (e) {
        console.error('Client rate update error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to update client talk rate.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/managers/:id', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const targetId = String(req.params.id || '').trim();
        const requesterId = String(req.user?.id || '').trim();
        const requesterRole = normalizeRole(req.user?.role);

        const [rows] = await connection.execute(
            `SELECT *
             FROM managers
             WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
             LIMIT 1`,
            [targetId, targetId]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'Manager not found' });
        }

        const manager = rows[0];
        const managerDbId = String(manager.id || '').trim();
        const managerPublicId = String(manager.managerId || '').trim();

        if (
            requesterRole !== 'super_admin' &&
            requesterId !== managerDbId &&
            requesterId !== managerPublicId
        ) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        if (manager.address && typeof manager.address === 'string') {
            try {
                manager.address = JSON.parse(manager.address);
            } catch {
                manager.address = { street: manager.address };
            }
        }

        manager.feature_permissions = normalizeManagerFeaturePermissions(manager.feature_permissions);
        manager.photoURL = toPublicFileUrl(req, manager.photoURL);

        return res.json(manager);
    } catch (error) {
        console.error('Manager profile fetch error:', error);
        return res.status(500).json({ message: error.message || 'Failed to fetch manager profile' });
    } finally {
        if (connection) connection.release();
    }
});


app.patch('/api/managers/:id/feature-permissions', authenticateToken, requireRoles('super_admin'), async (req, res) => {
    let connection;
    try {
        const targetId = String(req.params.id || '').trim();
        const normalized = normalizeManagerFeaturePermissions(req.body?.feature_permissions || {});

        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT id, role
             FROM managers
             WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
             LIMIT 1`,
            [targetId, targetId]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'Manager not found' });
        }

        const target = rows[0];
        if (normalizeRole(target.role) === 'super_admin') {
            return res.status(403).json({ message: 'Super admin access cannot be changed here.' });
        }

        await connection.execute(
            `UPDATE managers
             SET feature_permissions = ?
             WHERE id = ?`,
            [JSON.stringify(normalized), target.id]
        );

        return res.json({
            success: true,
            message: 'Manager feature permissions updated successfully.',
            feature_permissions: normalized
        });
    } catch (e) {
        return res.status(500).json({ message: e.message || 'Failed to update manager permissions.' });
    } finally {
        if (connection) connection.release();
    }
});


app.put('/api/managers/:id', authenticateToken, async (req, res) => {
    const {
    name,
    email,
    mobile,
    phone,
    address,
    photoURL,
    notes
} = req.body || {};
    let connection;

    try {
        connection = await pool.getConnection();

                const [existingRows] = await connection.execute(
            `SELECT id, managerId
             FROM managers
             WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
             LIMIT 1`,
            [String(req.params.id).trim(), String(req.params.id).trim()]
        );

        if (!existingRows.length) {
            return res.status(404).json({ success: false, message: 'Manager not found' });
        }

                const managerDbId = String(existingRows[0].id || '').trim();
        const managerPublicId = String(existingRows[0].managerId || '').trim();
        const requesterId = String(req.user?.id || '').trim();
        const requesterRole = normalizeRole(req.user?.role);

        if (
            requesterRole !== 'super_admin' &&
            requesterId !== managerDbId &&
            requesterId !== managerPublicId
        ) {
            return res.status(403).json({ success: false, message: 'Forbidden' });
        }

        if (email !== undefined && String(email).trim()) {
            const [emailRows] = await connection.execute(
                `SELECT id
                 FROM managers
                 WHERE LOWER(email) = LOWER(?)
                   AND CAST(id AS CHAR) <> ?
                 LIMIT 1`,
                [String(email).trim(), managerDbId]
            );

            if (emailRows.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: 'This email is already being used by another manager.'
                });
            }
        }

        const updates = [];
        const params = [];

        if (name !== undefined) {
            updates.push('name = ?');
            params.push(String(name || '').trim() || null);
        }

        if (email !== undefined) {
            updates.push('email = ?');
            params.push(String(email || '').trim() || null);
        }

        if (mobile !== undefined) {
            updates.push('mobile = ?');
            params.push(String(mobile || '').trim() || null);
        }

        if (phone !== undefined) {
            updates.push('phone = ?');
            params.push(String(phone || '').trim() || null);
        }

        if (address !== undefined) {
            updates.push('address = ?');
            params.push(JSON.stringify(address || {}));
        }

        if (photoURL !== undefined) {
    const storedPhoto = normalizeIncomingPhotoPath(photoURL) || null;
    updates.push('photoURL = ?');
    params.push(storedPhoto);
}

        if (notes !== undefined) {
    const cleanNotes = String(notes || '').trim();
    const noteWordCount = cleanNotes ? cleanNotes.split(/\s+/).filter(Boolean).length : 0;

    if (noteWordCount > 500) {
        return res.status(400).json({
            success: false,
            message: 'Notes cannot exceed 500 words.'
        });
    }

    updates.push('notes = ?');
    params.push(cleanNotes || null);
}

        if (!updates.length) {
            return res.status(400).json({
                success: false,
                message: 'No profile fields provided.'
            });
        }

        params.push(managerDbId);

        const [updateResult] = await connection.execute(
            `UPDATE managers
             SET ${updates.join(', ')}
             WHERE id = ?`,
            params
        );

        if (!updateResult.affectedRows) {
            return res.status(404).json({ success: false, message: 'Manager not found' });
        }

        const [rows] = await connection.execute(
            `SELECT *
             FROM managers
             WHERE id = ?
             LIMIT 1`,
            [managerDbId]
        );

        if (!rows.length) {
            return res.status(404).json({
                success: false,
                message: 'Manager not found after update'
            });
        }

        const manager = rows[0];

        if (manager.address && typeof manager.address === 'string') {
            try {
                manager.address = JSON.parse(manager.address);
            } catch {
                manager.address = { street: manager.address };
            }
        }

        manager.photoURL = toPublicFileUrl(req, manager.photoURL);

        return res.json({
            success: true,
            updatedUser: manager
        });
    } catch (e) {
        console.error('Manager update error:', e);

        if (e.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({
                success: false,
                message: 'Duplicate value detected. One of the profile fields must be unique.'
            });
        }

        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to update manager profile.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/managers/:id', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT *
             FROM managers
             WHERE CAST(id AS CHAR) = ? OR CAST(managerId AS CHAR) = ?
             LIMIT 1`,
            [String(req.params.id).trim(), String(req.params.id).trim()]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'Manager not found' });
        }

        const manager = rows[0];
        const requesterId = String(req.user?.id || '').trim();
        const requesterRole = String(req.user?.role || '').trim().toLowerCase();

        if (requesterRole !== 'super_admin' && requesterId !== String(manager.id).trim()) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        if (manager.address && typeof manager.address === 'string') {
            try {
                manager.address = JSON.parse(manager.address);
            } catch {
                manager.address = { street: manager.address };
            }
        }

        manager.photoURL = toPublicFileUrl(req, manager.photoURL);

        return res.json(manager);
    } catch (error) {
        console.error('Manager profile fetch error:', error);
        return res.status(500).json({ message: 'Failed to fetch manager profile' });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/clients/:id/history', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter']), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [clientRows] = await connection.execute(
            `SELECT id, clientId
             FROM clients
             WHERE id = ? OR clientId = ?
             LIMIT 1`,
            [req.params.id, req.params.id]
        );

        if (clientRows.length === 0) {
            return res.status(404).json({ message: 'Client not found' });
        }

        const clientDbId = String(clientRows[0].id || '').trim();
        const clientPublicId = String(clientRows[0].clientId || '').trim();

        const [rows] = await connection.execute(`
    SELECT
        c.id,
        c.public_call_id,
        c.client_id,
        c.interpreter_id,
        c.language,
        c.language_pair,
        c.service_category,
        c.type,
        c.status,
        c.created_at,
        c.start_time,
        c.end_time,
        c.duration_seconds,
        c.queue_seconds,
        c.hold_seconds,
        c.conference_seconds,
        c.client_rating,
        c.comments,
        c.user_timezone,
        i.name AS interpreter_name
    FROM calls c
    LEFT JOIN interpreters i
        ON CAST(c.interpreter_id AS CHAR) = CAST(i.id AS CHAR)
        OR CAST(c.interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
    WHERE (
            CAST(c.client_id AS CHAR) = ?
            OR CAST(c.client_id AS CHAR) = ?
          )
      AND c.appointment_id IS NULL
      AND (
      c.appointment_id IS NULL
      AND LOWER(TRIM(COALESCE(c.service_category, ''))) <> 'scheduled appointment'
    )
    ORDER BY COALESCE(c.end_time, c.start_time, UNIX_TIMESTAMP(c.created_at) * 1000, c.id) DESC
`, [clientDbId, clientPublicId]);

        const formattedRows = rows.map(row => {
            const timezone = row.user_timezone || 'UTC';

            const createdMs = toMillis(row.created_at);
            const startMs = toMillis(row.start_time);
            const endMs = toMillis(row.end_time);

            const bestDateMs = createdMs || startMs || endMs || 0;

            const durationSeconds =
                Number(row.duration_seconds) > 0
                    ? Number(row.duration_seconds)
                    : (startMs && endMs ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0);

            return {
                id: String(row.id || ''),
                callId: String(row.public_call_id || row.id || ''),
                timestamp: bestDateMs,
                date: bestDateMs ? formatDateTimeForTimezone(bestDateMs, timezone) : '-',
                duration: formatSecondsToHHMMSS(durationSeconds),
                status: row.status || 'unknown',
                interpreter: row.interpreter_name || 'Unknown Interpreter',
                rating: Number(row.client_rating || 0),
                service: row.service_category || 'Unspecified',
                language: row.language_pair || row.language || '-',
                type: row.type || '-',
                queueHold: formatSecondsToHHMMSS((Number(row.queue_seconds) || 0) + (Number(row.hold_seconds) || 0)),
                conf: formatSecondsToHHMMSS(Number(row.conference_seconds) || 0)
            };
        });

        res.json(formattedRows);
    } catch (e) {
        console.error('Client history fetch error:', e);
        res.status(500).json([]);
    } finally {
        if (connection) connection.release();
    }
});

app.get('/api/clients/:id/appointments', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter']), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();
        await autoCompleteExternalAppointments(connection);

        const targetId = String(req.params.id || '').trim();

        const [clientRows] = await connection.execute(
            `SELECT id, clientId
             FROM clients
             WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
             LIMIT 1`,
            [targetId, targetId]
        );

        if (!clientRows.length) {
            return res.status(404).json({ message: 'Client not found.' });
        }

        const clientDbId = String(clientRows[0].id || '').trim();
        const clientPublicId = String(clientRows[0].clientId || '').trim();

        const [rows] = await connection.execute(`
            SELECT
                a.*,
                i.name AS interpreter_name,
                i.interpreterId AS interpreter_public_id,
                COALESCE(call_stats.actual_duration_seconds, 0) AS actual_duration_seconds
            FROM appointments a
            LEFT JOIN interpreters i
              ON CAST(a.assigned_interpreter_id AS CHAR) = CAST(i.id AS CHAR)
              OR CAST(a.assigned_interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
            LEFT JOIN (
                SELECT
                    appointment_id,
                    MAX(COALESCE(duration_seconds, 0)) AS actual_duration_seconds
                FROM calls
                WHERE appointment_id IS NOT NULL
                GROUP BY appointment_id
            ) call_stats
              ON call_stats.appointment_id = a.id
            WHERE CAST(a.client_id AS CHAR) = ?
               OR CAST(a.client_id AS CHAR) = ?
            ORDER BY a.timestamp ASC
        `, [clientDbId, clientPublicId]);

        const normalized = rows.map(row => {
    const actualSeconds = Number(row.actual_duration_seconds || 0);
    const scheduledMinutes = Number(row.duration || 0);
    const statusValue = String(row.status || '').trim().toLowerCase();
    const sessionStatusValue = String(row.session_status || row.sessionStatus || '').trim().toLowerCase();

    const isCompleted =
        statusValue === 'completed' ||
        sessionStatusValue === 'completed' ||
        sessionStatusValue === 'ended';

    const fallbackSeconds =
        isCompleted && scheduledMinutes > 0
            ? scheduledMinutes * 60
            : 0;

    const finalActualDurationSeconds = actualSeconds > 0 ? actualSeconds : 0;

    return {
    ...row,
    interpreterName: isManagerRole(req.user?.role) ? (row.interpreter_name || '') : '',
    interpreterPublicId: row.interpreter_public_id || '',
        meetingLink: row.meetingLink ?? row.meeting_link ?? null,
        sessionStatus: row.sessionStatus ?? row.session_status ?? '',
        assignedInterpreterId: row.assignedInterpreterId ?? row.assigned_interpreter_id ?? null,
        actualDurationSeconds: finalActualDurationSeconds,
        actualDuration: formatSecondsToHHMMSS(finalActualDurationSeconds)
    };
});

        res.json(normalized);
    } catch (e) {
        console.error('Client appointments fetch error:', e);
        res.status(500).json({ message: e.message || 'Failed to fetch client appointments.' });
    } finally {
        if (connection) connection.release();
    }
});


// --- 9. Resources ---
app.get('/api/resources', authenticateToken, requireRoles('interpreter', 'client', 'manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute("SELECT * FROM resources ORDER BY timestamp DESC");
        connection.release();

        const normalizedRows = rows.map(row => ({
            ...row,
            file_url: toPublicFileUrl(req, row.file_url)
        }));

        return res.json(normalizedRows);
    } catch (e) {
        return res.json([]);
    }
});


app.post('/api/resources', authenticateToken, upload.single('resourceFile'), async (req, res) => {
    const { title, description } = req.body;
    const file = req.file;

    if (!file) {
        return res.status(400).json({ message: 'File is required.' });
    }

    // Normalize path for web URLs, replacing backslashes with forward slashes
    const filePath = file.path.replace(/\\/g, "/");

    try {
        const connection = await pool.getConnection();
        await connection.execute(
            'INSERT INTO resources (title, description, file_name, file_url, timestamp) VALUES (?, ?, ?, ?, ?)',
            [title, description, file.originalname, filePath, Date.now()]
        );
        connection.release();
        res.json({
    success: true,
    file_url: toPublicFileUrl(req, filePath)
});
    } catch (e) {
        console.error("Error saving resource to DB:", e);
        res.status(500).send(e.message);
    }
});

app.delete('/api/resources/:id', authenticateToken, async (req, res) => { 
    try {
        const connection = await pool.getConnection();
        await connection.execute('DELETE FROM resources WHERE id = ?', [req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// --- 10. Missing CRUD Routes ---

// // 7.5 Interpreter Profile Route
app.get('/api/interpreters/:id', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter']), async (req, res) => {
    const routeId = String(req.params.id || '').trim();
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT
                id,
                interpreterId,
                name,
                email,
                mobile,
                phone,
                address,
                qualifications,
                languages,
                permissions,
                payrollEmail,
                overview,
                notes,
                photoURL,
                is_online,
                deactivated,

                direct_holder_name,
                direct_bank_name,
                direct_account_number,
                direct_routing_number,
                direct_account_type,
                direct_bank_address,

                wire_beneficiary_name,
                wire_beneficiary_address,
                wire_bank_name,
                wire_bank_address,
                wire_account_number,
                wire_swift,
                wire_routing_number,
                wire_intermediary_bank

             FROM interpreters
             WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
             LIMIT 1`,
            [routeId, routeId]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'Interpreter not found' });
        }

        const user = rows[0];

        const parseField = (field, fallback = null) => {
            if (field === null || field === undefined || field === '') return fallback;
            if (typeof field === 'object') return field;

            try {
                return JSON.parse(field);
            } catch {
                return fallback !== null ? fallback : field;
            }
        };

        const responseUser = {
            ...user,

            address: parseField(user.address, {}),
            qualifications: parseField(user.qualifications, {}),
            languages: parseField(user.languages, []),
            permissions: normalizePermissions(user.permissions),
            photoURL: toPublicFileUrl(req, user.photoURL),

            is_online: Number(user.is_online || 0) === 1,
            isOnline: Number(user.is_online || 0) === 1,
            deactivated: Number(user.deactivated || 0) === 1,

            payrollEmail: user.payrollEmail || '',
            overview: user.overview || '',
            notes: user.notes || '',

            direct_holder_name: user.direct_holder_name || '',
            direct_bank_name: user.direct_bank_name || '',
            direct_account_number: user.direct_account_number || '',
            direct_routing_number: user.direct_routing_number || '',
            direct_account_type: user.direct_account_type || '',
            direct_bank_address: user.direct_bank_address || '',

            wire_beneficiary_name: user.wire_beneficiary_name || '',
            wire_beneficiary_address: user.wire_beneficiary_address || '',
            wire_bank_name: user.wire_bank_name || '',
            wire_bank_address: user.wire_bank_address || '',
            wire_account_number: user.wire_account_number || '',
            wire_swift: user.wire_swift || '',
            wire_routing_number: user.wire_routing_number || '',
            wire_intermediary_bank: user.wire_intermediary_bank || ''
        };

        return res.json(responseUser);
    } catch (error) {
        console.error('Interpreter profile error:', error);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to fetch interpreter profile'
        });
    } finally {
        if (connection) connection.release();
    }
});

// --- 11. Chat & Messaging Routes ---
app.post('/api/messages', authenticateToken, authorizeRole(['super_admin', 'manager', 'workforce', 'recruiter']), async (req, res) => {
    const { recipientId, message } = req.body || {};
    let connection;

    try {
        const cleanRecipientId = String(recipientId || '').trim();
        const cleanMessage = String(message || '').trim();

        if (!cleanRecipientId || !cleanMessage) {
            return res.status(400).json({
                success: false,
                message: 'Recipient and message are required.'
            });
        }

        connection = await pool.getConnection();

        const [interpreterRows] = await connection.execute(
            `SELECT id, interpreterId, name
             FROM interpreters
             WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
             LIMIT 1`,
            [cleanRecipientId, cleanRecipientId]
        );

        if (!interpreterRows.length) {
            return res.status(404).json({
                success: false,
                message: 'Interpreter not found.'
            });
        }

        const interpreter = interpreterRows[0];
        const targetDbId = String(interpreter.id || '').trim();

        await connection.execute(
            `INSERT INTO notifications (user_id, title, body, type, read_status, timestamp)
             VALUES (?, ?, ?, ?, ?, NOW())`,
            [targetDbId, 'New Message', cleanMessage, 'message', 0]
        );

        return res.json({
            success: true,
            message: 'Message sent successfully.'
        });
    } catch (error) {
        console.error('Message sending error:', error);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to send message.'
        });
    } finally {
        if (connection) connection.release();
    }
});


//broadcast api rout
app.post('/api/broadcast', authenticateToken, authorizeRole(['super_admin', 'manager', 'workforce', 'recruiter']), async (req, res) => {
    const { message } = req.body || {};
    let connection;

    if (!String(message || '').trim()) {
        return res.status(400).json({
            success: false,
            message: 'Message is required.'
        });
    }

    try {
        connection = await pool.getConnection();

        const cleanMessage = String(message).trim();

        // Get online interpreters first
        const [interpreters] = await connection.execute(
            `SELECT id
             FROM interpreters
             WHERE COALESCE(is_online, 0) = 1
               AND COALESCE(deactivated, 0) = 0`
        );

        if (!interpreters.length) {
            return res.json({
                success: true,
                message: 'No online interpreters found.',
                sentCount: 0
            });
        }

        // Insert one notification per interpreter
        const values = interpreters.map(() => '(?, ?, ?, ?, ?, NOW())').join(', ');
        const params = [];

        interpreters.forEach(interpreter => {
            params.push(
                interpreter.id,              // user_id
                'Broadcast Message',         // title
                cleanMessage,                // body
                'broadcast',                 // type
                0                            // read_status
            );
        });

        await connection.execute(
            `INSERT INTO notifications (user_id, title, body, type, read_status, timestamp)
             VALUES ${values}`,
            params
        );

        // Best-effort logging only. Never break broadcast if logs fail.
        try {
            await connection.execute(
                `INSERT INTO system_logs (details, created_at)
                 VALUES (?, NOW())`,
                [`Broadcast sent by user ${req.user.id}: ${cleanMessage}`]
            );
        } catch (logErr) {
            console.warn('Broadcast log skipped:', logErr.message);
        }

        return res.json({
            success: true,
            message: 'Broadcast sent successfully.',
            sentCount: interpreters.length
        });
    } catch (error) {
        console.error('Broadcast error:', error);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to send broadcast.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/chats/:id/messages', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(`
            SELECT
                cm.id,
                cm.chat_id,
                cm.sender_id,
                cm.sender_role,
                cm.text,
                cm.timestamp,
                CASE
                    WHEN cm.sender_role = 'interpreter' THEN i.name
                    WHEN cm.sender_role IN ('manager', 'super_admin', 'workforce', 'recruiter') THEN m.name
                    WHEN cm.sender_role = 'client' THEN c.name
                    ELSE NULL
                END AS senderName,
                CASE
                    WHEN cm.sender_role = 'interpreter' THEN i.photoURL
                    WHEN cm.sender_role IN ('manager', 'super_admin', 'workforce', 'recruiter') THEN m.photoURL
                    WHEN cm.sender_role = 'client' THEN c.photoURL
                    ELSE NULL
                END AS senderPhoto
            FROM chat_messages cm
            LEFT JOIN interpreters i
                ON cm.sender_role = 'interpreter'
                AND (
                    CAST(cm.sender_id AS CHAR) = CAST(i.id AS CHAR)
                    OR CAST(cm.sender_id AS CHAR) = CAST(i.interpreterId AS CHAR)
                )
            LEFT JOIN managers m
                ON cm.sender_role IN ('manager', 'super_admin', 'workforce', 'recruiter')
                AND (
                    CAST(cm.sender_id AS CHAR) = CAST(m.id AS CHAR)
                    OR CAST(cm.sender_id AS CHAR) = CAST(m.managerId AS CHAR)
                )
            LEFT JOIN clients c
                ON cm.sender_role = 'client'
                AND (
                    CAST(cm.sender_id AS CHAR) = CAST(c.id AS CHAR)
                    OR CAST(cm.sender_id AS CHAR) = CAST(c.clientId AS CHAR)
                )
            WHERE cm.chat_id = ?
            ORDER BY cm.timestamp ASC
        `, [req.params.id]);

        const cleanedRows = rows.map(row => ({
    ...row,
    senderName: row.senderName || 'Unknown User',
    senderPhoto: toPublicFileUrl(req, row.senderPhoto || '')
}));

        res.json(cleanedRows);
    } catch (e) {
        console.error('Chat fetch error:', e);
        res.json([]);
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/chats/:id/messages', authenticateToken, async (req, res) => {
    const { text, senderId, sender_id, timestamp } = req.body;

    const finalSenderId = String(senderId || sender_id || req.user.id).trim();
    const finalSenderRole = String(req.user.role || '').trim().toLowerCase();

    let connection;
    try {
        connection = await pool.getConnection();

        await connection.execute(
            `INSERT INTO chat_messages (chat_id, sender_id, sender_role, text, timestamp)
             VALUES (?, ?, ?, ?, ?)`,
            [
                req.params.id,
                finalSenderId,
                finalSenderRole,
                text,
                timestamp || Date.now()
            ]
        );

        res.json({ success: true });
    } catch (e) {
        console.error('Chat message save error:', e);
        res.status(500).send(e.message);
    } finally {
        if (connection) connection.release();
    }
});

// --- 12. Call Features Routes ---
app.post('/api/calls/:id/dialout', authenticateToken, async (req, res) => {
    // Initiate dial-out
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE calls SET dial_out_needed = 1 WHERE id = ?', [req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/calls/:id/rating', authenticateToken, async (req, res) => {
    const { rating, comments } = req.body;

    try {
        const connection = await pool.getConnection();

        const [result] = await connection.execute(
            'UPDATE calls SET client_rating = ?, comments = ? WHERE id = ?',
            [rating, comments, req.params.id]
        );

        connection.release();

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Call not found.' });
        }

        res.json({ success: true });
    } catch (e) {
        console.error('Submit call rating error:', e);
        res.status(500).json({ message: e.message });
    }
});

function toMillis(value) {
    if (value === null || value === undefined || value === '') return 0;

    if (typeof value === 'number') return value;

    if (typeof value === 'string') {
        const numeric = Number(value);
        if (!Number.isNaN(numeric) && numeric > 0) return numeric;

        const parsed = new Date(value).getTime();
        return Number.isNaN(parsed) ? 0 : parsed;
    }

    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
}

app.post('/api/calls/:id/end', authenticateToken, async (req, res) => {
    let connection;

    try {
        const callId = String(req.params.id || '').trim();
        const {
            queueSeconds = 0,
            holdSeconds = 0,
            conferenceSeconds = 0
        } = req.body || {};

        if (!callId) {
            return res.status(400).json({ success: false, message: 'Call id is required.' });
        }

        connection = await pool.getConnection();

        const [rows] = await connection.execute(
            `SELECT *
             FROM calls
             WHERE id = ? OR public_call_id = ?
             LIMIT 1`,
            [callId, callId]
        );

        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Call not found.' });
        }

        const call = rows[0];
        const nowMs = Date.now();

        const rawStart =
            Number(call.start_time || 0) > 0
                ? Number(call.start_time)
                : (call.created_at ? new Date(call.created_at).getTime() : nowMs);

        const computedDurationSeconds = Math.max(
            0,
            Math.round((nowMs - rawStart) / 1000)
        );

        const safeQueueSeconds = Math.max(0, Number(queueSeconds || 0));
        const safeHoldSeconds = Math.max(0, Number(holdSeconds || 0));
        const safeConferenceSeconds = Math.max(0, Number(conferenceSeconds || 0));

        await connection.execute(
            `UPDATE calls
             SET status = 'completed',
                 end_time = ?,
                 duration_seconds = ?,
                 queue_seconds = ?,
                 hold_seconds = ?,
                 conference_seconds = ?
             WHERE id = ?`,
            [
                nowMs,
                computedDurationSeconds,
                safeQueueSeconds,
                safeHoldSeconds,
                safeConferenceSeconds,
                call.id
            ]
        );

        if (call.appointment_id) {
            await connection.execute(
                `UPDATE appointments
                 SET status = 'Completed',
                     session_status = 'ended'
                 WHERE id = ?`,
                [call.appointment_id]
            );
        }

        return res.json({
            success: true,
            callId: call.id,
            appointmentId: call.appointment_id || null,
            actualDurationSeconds: computedDurationSeconds,
            actualDuration: formatSecondsToHHMMSS(computedDurationSeconds)
        });
    } catch (e) {
        console.error('End call error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to end call.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.post('/api/calls/support', authenticateToken, async (req, res) => {
    // Client initiates support call
    const { clientId } = req.body;
    try {
        const connection = await pool.getConnection();
        const [result] = await connection.execute('INSERT INTO support_calls (client_id, status, start_time, timestamp) VALUES (?, ?, ?, ?)', [clientId, 'ringing', Date.now(), Date.now()]);
        connection.release();
        res.json({ success: true, callId: result.insertId });
    } catch (e) { res.status(500).send(e.message); }
});

// --- 13. Appointment Actions Routes ---

app.get('/api/appointments', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();
        await autoCompleteExternalAppointments(connection);

        const [rows] = await connection.execute(`
            SELECT
                a.id,
                a.apptId,
                a.client_id,
                a.language,
                a.status,
                a.session_status,
                a.type,
                a.category,
                a.duration,
                a.timestamp,
                a.notes,
                a.timezone,
                a.meeting_link,
                a.assigned_interpreter_id,
                c.name AS client_name,
                c.clientId AS client_public_id,
                COALESCE(c.talk_rate_per_minute, 0) AS talk_rate_per_minute,
                i.name AS interpreter_name,
                i.interpreterId AS interpreter_public_id,
                (
                    SELECT ca.client_rating
                    FROM calls ca
                    WHERE ca.appointment_id = a.id
                      AND ca.client_rating IS NOT NULL
                    ORDER BY ca.id DESC
                    LIMIT 1
                ) AS client_rating,
                COALESCE(call_stats.actual_duration_seconds, 0) AS actual_duration_seconds
            FROM appointments a
            LEFT JOIN clients c
              ON CAST(a.client_id AS CHAR) = CAST(c.id AS CHAR)
              OR CAST(a.client_id AS CHAR) = CAST(c.clientId AS CHAR)
            LEFT JOIN interpreters i
              ON CAST(a.assigned_interpreter_id AS CHAR) = CAST(i.id AS CHAR)
              OR CAST(a.assigned_interpreter_id AS CHAR) = CAST(i.interpreterId AS CHAR)
            LEFT JOIN (
                SELECT
                    appointment_id,
                    MAX(COALESCE(duration_seconds, 0)) AS actual_duration_seconds
                FROM calls
                WHERE appointment_id IS NOT NULL
                GROUP BY appointment_id
            ) call_stats
              ON call_stats.appointment_id = a.id
            ORDER BY
                CASE LOWER(TRIM(COALESCE(a.status, '')))
                    WHEN 'new' THEN 1
                    WHEN 'pending confirmation' THEN 2
                    WHEN 'scheduled' THEN 3
                    ELSE 9
                END,
                a.timestamp DESC
        `);

        return res.json(rows);
    } catch (e) {
        console.error('Fetch all appointments error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to fetch appointments.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.post('/api/appointments/:id/confirm', authenticateToken, async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE appointments SET status = ? WHERE id = ? OR apptId = ?', ['Scheduled', req.params.id, req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.patch('/api/interpreters/:id/permissions', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        const { id } = req.params;
        const { permissions } = req.body || {};

        if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
            return res.status(400).json({ message: 'Permissions object is required.' });
        }

        const normalizedPermissions = normalizePermissions(permissions);

        connection = await pool.getConnection();

        const [result] = await connection.execute(
            `UPDATE interpreters
             SET permissions = ?
             WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?`,
            [JSON.stringify(normalizedPermissions), String(id), String(id)]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Interpreter not found.' });
        }

        return res.json({
            success: true,
            permissions: normalizedPermissions
        });
    } catch (error) {
        console.error('Update interpreter permissions error:', error);
        return res.status(500).json({
            message: error.message || 'Failed to update permissions.'
        });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/appointments/:id/reschedule', authenticateToken, async (req, res) => {
    const { date, time, reason } = req.body || {};
    let connection;

    try {
        if (!date || !time) {
            return res.status(400).json({ message: 'Date and time are required.' });
        }

        const newTimestamp = new Date(`${date}T${time}`).getTime();
        if (isNaN(newTimestamp)) {
            return res.status(400).json({ message: 'Invalid date or time.' });
        }

        connection = await pool.getConnection();

        const appointment = await getAppointmentByAnyId(connection, req.params.id);
        if (!appointment) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const role = normalizeRole(req.user?.role);
        const requesterId = String(req.user?.id || '').trim();
        const clientOwnerId = String(appointment.client_id || '').trim();

        const allowed =
            isManagerRole(role) ||
            requesterId === clientOwnerId;

        if (!allowed) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const noteSuffix = reason ? ` | Reschedule reason: ${reason}` : '';

        await connection.execute(
            `UPDATE appointments
             SET timestamp = ?,
                 status = ?,
                 notes = CONCAT(COALESCE(notes, ''), ?),
                 assigned_interpreter_id = NULL,
                 interpreter_joined_at = NULL,
                 client_joined_at = NULL,
                 session_status = NULL,
                 interpreter_join_status = NULL,
                 interpreter_requested_at = NULL,
                 join_call_id = NULL
             WHERE id = ?`,
            [
                newTimestamp,
                'Pending Confirmation',
                noteSuffix,
                appointment.id
            ]
        );

        return res.json({ success: true, message: 'Appointment rescheduled successfully.' });
    } catch (e) {
        console.error('Reschedule appointment error:', e);
        return res.status(500).json({ message: e.message || 'Failed to reschedule appointment.' });
    } finally {
        if (connection) connection.release();
    }
});


// --- 14. Interpreter Specific Routes ---
app.get('/api/interpreters/:id/todos', authenticateToken, requireSelfOrRoles([]), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute("SELECT * FROM interpreter_todos WHERE interpreter_id = ?", [req.params.id]);
        connection.release();
        res.json(rows);
    } catch (e) { res.json([]); }
});

app.post('/api/interpreters/:id/todos', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    const { text, completed, timestamp } = req.body;
    try {
        const connection = await pool.getConnection();
        const [result] = await connection.execute('INSERT INTO interpreter_todos (interpreter_id, text, completed, timestamp) VALUES (?, ?, ?, ?)', [req.params.id, text, completed, timestamp]);
        connection.release();
        res.json({ success: true, id: result.insertId });
    } catch (e) { res.status(500).send(e.message); }
});

app.patch('/api/interpreters/:id/todos/:todoId', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    const { completed } = req.body;
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE interpreter_todos SET completed = ? WHERE id = ?', [completed, req.params.todoId]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.delete('/api/interpreters/:id/todos/:todoId', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('DELETE FROM interpreter_todos WHERE id = ?', [req.params.todoId]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.get('/api/interpreters/:id/notifications', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const requestedId = String(req.params.id).trim();

const [interpreterRows] = await connection.execute(
    `SELECT id, interpreterId
     FROM interpreters
     WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
     LIMIT 1`,
    [requestedId, requestedId]
);

if (!interpreterRows.length) {
    return res.json([]);
}

const interpreterDbId = String(interpreterRows[0].id || '').trim();
const interpreterPublicId = String(interpreterRows[0].interpreterId || '').trim();

const [rows] = await connection.execute(
    `SELECT
        id,
        user_id,
        title,
        body,
        type,
        reference_id AS referenceId,
        read_status,
        timestamp
     FROM notifications
     WHERE CAST(user_id AS CHAR) = ?
        OR CAST(user_id AS CHAR) = ?
     ORDER BY timestamp DESC`,
    [interpreterDbId, interpreterPublicId]
);
        return res.json(rows);
    } catch (e) {
        console.error('Fetch interpreter notifications error:', e);
        return res.json([]);
    } finally {
        if (connection) connection.release();
    }
});

app.patch('/api/interpreters/:id/notifications/:notifId', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const requestedId = String(req.params.id).trim();

const [interpreterRows] = await connection.execute(
    `SELECT id, interpreterId
     FROM interpreters
     WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
     LIMIT 1`,
    [requestedId, requestedId]
);

if (!interpreterRows.length) {
    return res.status(404).json({ success: false, message: 'Interpreter not found.' });
}

const interpreterDbId = String(interpreterRows[0].id || '').trim();
const interpreterPublicId = String(interpreterRows[0].interpreterId || '').trim();

await connection.execute(
    `UPDATE notifications
     SET read_status = 1
     WHERE id = ?
       AND (
            CAST(user_id AS CHAR) = ?
            OR CAST(user_id AS CHAR) = ?
       )`,
    [req.params.notifId, interpreterDbId, interpreterPublicId]
);
        return res.json({ success: true });
    } catch (e) {
        console.error('Mark notification read error:', e);
        return res.status(500).json({ success: false, message: e.message });
    } finally {
        if (connection) connection.release();
    }
});

// Handle status updates (Online/Offline for interpreters, Deactivate for managers)
app.put('/api/interpreters/:id/status', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    const { isOnline } = req.body;
    try {
        const connection = await pool.getConnection();

        await connection.execute(
    `UPDATE interpreters
     SET is_online = ?,
         currentLocation = CASE WHEN ? = 1 THEN currentLocation ELSE NULL END,
         location = CASE WHEN ? = 1 THEN location ELSE NULL END,
         lastLocation = CASE WHEN ? = 1 THEN lastLocation ELSE NULL END,
         coordinates = CASE WHEN ? = 1 THEN coordinates ELSE NULL END
     WHERE id = ? OR interpreterId = ?`,
    [
        isOnline ? 1 : 0,
        isOnline ? 1 : 0,
        isOnline ? 1 : 0,
        isOnline ? 1 : 0,
        isOnline ? 1 : 0,
        req.params.id,
        req.params.id
    ]
);

        connection.release();
        res.json({ success: true });
    } catch (e) {
        res.status(500).send(e.message);
    }
});

app.patch('/api/interpreters/:id/status', authenticateToken, requireSelfOrRoles(['manager', 'super_admin']), async (req, res) => {
    const { deactivated } = req.body;
    try {
        const connection = await pool.getConnection();
        if (deactivated !== undefined) {
            await connection.execute('UPDATE interpreters SET deactivated = ? WHERE id = ? OR interpreterId = ?', [deactivated, req.params.id, req.params.id]);
        }
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// --- 15. Support Call Management Routes ---
app.get('/api/support/calls', authenticateToken, async (req, res) => {
    try {
        const connection = await pool.getConnection();
        // Join with clients table to get the client's name for display
        const [rows] = await connection.execute(`
            SELECT sc.*, c.name as clientName 
            FROM support_calls sc
            LEFT JOIN clients c ON sc.client_id = c.id
            ORDER BY sc.timestamp DESC
        `);
        connection.release();
        res.json(rows);
    } catch (e) {
        console.error("Error fetching support call history:", e);
        res.json([]);
    }
});

app.get('/api/support/calls/:id', authenticateToken, async (req, res) => {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.execute("SELECT * FROM support_calls WHERE id = ?", [req.params.id]);
        connection.release();
        if (rows.length > 0) res.json(rows[0]);
        else res.status(404).json({ message: 'Call not found' });
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/support/calls/:id/accept', authenticateToken, async (req, res) => {
    // Logic to accept support call
    const { managerId, offer } = req.body;
    try {
        const connection = await pool.getConnection();
        // Set start_time to current time when call is accepted/connected
        await connection.execute('UPDATE support_calls SET status = ?, manager_id = ?, offer = ?, start_time = ? WHERE id = ?', ['active', managerId, JSON.stringify(offer), Date.now(), req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/support/calls/:id/answer', authenticateToken, async (req, res) => {
    const { answer } = req.body;
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE support_calls SET answer = ? WHERE id = ?', [JSON.stringify(answer), req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/support/calls/:id/reject', authenticateToken, async (req, res) => {
    // Logic to reject support call
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE support_calls SET status = ? WHERE id = ?', ['rejected', req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/support/calls/:id/end', authenticateToken, async (req, res) => {
    // Logic to end support call and calculate duration
    try {
        const endTime = Date.now();
        const connection = await pool.getConnection();
        // Calculate duration in seconds: (endTime - startTime) / 1000
        await connection.execute('UPDATE support_calls SET status = ?, end_time = ?, duration = ROUND((? - start_time) / 1000) WHERE id = ?', ['completed', endTime, endTime, req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.patch('/api/support/calls/:id/cancel', authenticateToken, async (req, res) => {
    // Logic to cancel support call from client side
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE support_calls SET status = ? WHERE id = ?', ['cancelled', req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/support/calls/:id/transfer', authenticateToken, async (req, res) => {
    // Logic to transfer support call
    const { targetManagerId } = req.body;
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE support_calls SET manager_id = ? WHERE id = ?', [targetManagerId, req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.post('/api/support/calls/:id/release', authenticateToken, async (req, res) => {
    // Logic to release support call back to queue
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE support_calls SET status = ?, manager_id = NULL WHERE id = ?', ['ringing', req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// --- 16. Missing Reporting & Billing Routes ---
app.get(
    '/api/reports/escalations',
    authenticateToken,
    requireRoles('manager', 'super_admin', 'workforce', 'recruiter'),
    async (req, res) => {
        let connection;

        try {
            connection = await pool.getConnection();

            const startDate = String(req.query.startDate || '').trim();
            const endDate = String(req.query.endDate || '').trim();

            const where = [`e.status IN ('resolved', 'closed')`];
            const params = [];

            if (startDate) {
                where.push('DATE(COALESCE(e.resolved_at, e.updated_at, e.created_at)) >= ?');
                params.push(startDate);
            }

            if (endDate) {
                where.push('DATE(COALESCE(e.resolved_at, e.updated_at, e.created_at)) <= ?');
                params.push(endDate);
            }

            const [rows] = await connection.execute(
                `SELECT
                    e.id,
                    e.escalationId,
                    e.call_id,
                    e.appointment_id,
                    e.client_id,
                    e.interpreter_id,
                    e.client_name,
                    e.interpreter_name,
                    e.language,
                    e.reason,
                    e.details,
                    e.severity,
                    e.status,
                    e.source,
                    e.manager_id,
                    m.name AS manager_name,
                    e.created_at,
                    e.updated_at,
                    e.acknowledged_at,
                    e.resolved_at
                 FROM escalations e
                 LEFT JOIN managers m
                   ON CAST(e.manager_id AS CHAR) = CAST(m.id AS CHAR)
                   OR CAST(e.manager_id AS CHAR) = CAST(m.managerId AS CHAR)
                 WHERE ${where.join(' AND ')}
                 ORDER BY COALESCE(e.resolved_at, e.updated_at, e.created_at) DESC`,
                params
            );

            return res.json(rows);
        } catch (e) {
            console.error('Reports escalations fetch error:', e);
            return res.status(500).json([]);
        } finally {
            if (connection) connection.release();
        }
    }
);
app.get('/api/billing/overview', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [rows] = await connection.execute(`
            SELECT
                c.id AS clientDbId,
                c.clientId,
                c.name AS clientName,
                COALESCE(c.talk_rate_per_minute, 0) AS rate,
                COALESCE((
                    SELECT ROUND(SUM(
                        CASE
                            WHEN ca.status = 'completed'
                                 AND ca.start_time IS NOT NULL
                                 AND ca.end_time IS NOT NULL
                            THEN GREATEST(TIMESTAMPDIFF(SECOND, FROM_UNIXTIME(ca.start_time / 1000), FROM_UNIXTIME(ca.end_time / 1000)), 0) / 60
                            ELSE 0
                        END
                    ), 2)
                    FROM calls ca
                    WHERE CAST(ca.client_id AS CHAR) = CAST(c.clientId AS CHAR)
                       OR CAST(ca.client_id AS CHAR) = CAST(c.id AS CHAR)
                ), 0) AS talkTimeMinutes,
                COALESCE((
                    SELECT ROUND(SUM(CASE WHEN i.status = 'Unpaid' THEN i.amount ELSE 0 END), 2)
                    FROM invoices i
                    WHERE i.client_db_id = c.id OR i.client_public_id = c.clientId
                ), 0) AS totalDue,
                CASE
                    WHEN COALESCE((
                        SELECT SUM(CASE WHEN i.status = 'Unpaid' THEN 1 ELSE 0 END)
                        FROM invoices i
                        WHERE i.client_db_id = c.id OR i.client_public_id = c.clientId
                    ), 0) > 0 THEN 'Unpaid'
                    ELSE 'Paid'
                END AS status
            FROM clients c
            ORDER BY c.name ASC
        `);

        res.json(rows);
    } catch (e) {
        console.error('Billing overview error:', e);
        res.json([]);
    } finally {
        if (connection) connection.release();
    }
});

app.get('/api/billing/:clientId', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [clientRows] = await connection.execute(
            `SELECT id, clientId, name, COALESCE(talk_rate_per_minute, 0) AS rate
             FROM clients
             WHERE id = ? OR clientId = ?
             LIMIT 1`,
            [req.params.clientId, req.params.clientId]
        );

        if (!clientRows.length) {
            return res.status(404).json({ message: 'Client not found' });
        }

        const client = clientRows[0];

        const [invoiceRows] = await connection.execute(
            `SELECT
                id,
                invoiceId,
                amount,
                status,
                created_at,
                completed_at,
                talk_time_minutes,
                rate_per_minute,
                notes
             FROM invoices
             WHERE client_db_id = ? OR client_public_id = ?
             ORDER BY created_at DESC`,
            [client.id, client.clientId]
        );

        const [lastPaidRows] = await connection.execute(
            `SELECT amount
             FROM invoices
             WHERE (client_db_id = ? OR client_public_id = ?)
               AND status = 'Paid'
             ORDER BY completed_at DESC, created_at DESC
             LIMIT 1`,
            [client.id, client.clientId]
        );

        const totalDue = invoiceRows
            .filter(inv => String(inv.status || '').toLowerCase() !== 'paid')
            .reduce((sum, inv) => sum + Number(inv.amount || 0), 0);

        const totalTalkTime = invoiceRows.reduce((sum, inv) => sum + Number(inv.talk_time_minutes || 0), 0);

        res.json({
            current: {
                talkTimeMinutes: Number(totalTalkTime.toFixed(2)),
                rate: Number(client.rate || 0),
                totalDue: Number(totalDue.toFixed(2)),
                lastPaymentAmount: Number(lastPaidRows[0]?.amount || 0).toFixed(2)
            },
            invoices: invoiceRows.map(inv => ({
                dbId: inv.id,
                id: inv.invoiceId,
                date: inv.created_at,
                amount: inv.amount,
                status: inv.status,
                talkTimeMinutes: inv.talk_time_minutes,
                rate: inv.rate_per_minute,
                notes: inv.notes
            }))
        });
    } catch (e) {
        console.error('Client billing fetch error:', e);
        res.status(500).send(e.message);
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/invoices', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const requesterId = String(req.user?.id || '').trim();
        const requesterRole = String(req.user?.role || '').trim().toLowerCase();

        let query = `
            SELECT
                id,
                invoiceId,
                client_db_id,
                client_public_id,
                client_name,
                amount,
                rate_per_minute,
                talk_time_minutes,
                status,
                notes,
                created_at,
                completed_at,
                created_by_manager_id,
                created_by_role
            FROM invoices
        `;
        let params = [];

        if (requesterRole === 'super_admin') {
            query += ` ORDER BY created_at DESC, id DESC`;
        } else {
            query += `
                WHERE created_by_manager_id = ?
                ORDER BY created_at DESC, id DESC
            `;
            params.push(requesterId);
        }

        const [rows] = await connection.execute(query, params);
        return res.json(rows);
    } catch (e) {
        console.error('Fetch invoices error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to fetch invoices.'
        });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/invoices', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        const {
            clientDbId,
            amount,
            talkTimeMinutes,
            ratePerMinute,
            notes,
            status
        } = req.body || {};

        const finalAmount = Number(amount || 0);
        const finalTalk = Number(talkTimeMinutes || 0);
        const finalRate = Number(ratePerMinute || 0);
        const finalStatus = String(status || 'Unpaid').toLowerCase() === 'paid' ? 'Paid' : 'Unpaid';

        if (!clientDbId) {
            return res.status(400).json({ success: false, message: 'Client is required.' });
        }

        if (!Number.isFinite(finalAmount) || finalAmount < 0) {
            return res.status(400).json({ success: false, message: 'Valid invoice amount is required.' });
        }

        if (!Number.isFinite(finalTalk) || finalTalk < 0) {
            return res.status(400).json({ success: false, message: 'Valid talk time is required.' });
        }

        if (!Number.isFinite(finalRate) || finalRate < 0) {
            return res.status(400).json({ success: false, message: 'Valid rate per minute is required.' });
        }

        connection = await pool.getConnection();

        const [clientRows] = await connection.execute(
            `SELECT id, clientId, name
             FROM clients
             WHERE id = ? OR clientId = ?
             LIMIT 1`,
            [clientDbId, clientDbId]
        );

        if (!clientRows.length) {
            return res.status(404).json({ success: false, message: 'Client not found.' });
        }

        const client = clientRows[0];
        const invoiceId = `INV-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const completedAt = finalStatus === 'Paid' ? new Date() : null;

        const creatorId = String(req.user?.id || '').trim();
const creatorRole = String(req.user?.role || '').trim().toLowerCase();

const [insertResult] = await connection.execute(
    `INSERT INTO invoices
    (
        invoiceId,
        client_db_id,
        client_public_id,
        client_name,
        amount,
        rate_per_minute,
        talk_time_minutes,
        status,
        notes,
        completed_at,
        created_by_manager_id,
        created_by_role
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
        invoiceId,
        client.id,
        client.clientId,
        client.name,
        Number(finalAmount.toFixed(2)),
        Number(finalRate.toFixed(2)),
        Number(finalTalk.toFixed(2)),
        finalStatus,
        notes || null,
        completedAt,
        creatorId || null,
        creatorRole || null
    ]
);

        const [rows] = await connection.execute(
            `SELECT
                id,
                invoiceId,
                client_db_id,
                client_public_id,
                client_name,
                amount,
                rate_per_minute,
                talk_time_minutes,
                status,
                notes,
                created_at,
                completed_at
             FROM invoices
             WHERE id = ?
             LIMIT 1`,
            [insertResult.insertId]
        );

        return res.json({
            success: true,
            invoice: rows[0] || null
        });
    } catch (e) {
        console.error('Create invoice error:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Failed to create invoice.'
        });
    } finally {
        if (connection) connection.release();
    }
});

app.patch('/api/invoices/client/:clientId/status', authenticateToken, requireRoles('manager', 'super_admin'), async (req, res) => {
    let connection;

    try {
        const requestedStatus = String(req.body?.status || '').toLowerCase() === 'paid' ? 'Paid' : 'Unpaid';

        connection = await pool.getConnection();

        const [clientRows] = await connection.execute(
            `SELECT id, clientId
             FROM clients
             WHERE id = ? OR clientId = ?
             LIMIT 1`,
            [req.params.clientId, req.params.clientId]
        );

        if (!clientRows.length) {
            return res.status(404).json({ success: false, message: 'Client not found.' });
        }

        const client = clientRows[0];

        await connection.execute(
            `UPDATE invoices
             SET status = ?, completed_at = ?
             WHERE client_db_id = ? OR client_public_id = ?`,
            [
                requestedStatus,
                requestedStatus === 'Paid' ? new Date() : null,
                client.id,
                client.clientId
            ]
        );

        return res.json({ success: true });
    } catch (e) {
        console.error('Client invoice status update error:', e);
        return res.status(500).json({ success: false, message: e.message });
    } finally {
        if (connection) connection.release();
    }
});

app.patch('/api/invoices/:id/status', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        const requestedStatus = String(req.body?.status || '').toLowerCase() === 'paid' ? 'Paid' : 'Unpaid';

        connection = await pool.getConnection();

        const [invoiceRows] = await connection.execute(
            `SELECT * FROM invoices WHERE id = ? LIMIT 1`,
            [req.params.id]
        );

        if (!invoiceRows.length) {
            return res.status(404).json({ success: false, message: 'Invoice not found.' });
        }

        await connection.execute(
            `UPDATE invoices
             SET status = ?, completed_at = ?
             WHERE id = ?`,
            [
                requestedStatus,
                requestedStatus === 'Paid' ? new Date() : null,
                req.params.id
            ]
        );

        return res.json({ success: true });
    } catch (e) {
        console.error('Invoice status update error:', e);
        return res.status(500).json({ success: false, message: e.message });
    } finally {
        if (connection) connection.release();
    }
});


app.patch('/api/interpreters/:id/rates', authenticateToken, requireRoles('manager', 'super_admin', 'workforce', 'recruiter'), async (req, res) => {
    let connection;

    try {
        const { id } = req.params;
        const { payRateMinute, payRateHour } = req.body || {};

        const minuteRate = payRateMinute === null ? null : Number(payRateMinute || 0);
        const hourRate = payRateHour === null ? null : Number(payRateHour || 0);

        if (
            (minuteRate !== null && Number.isNaN(minuteRate)) ||
            (hourRate !== null && Number.isNaN(hourRate))
        ) {
            return res.status(400).json({ message: 'Rates must be valid numbers.' });
        }

        connection = await pool.getConnection();

        const [result] = await connection.execute(
            `UPDATE interpreters
             SET pay_rate_minute = ?, pay_rate_hour = ?
             WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?`,
            [minuteRate || 0, hourRate || 0, String(id), String(id)]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Interpreter not found.' });
        }

        return res.json({
            success: true,
            pay_rate_minute: minuteRate || 0,
            pay_rate_hour: hourRate || 0
        });
    } catch (error) {
        console.error('Save interpreter rates error:', error);
        return res.status(500).json({
            message: error.message || 'Failed to save interpreter rates.'
        });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/interpreters/:id/appointments', authenticateToken, requireSelfOrRoles(['manager', 'super_admin', 'workforce', 'recruiter']), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        await autoCompleteExternalAppointments(connection);
        const [interpRows] = await connection.execute(
    `SELECT id, interpreterId, name, permissions, pay_rate_minute, pay_rate_hour
     FROM interpreters
     WHERE id = ? OR interpreterId = ?
     LIMIT 1`,
    [req.params.id, req.params.id]
);

        if (interpRows.length === 0) {
            return res.status(404).json({ message: 'Interpreter not found' });
        }

        const interpreterDbId = String(interpRows[0].id || '').trim();

        const langs = await getInterpreterLanguageSet(connection, interpreterDbId);
        if (!langs.length) {
            return res.json([]);
        }

        const placeholders = langs.map(() => '?').join(',');

     
    const [rows] = await connection.execute(
    `SELECT 
        a.id,
        a.apptId,
        a.client_id,
        a.language,
        a.status,
        a.session_status,
        a.type,
        a.category,
        a.duration,
        a.timestamp,
        a.notes,
        a.timezone,
        a.meeting_link,
        a.assigned_interpreter_id,
        a.recurring_group_id,
        c.name AS client_name,
        c.clientId AS client_public_id,
        r.response_status AS interpreter_response_status,
        (
            SELECT ca.client_rating
            FROM calls ca
            WHERE ca.appointment_id = a.id
              AND ca.client_rating IS NOT NULL
            ORDER BY ca.id DESC
            LIMIT 1
        ) AS client_rating,
        COALESCE(call_stats.actual_duration_seconds, 0) AS actual_duration_seconds
     FROM appointments a
     LEFT JOIN clients c
       ON CAST(a.client_id AS CHAR) = CAST(c.id AS CHAR)
       OR CAST(a.client_id AS CHAR) = CAST(c.clientId AS CHAR)
     LEFT JOIN appointment_interpreter_responses r
       ON r.appointment_id = a.id
      AND CAST(r.interpreter_id AS CHAR) = ?
     LEFT JOIN (
         SELECT
             appointment_id,
             MAX(COALESCE(duration_seconds, 0)) AS actual_duration_seconds
         FROM calls
         WHERE appointment_id IS NOT NULL
         GROUP BY appointment_id
     ) call_stats
       ON call_stats.appointment_id = a.id
     WHERE
        (
            a.assigned_interpreter_id IS NULL
            AND LOWER(TRIM(COALESCE(a.language, ''))) IN (${placeholders})
            AND LOWER(TRIM(COALESCE(a.status, ''))) IN ('new', 'pending confirmation')
        )
        OR
        (
            CAST(a.assigned_interpreter_id AS CHAR) = ?
            AND LOWER(TRIM(COALESCE(a.status, ''))) IN ('scheduled', 'completed')
        )
     ORDER BY a.timestamp ASC`,
    [interpreterDbId, ...langs, interpreterDbId]
);

       const normalized = rows.map(row => {
    const actualSeconds = Number(row.actual_duration_seconds || 0);
    const scheduledMinutes = Number(row.duration || 0);
    const statusValue = String(row.status || '').trim().toLowerCase();
    const sessionStatusValue = String(row.session_status || '').trim().toLowerCase();

    const isCompleted =
        statusValue === 'completed' ||
        sessionStatusValue === 'completed' ||
        sessionStatusValue === 'ended';

    const fallbackSeconds =
        isCompleted && scheduledMinutes > 0
            ? scheduledMinutes * 60
            : 0;

    const finalActualDurationSeconds = actualSeconds > 0 ? actualSeconds : 0;

    const minuteRate = Number(interpRows[0]?.pay_rate_minute || 0);
const hourRate = Number(interpRows[0]?.pay_rate_hour || 0);

return {
    ...row,
    clientRating: row.client_rating ?? null,
    clientId: row.client_id ?? null,
    clientPublicId: row.client_public_id || row.client_id || null,
    assignedInterpreterId:
    row.assigned_interpreter_id === null ||
    row.assigned_interpreter_id === undefined ||
    String(row.assigned_interpreter_id).trim() === '' ||
    String(row.assigned_interpreter_id).trim() === '0'
    ? null
    : String(row.assigned_interpreter_id).trim(),
    recurringGroupId: row.recurring_group_id ?? null,
    meetingLink: row.meeting_link || null,
    clientId: row.client_id ?? null,
    clientPublicId: row.client_public_id || null,
    clientName: row.client_name || 'Unknown Client',
    interpreterResponseStatus: row.interpreter_response_status || null,
    actualDurationSeconds: finalActualDurationSeconds,
    actualDuration: formatSecondsToHHMMSS(finalActualDurationSeconds),
    pay_rate_minute: minuteRate,
    pay_rate_hour: hourRate
};
});

const permissionFiltered = normalized.filter(row => {
    const hasTypeCategoryPermission = interpreterHasAppointmentPermission(
        interpRows[0],
        row.type,
        row.category
    );

    if (!hasTypeCategoryPermission) {
        return false;
    }

    if (
        row.assignedInterpreterId &&
        String(row.assignedInterpreterId).trim() !== '' &&
        String(row.assignedInterpreterId).trim() !== interpreterDbId
    ) {
        return false;
    }

    return true;
});

res.json(permissionFiltered);


    } catch (e) {
        console.error('Fetch interpreter appointments error:', e);
        res.status(500).json([]);
    } finally {
        if (connection) connection.release();
    }
});



app.post('/api/appointments/:id/interpreter-accept', authenticateToken, requireRoles('interpreter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const interpreter = await getInterpreterRecord(connection, req.user.id);
        if (!interpreter) {
            return res.status(404).json({ message: 'Interpreter not found.' });
        }

        await autoCompleteExternalAppointments(connection);
        const [apptRows] = await connection.execute(
            `SELECT * FROM appointments WHERE id = ? OR apptId = ? LIMIT 1`,
            [req.params.id, req.params.id]
        );

        if (!apptRows.length) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const appointment = apptRows[0];

        if (appointment.assigned_interpreter_id) {
            return res.status(400).json({ message: 'Appointment has already been confirmed with another interpreter.' });
        }

        const langs = await getInterpreterLanguageSet(connection, interpreter.id);
        if (!langs.includes(normalizeLanguage(appointment.language))) {
            return res.status(400).json({ message: 'Interpreter language does not match appointment.' });
        }

        const appointmentCategory = normalizeServiceCategory(appointment.category, appointment.language);

if (!interpreterHasAppointmentPermission(interpreter, appointment.type, appointmentCategory)) {
    return res.status(403).json({
        message: 'You do not have permission to accept this appointment.'
    });
}

        await connection.execute(
            `INSERT INTO appointment_interpreter_responses
             (appointment_id, interpreter_id, response_status, responded_at)
             VALUES (?, ?, 'accepted', ?)
             ON DUPLICATE KEY UPDATE
             response_status = 'accepted',
             responded_at = VALUES(responded_at)`,
            [appointment.id, interpreter.id, Date.now()]
        );

        await connection.execute(
            `UPDATE appointments
             SET status = 'Pending Confirmation'
             WHERE id = ?
               AND LOWER(TRIM(COALESCE(status, ''))) = 'new'`,
            [appointment.id]
        );

        res.json({ success: true, message: 'Appointment accepted successfully.' });
    } catch (e) {
        console.error('Interpreter accept appointment error:', e);
        res.status(500).json({ message: e.message });
    } finally {
        if (connection) connection.release();
    }
});

app.get('/api/appointments/:id/interpreter-responses', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const [apptRows] = await connection.execute(
            `SELECT * FROM appointments WHERE id = ? OR apptId = ? LIMIT 1`,
            [req.params.id, req.params.id]
        );

        if (!apptRows.length) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const appointment = apptRows[0];
        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();

        const isOwner = String(appointment.client_id || '').trim() === userId;
        if (!(isOwner || isManagerRole(role))) {
            return res.status(403).json({ message: 'Forbidden' });
        }

       const [rows] = await connection.execute(
    `SELECT
        r.id,
        r.response_status,
        r.responded_at,
        i.id AS interpreterDbId,
        i.interpreterId,
        i.name,
        i.photoURL
     FROM appointment_interpreter_responses r
     INNER JOIN interpreters i
       ON r.interpreter_id = i.id
     WHERE r.appointment_id = ?
       AND r.response_status = 'accepted'
     ORDER BY r.responded_at ASC`,
    [appointment.id]
);

const normalizedRows = rows.map(row => ({
    ...row,
    photoURL: toPublicFileUrl(req, row.photoURL)
}));

res.json(normalizedRows);} 

catch (e) {
        console.error('Fetch interpreter responses error:', e);
        res.status(500).json({ message: e.message });
    } finally {
        if (connection) connection.release();
    }
});

app.post('/api/appointments/:id/select-interpreter', authenticateToken, async (req, res) => {
    const { interpreterId } = req.body || {};
    let connection;

    try {
        if (!interpreterId) {
            return res.status(400).json({ message: 'interpreterId is required.' });
        }

        connection = await pool.getConnection();

        const [apptRows] = await connection.execute(
            `SELECT * FROM appointments WHERE id = ? OR apptId = ? LIMIT 1`,
            [req.params.id, req.params.id]
        );

        if (!apptRows.length) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const appointment = apptRows[0];
        const role = normalizeRole(req.user.role);
        const userId = String(req.user.id || '').trim();

        const isOwner =
            String(appointment.client_id || '').trim() === userId;

        if (!(isOwner || isManagerRole(role))) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const interpreter = await getInterpreterRecord(connection, interpreterId);
        if (!interpreter) {
            return res.status(404).json({ message: 'Interpreter not found.' });
        }

        const [acceptedRows] = await connection.execute(
            `SELECT id
             FROM appointment_interpreter_responses
             WHERE appointment_id = ?
               AND interpreter_id = ?
               AND response_status = 'accepted'
             LIMIT 1`,
            [appointment.id, interpreter.id]
        );

        if (!acceptedRows.length) {
            return res.status(400).json({ message: 'This interpreter has not accepted the appointment.' });
        }

        await connection.beginTransaction();

        await connection.execute(
            `UPDATE appointments
             SET assigned_interpreter_id = ?, status = 'Scheduled'
             WHERE id = ?`,
            [interpreter.id, appointment.id]
        );

        await connection.execute(
            `DELETE FROM appointment_interpreter_responses
             WHERE appointment_id = ?
               AND interpreter_id <> ?`,
            [appointment.id, interpreter.id]
        );

        await connection.commit();

        res.json({
            success: true,
            message: 'Appointment confirmed successfully.'
        });
    } catch (e) {
        if (connection) {
            try { await connection.rollback(); } catch (_) {}
        }
        console.error('Select interpreter for appointment error:', e);
        res.status(500).json({ message: e.message });
    } finally {
        if (connection) connection.release();
    }
});



app.delete('/api/interpreters/:id', authenticateToken, authorizeRole(['super_admin', 'manager']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('DELETE FROM interpreters WHERE id = ? OR interpreterId = ?', [req.params.id, req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// Clients: Delete
app.delete('/api/clients/:id', authenticateToken, authorizeRole(['super_admin', 'manager']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('DELETE FROM clients WHERE id = ? OR clientId = ?', [req.params.id, req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// Managers: Delete
app.delete('/api/managers/:id', authenticateToken, authorizeRole(['super_admin']), async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.execute('DELETE FROM managers WHERE id = ? OR managerId = ?', [req.params.id, req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

// Appointments: Create, Update, Delete
app.post('/api/appointments', authenticateToken, requireRoles('client'), async (req, res) => {
    const appt = req.body || {};
    let connection;

    try {
        const requesterId = String(req.user?.id || '').trim();
        const bodyClientId = String(appt.clientId || '').trim();
        const assignedInterpreterId = String(appt.assignedInterpreterId || '').trim();
        const recurringGroupId = String(appt.recurringGroupId || '').trim();

        if (!bodyClientId || !appt.language || !appt.type || !appt.category || !appt.timestamp) {
            return res.status(400).json({ message: 'Missing required appointment fields.' });
        }

        const meetingLink = String(appt.meetingLink || '').trim() || null;

        if (meetingLink) {
            try {
                const parsed = new URL(meetingLink);
                if (!['http:', 'https:'].includes(parsed.protocol)) {
                    return res.status(400).json({ message: 'Meeting link must start with http:// or https://.' });
                }
            } catch {
                return res.status(400).json({ message: 'Invalid meeting link.' });
            }
        }

        connection = await pool.getConnection();

        const [clientRows] = await connection.execute(
            `SELECT id, clientId, name
             FROM clients
             WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
             LIMIT 1`,
            [bodyClientId, bodyClientId]
        );

        if (!clientRows.length) {
            return res.status(404).json({ message: 'Client account not found.' });
        }

        const clientRow = clientRows[0];
        const clientDbId = String(clientRow.id || '').trim();
        const clientPublicId = String(clientRow.clientId || '').trim();

        if (requesterId !== clientDbId && requesterId !== clientPublicId) {
            return res.status(403).json({ message: 'Access denied' });
        }

        let interpreterDbId = null;

        if (assignedInterpreterId) {
            const [interpRows] = await connection.execute(
                `SELECT id, interpreterId, name, permissions
                 FROM interpreters
                 WHERE CAST(id AS CHAR) = ? OR CAST(interpreterId AS CHAR) = ?
                 LIMIT 1`,
                [assignedInterpreterId, assignedInterpreterId]
            );

            if (!interpRows.length) {
                return res.status(404).json({ message: 'Selected interpreter not found.' });
            }

            const interpreter = interpRows[0];

            if (!interpreterHasAppointmentPermission(interpreter, appt.type, appt.category)) {
                return res.status(400).json({ message: 'Selected interpreter is not permitted for this appointment type/category.' });
            }

            interpreterDbId = String(interpreter.id || '').trim();
        }

        const status = interpreterDbId ? 'Pending Confirmation' : 'New';

        const [result] = await connection.execute(
            `INSERT INTO appointments
            (
                apptId,
                client_id,
                language,
                status,
                type,
                category,
                duration,
                timestamp,
                notes,
                timezone,
                meeting_link,
                assigned_interpreter_id,
                recurring_group_id
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                String(appt.apptId || '').trim() || Math.floor(Math.random() * 1000000).toString(),
                clientDbId,
                String(appt.language || '').trim(),
                status,
                String(appt.type || '').trim(),
                String(appt.category || '').trim(),
                Number(appt.duration || 30),
                Number(appt.timestamp),
                String(appt.notes || '').trim() || null,
                String(appt.timezone || 'UTC').trim(),
                meetingLink,
                interpreterDbId || null,
                recurringGroupId || null
            ]
        );

        return res.json({
            success: true,
            id: result.insertId,
            message: interpreterDbId
                ? 'Appointment created and sent to the selected interpreter.'
                : 'Appointment created successfully and made available to matching interpreters.'
        });
    } catch (e) {
        console.error('Create appointment error:', e);
        return res.status(500).json({ message: e.message || 'Failed to create appointment.' });
    } finally {
        if (connection) connection.release();
    }
});

app.patch('/api/appointments/:id', authenticateToken, async (req, res) => {
    const { status } = req.body;
    try {
        const connection = await pool.getConnection();
        await connection.execute('UPDATE appointments SET status = ? WHERE id = ? OR apptId = ?', [status, req.params.id, req.params.id]);
        connection.release();
        res.json({ success: true });
    } catch (e) { res.status(500).send(e.message); }
});

app.delete('/api/appointments/:id', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const appointment = await getAppointmentByAnyId(connection, req.params.id);
        if (!appointment) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const role = normalizeRole(req.user?.role);
        const requesterId = String(req.user?.id || '').trim();
        const clientOwnerId = String(appointment.client_id || '').trim();

        const allowed =
            isManagerRole(role) ||
            requesterId === clientOwnerId;

        if (!allowed) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        await connection.execute(
            `DELETE FROM appointments WHERE id = ?`,
            [appointment.id]
        );

        return res.json({ success: true, message: 'Appointment cancelled.' });
    } catch (e) {
        console.error('Cancel appointment error:', e);
        return res.status(500).json({ message: e.message || 'Failed to cancel appointment.' });
    } finally {
        if (connection) connection.release();
    }
});


app.post('/api/appointments/:id/client-join', authenticateToken, requireRoles('client'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const appointment = await getAppointmentByAnyId(connection, req.params.id);
        if (!appointment) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const userId = String(req.user.id || '').trim();

const [clientRows] = await connection.execute(
    `SELECT id, clientId
     FROM clients
     WHERE CAST(id AS CHAR) = ? OR CAST(clientId AS CHAR) = ?
     LIMIT 1`,
    [appointment.client_id, appointment.client_id]
);

if (!clientRows.length) {
    return res.status(404).json({ message: 'Client account not found for this appointment.' });
}

const ownerDbId = String(clientRows[0].id || '').trim();
const ownerPublicId = String(clientRows[0].clientId || '').trim();

if (userId !== ownerDbId && userId !== ownerPublicId) {
    return res.status(403).json({ message: 'Forbidden' });
}

        if (String(appointment.status || '').trim().toLowerCase() !== 'scheduled') {
            return res.status(400).json({ message: 'Only scheduled appointments can be joined.' });
        }

        const clientRecord = await getClientRecord(connection, userId);
        const call = await createAppointmentCallIfMissing(connection, appointment, clientRecord);

        await connection.execute(
            `UPDATE calls
             SET client_id = ?,
                 appointment_id = ?,
                 language = COALESCE(language, ?),
                 service_category = COALESCE(service_category, ?),
                 user_timezone = COALESCE(user_timezone, ?),
                 type = COALESCE(type, ?),
                 client_name = COALESCE(client_name, ?),
                 rejected_by = NULL
             WHERE id = ?`,
            [
                userId,
                appointment.id,
                appointment.language || null,
                appointment.category || 'Scheduled Appointment',
                appointment.timezone || 'UTC',
                normalizeAppointmentType(appointment.type),
                clientRecord?.name || 'Scheduled Client',
                call.id
            ]
        );

        await connection.execute(
            `UPDATE appointments
             SET client_joined_at = ?,
                 session_status = CASE
                    WHEN interpreter_joined_at IS NOT NULL THEN 'active'
                    ELSE 'client_waiting'
                 END,
                 interpreter_join_status = 'approved'
             WHERE id = ?`,
            [Date.now(), appointment.id]
        );

        const updatedAppointment = await getAppointmentByAnyId(connection, appointment.id);
        const wantsVideo = normalizeAppointmentType(updatedAppointment.type) === 'VRI';

        return res.json({
            success: true,
            appointmentId: updatedAppointment.id,
            callId: call.id,
            wantsVideo,
            sessionStatus: updatedAppointment.interpreter_joined_at ? 'active' : 'client_waiting'
        });
    } catch (e) {
        console.error('Client join appointment error:', e);
        return res.status(500).json({ message: e.message || 'Failed to join appointment.' });
    } finally {
        if (connection) connection.release();
    }
});


app.get('/api/appointments/:id/join-state', authenticateToken, async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const appointmentAnyId = String(req.params.id || '').trim();
        const userId = String(req.user.id || '').trim();
        const role = String(req.user.role || '').trim().toLowerCase();

        const [apptRows] = await connection.execute(
            `SELECT id, apptId, client_id, assigned_interpreter_id, status, type,
                    session_status, interpreter_join_status, interpreter_requested_at,
                    join_call_id, client_joined_at, interpreter_joined_at
             FROM appointments
             WHERE id = ? OR apptId = ?
             LIMIT 1`,
            [appointmentAnyId, appointmentAnyId]
        );

        if (!apptRows.length) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const appointment = apptRows[0];

        const isClient =
            role === 'client' &&
            String(appointment.client_id || '').trim() === userId;

        const isInterpreter =
            role === 'interpreter' &&
            String(appointment.assigned_interpreter_id || '').trim() === userId;

        if (!isClient && !isInterpreter) {
            return res.status(403).json({ message: 'Unauthorized for this appointment.' });
        }

        let call = null;

        if (appointment.join_call_id) {
            call = await fetchCallById(connection, appointment.join_call_id);
        }

        if (!call) {
            const [callRows] = await connection.execute(
                `SELECT id
                 FROM calls
                 WHERE appointment_id = ?
                 ORDER BY id DESC
                 LIMIT 1`,
                [appointment.id]
            );

            if (callRows.length) {
                call = await fetchCallById(connection, callRows[0].id);
            }
        }

        const wantsVideo = normalizeAppointmentType(appointment.type) === 'VRI';

        return res.json({
            success: true,
            appointmentId: appointment.id,
            apptId: appointment.apptId,
            sessionStatus: appointment.session_status || '',
            interpreterJoinStatus: appointment.interpreter_join_status || 'approved',
            interpreterRequestedAt: appointment.interpreter_requested_at || null,
            clientJoinedAt: appointment.client_joined_at || null,
            interpreterJoinedAt: appointment.interpreter_joined_at || null,
            wantsVideo,
            type: wantsVideo ? 'VRI' : 'OPI',
            callId: call ? call.id : null,
            call
        });
    } catch (e) {
        console.error('Join state error:', e);
        return res.status(500).json({ message: e.message || 'Failed to load join state.' });
    } finally {
        if (connection) connection.release();
    }
});



app.post('/api/appointments/:id/interpreter-join', authenticateToken, requireRoles('interpreter'), async (req, res) => {
    let connection;

    try {
        connection = await pool.getConnection();

        const appointmentId = String(req.params.id || '').trim();
        const interpreterUserId = String(req.user.id || '').trim();

        const [apptRows] = await connection.execute(
            `SELECT id, apptId, client_id, assigned_interpreter_id, status, type, category, language, timestamp, timezone,
                    join_call_id, client_joined_at, interpreter_joined_at
             FROM appointments
             WHERE id = ? OR apptId = ?
             LIMIT 1`,
            [appointmentId, appointmentId]
        );

        if (!apptRows.length) {
            return res.status(404).json({ message: 'Appointment not found.' });
        }

        const appointment = apptRows[0];

        if (String(appointment.status || '').trim().toLowerCase() !== 'scheduled') {
            return res.status(400).json({ message: 'Appointment is not scheduled.' });
        }

        if (String(appointment.assigned_interpreter_id || '').trim() !== interpreterUserId) {
            return res.status(403).json({ message: 'Call not assigned to this interpreter.' });
        }

        const clientRecord = await getClientRecord(connection, appointment.client_id);
        if (!clientRecord) {
            return res.status(404).json({ message: 'Client not found for appointment.' });
        }

        const call = await createAppointmentCallIfMissing(connection, appointment, clientRecord);
        const wantsVideo = normalizeAppointmentType(appointment.type) === 'VRI';

        await connection.execute(
            `UPDATE calls
             SET client_id = ?,
                 interpreter_id = ?,
                 appointment_id = ?,
                 language = ?,
                 service_category = ?,
                 user_timezone = ?,
                 type = ?,
                 client_name = ?,
                 status = 'active',
                 rejected_by = NULL,
                 offer = NULL,
                 answer = NULL,
                 end_time = NULL,
                 duration_seconds = NULL,
                 queue_seconds = NULL,
                 hold_seconds = NULL,
                 conference_seconds = NULL,
                 start_time = NULL
             WHERE id = ?`,
            [
                String(appointment.client_id || '').trim(),
                interpreterUserId,
                appointment.id,
                appointment.language || null,
                appointment.category || 'Scheduled Appointment',
                appointment.timezone || 'UTC',
                normalizeAppointmentType(appointment.type),
                clientRecord.name || 'Scheduled Client',
                call.id
            ]
        );

        await connection.execute(
            `UPDATE appointments
             SET interpreter_joined_at = ?,
                 interpreter_join_status = 'approved',
                 session_status = CASE
                    WHEN client_joined_at IS NOT NULL THEN 'active'
                    ELSE 'interpreter_waiting'
                 END,
                 join_call_id = ?
             WHERE id = ?`,
            [Date.now(), call.id, appointment.id]
        );

        return res.json({
            success: true,
            message: 'Interpreter joined appointment successfully.',
            appointmentId: appointment.id,
            callId: call.id,
            wantsVideo,
            sessionStatus: appointment.client_joined_at ? 'active' : 'interpreter_waiting'
        });
    } catch (error) {
        console.error('Interpreter scheduled appointment join error:', error);
        return res.status(500).json({ message: error.message || 'Failed to start scheduled appointment call.' });
    } finally {
        if (connection) connection.release();
    }
});




// ============================
// HEALTH CHECK & SERVER START
// ============================

app.get("/api/health", (req,res)=>{
    res.json({status:"OK"});
});

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "login.html"));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});