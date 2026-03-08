// ============================================
// IP GUARD MIDDLEWARE
// Stronger auth endpoint rate limiting + IP blocking
// ============================================

const jwt = require('jsonwebtoken');
const db = require('../config/database');
const logService = require('../services/logService');
const { JWT_SECRET } = require('./auth');

const REQUEST_WINDOW_MS = parseInt(process.env.IP_GUARD_WINDOW_MS || '10000', 10);
const MAX_REQUESTS_PER_WINDOW = parseInt(process.env.IP_GUARD_MAX_REQUESTS || '120', 10);
const STRIKE_WINDOW_MS = parseInt(process.env.IP_GUARD_STRIKE_WINDOW_MS || '60000', 10);
const MAX_STRIKES_PER_WINDOW = parseInt(process.env.IP_GUARD_MAX_STRIKES || '18', 10);
const PAGE_VISIT_WINDOW_MS = parseInt(process.env.IP_GUARD_PAGE_VISIT_WINDOW_MS || '10000', 10);
const MAX_PAGE_VISITS = parseInt(process.env.IP_GUARD_MAX_PAGE_VISITS || '10', 10);
const PAGE_VISIT_BLOCK_MS = parseInt(process.env.IP_GUARD_PAGE_VISIT_BLOCK_MS || '864000000', 10);
const AUTH_WINDOW_MS = parseInt(process.env.IP_GUARD_AUTH_WINDOW_MS || '10000', 10);
const MAX_AUTH_FAILURES = parseInt(process.env.IP_GUARD_MAX_AUTH_FAILURES || '10', 10);
const AUTH_ROUTE_WINDOW_MS = parseInt(process.env.IP_GUARD_AUTH_ROUTE_WINDOW_MS || '10000', 10);
const MAX_AUTH_ROUTE_REQUESTS = parseInt(process.env.IP_GUARD_MAX_AUTH_ROUTE_REQUESTS || '10', 10);
const AUTH_ROUTE_BLOCK_MS = parseInt(process.env.IP_GUARD_AUTH_ROUTE_BLOCK_MS || '864000000', 10);
const BLOCK_DURATION_MS = parseInt(process.env.IP_GUARD_BLOCK_MS || '900000', 10);
const CLEANUP_INTERVAL_MS = parseInt(process.env.IP_GUARD_CLEANUP_INTERVAL_MS || '60000', 10);
const BLOCK_STATUS_CODE = 429;
const MAX_TRACKED_IPS = parseInt(process.env.IP_GUARD_MAX_TRACKED_IPS || '5000', 10);
const BLOCK_REDIRECT_URL = process.env.IP_GUARD_BLOCK_REDIRECT_URL || '/blocked-ip.html';
const BLOCK_STATUS_PATH = '/api/security/block-status';
const PERSISTENT_CACHE_MS = parseInt(process.env.IP_GUARD_PERSISTENT_CACHE_MS || '15000', 10);
const MANUAL_ADMIN_BLOCK_REASON = 'manual_admin_block';

const ipState = new Map();
const persistentBlockCache = new Map();
let lastCleanupAt = 0;

function normalizeIp(rawValue = '') {
    const value = String(rawValue || '')
        .split(',')[0]
        .trim()
        .replace(/^::ffff:/i, '');

    if (!value) return '';
    if (value === '::1') return '127.0.0.1';
    return value;
}

function getClientIp(req) {
    const requestIp = normalizeIp(
        req.ip ||
        req.socket?.remoteAddress ||
        req.connection?.remoteAddress ||
        ''
    );

    if (requestIp && !isLocalOrPrivateIp(requestIp)) {
        return requestIp;
    }

    const headerIp = normalizeIp(req.headers?.['x-client-public-ip'] || '');
    if (headerIp && !isLocalOrPrivateIp(headerIp)) {
        return headerIp;
    }

    const bodyIp = normalizeIp(req.body?.client_public_ip || '');
    if (bodyIp && !isLocalOrPrivateIp(bodyIp)) {
        return bodyIp;
    }

    return requestIp;
}

function normalizeEmail(value = '') {
    return String(value || '').trim().toLowerCase();
}

function getTokenFromRequest(req) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
        return authHeader.slice(7);
    }

    if (req.cookies?.token) {
        return req.cookies.token;
    }

    return '';
}

function isLocalOrPrivateIp(ip) {
    if (!ip) return true;
    if (ip === '127.0.0.1' || ip === 'localhost') return true;
    if (ip === '10.0.0.1' || ip.startsWith('10.')) return true;
    if (ip.startsWith('192.168.')) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    return false;
}

function resolveRedirectPath(target = '') {
    if (!target) return '';
    if (target.startsWith('/')) return target;

    try {
        return new URL(target).pathname;
    } catch (_) {
        return '';
    }
}

const BLOCK_REDIRECT_PATH = resolveRedirectPath(BLOCK_REDIRECT_URL);

function hasActiveBlockForIp(ip, now = Date.now()) {
    if (!ip) return false;

    const state = ipState.get(ip);
    if (state?.blockUntil > now) {
        return true;
    }

    const cached = persistentBlockCache.get(ip);
    return !!(cached?.blockUntil > now);
}

function shouldSkipGuard(req, ip, now = Date.now()) {
    if ((process.env.IP_GUARD_ENABLED || '1') !== '1') return true;
    if (!ip) return true;
    if ((process.env.IP_GUARD_SKIP_PRIVATE || '1') === '1' && isLocalOrPrivateIp(ip) && !hasActiveBlockForIp(ip, now)) return true;
    if (req.path === '/api/health') return true;
    if (req.path === BLOCK_STATUS_PATH) return true;
    if (BLOCK_REDIRECT_PATH && req.path === BLOCK_REDIRECT_PATH) return true;
    return false;
}

function hasStaticExtension(path = '') {
    return /\.[a-z0-9]+$/i.test(path);
}

function isTrackedPageVisit(req) {
    const method = (req.method || '').toUpperCase();
    const path = req.path || req.originalUrl || '';
    const accept = String(req.headers.accept || '').toLowerCase();

    if (method !== 'GET') return false;
    if (!path || path.startsWith('/api/')) return false;
    if (BLOCK_REDIRECT_PATH && path === BLOCK_REDIRECT_PATH) return false;
    if (hasStaticExtension(path)) return false;

    return accept.includes('text/html');
}

function isManualAdminBlock(reason = '') {
    return String(reason || '').trim() === MANUAL_ADMIN_BLOCK_REASON;
}

async function isAdminIdentityRequest(req) {
    const path = req.path || req.originalUrl || '';

    if (path === '/api/auth/login') {
        const email = normalizeEmail(req.body?.email);
        if (!email) {
            return false;
        }

        const [rows] = await db.execute(
            `SELECT role
             FROM users
             WHERE LOWER(email) = LOWER(?)
             LIMIT 1`,
            [email]
        );

        return rows[0]?.role === 'admin';
    }

    const token = getTokenFromRequest(req);
    if (!token) {
        return false;
    }

    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        const [rows] = await db.execute(
            `SELECT role, status
             FROM users
             WHERE id = ?
             LIMIT 1`,
            [decoded.userId]
        );

        if (!rows.length) {
            return false;
        }

        return rows[0].role === 'admin' && rows[0].status !== 'banned';
    } catch (_) {
        return false;
    }
}

function pruneList(values, threshold) {
    return values.filter(item => item.ts >= threshold);
}

function toSqliteDateTime(timestamp) {
    return new Date(timestamp).toISOString().slice(0, 19).replace('T', ' ');
}

function parseDbDateTime(value) {
    if (!value) return 0;
    const text = String(value).trim();
    if (!text) return 0;
    const normalized = text.includes('T') ? text : text.replace(' ', 'T');
    const parsed = Date.parse(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
    return Number.isNaN(parsed) ? 0 : parsed;
}

function isSensitiveAuthRoute(path = '') {
    return path === '/api/auth/login' || path === '/api/auth/register';
}

function ensureState(ip) {
    const existing = ipState.get(ip);
    if (existing) return existing;

    if (ipState.size >= MAX_TRACKED_IPS) {
        cleanupState(Date.now(), true);
    }

    const state = {
        requestHits: [],
        strikes: [],
        pageVisitHits: [],
        authFailures: [],
        authRouteHits: [],
        blockUntil: 0,
        blockedReason: '',
        lastSeenAt: 0,
        lastBlockedResponseAt: 0
    };

    ipState.set(ip, state);
    return state;
}

function cleanupPersistentCache(now = Date.now()) {
    persistentBlockCache.forEach((state, ip) => {
        const isExpired = !state.blockUntil || state.blockUntil <= now;
        const isStale = now - state.checkedAt > Math.max(PERSISTENT_CACHE_MS, AUTH_ROUTE_BLOCK_MS);
        if (isExpired || isStale) {
            persistentBlockCache.delete(ip);
        }
    });
}

function cleanupState(now = Date.now(), aggressive = false) {
    if (!aggressive && now - lastCleanupAt < CLEANUP_INTERVAL_MS) {
        return;
    }

    lastCleanupAt = now;
    cleanupPersistentCache(now);

    ipState.forEach((state, ip) => {
        state.requestHits = pruneList(state.requestHits, now - REQUEST_WINDOW_MS);
        state.strikes = pruneList(state.strikes, now - STRIKE_WINDOW_MS);
        state.pageVisitHits = pruneList(state.pageVisitHits, now - PAGE_VISIT_WINDOW_MS);
        state.authFailures = pruneList(state.authFailures, now - AUTH_WINDOW_MS);
        state.authRouteHits = pruneList(state.authRouteHits, now - AUTH_ROUTE_WINDOW_MS);

        const isIdle = state.lastSeenAt && now - state.lastSeenAt > Math.max(PAGE_VISIT_BLOCK_MS, AUTH_ROUTE_BLOCK_MS, STRIKE_WINDOW_MS);
        const blockExpired = !state.blockUntil || state.blockUntil <= now;
        const hasSignals = state.requestHits.length || state.strikes.length || state.pageVisitHits.length || state.authFailures.length || state.authRouteHits.length;

        if (blockExpired && !hasSignals && isIdle) {
            ipState.delete(ip);
        }
    });
}

function addStrike(state, now, points, reason, path) {
    for (let index = 0; index < points; index += 1) {
        state.strikes.push({ ts: now, reason, path });
    }
}

async function persistIpBlock(ip, reason, detail, blockUntilMs) {
    await db.execute(
        `INSERT INTO security_ip_blocks (ip, reason, detail, block_until, updated_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(ip) DO UPDATE SET
             reason = excluded.reason,
             detail = excluded.detail,
             block_until = excluded.block_until,
             updated_at = CURRENT_TIMESTAMP`,
        [ip, reason, detail, toSqliteDateTime(blockUntilMs)]
    );

    persistentBlockCache.set(ip, {
        checkedAt: Date.now(),
        blockUntil: blockUntilMs,
        reason,
        detail
    });
}

async function getPersistentIpBlock(ip, now = Date.now()) {
    const cached = persistentBlockCache.get(ip);
    if (cached && now - cached.checkedAt <= PERSISTENT_CACHE_MS) {
        if (cached.blockUntil > now) {
            return cached;
        }

        if (!cached.blockUntil) {
            return null;
        }
    }

    const [rows] = await db.execute(
        `SELECT reason, detail, block_until
         FROM security_ip_blocks
         WHERE ip = ?
         LIMIT 1`,
        [ip]
    );

    if (!rows.length) {
        persistentBlockCache.set(ip, {
            checkedAt: now,
            blockUntil: 0,
            reason: '',
            detail: ''
        });
        return null;
    }

    const blockUntil = parseDbDateTime(rows[0].block_until);
    if (!blockUntil || blockUntil <= now) {
        await db.execute('DELETE FROM security_ip_blocks WHERE ip = ?', [ip]);
        persistentBlockCache.set(ip, {
            checkedAt: now,
            blockUntil: 0,
            reason: '',
            detail: ''
        });
        return null;
    }

    const persistent = {
        checkedAt: now,
        blockUntil,
        reason: rows[0].reason || 'persistent_block',
        detail: rows[0].detail || ''
    };

    persistentBlockCache.set(ip, persistent);
    return persistent;
}

async function blockIp(ip, state, now, reason, meta = {}) {
    const durationMs = Number.isFinite(meta.durationMs) ? meta.durationMs : BLOCK_DURATION_MS;
    state.blockUntil = now + durationMs;
    state.blockedReason = reason;
    state.lastSeenAt = now;

    if (meta.persist) {
        await persistIpBlock(ip, reason, meta.detail || '', state.blockUntil);
    }

    logService.recordSecurity({
        action: 'ip_blocked',
        ip,
        reason,
        detail: meta.detail || '',
        path: meta.path || '',
        method: meta.method || '',
        blockUntil: new Date(state.blockUntil).toISOString()
    });
}

function blockIpTemporarily(ip, reason = 'manual_block', detail = '', durationMs = BLOCK_DURATION_MS) {
    const normalizedIp = normalizeIp(ip);
    if (!normalizedIp) return 0;

    const now = Date.now();
    const state = ensureState(normalizedIp);
    state.requestHits = [];
    state.strikes = [];
    state.pageVisitHits = [];
    state.authFailures = [];
    state.authRouteHits = [];
    state.blockUntil = now + durationMs;
    state.blockedReason = reason;
    state.lastSeenAt = now;

    return state.blockUntil;
}

function clearIpBlockState(ip) {
    const normalizedIp = normalizeIp(ip);
    if (!normalizedIp) return;

    persistentBlockCache.delete(normalizedIp);

    const state = ipState.get(normalizedIp);
    if (!state) {
        return;
    }

    state.requestHits = [];
    state.strikes = [];
    state.pageVisitHits = [];
    state.authFailures = [];
    state.authRouteHits = [];
    state.blockUntil = 0;
    state.blockedReason = '';
    state.lastSeenAt = Date.now();
}

async function maybeBlockByThreshold(ip, state, now, req) {
    if (state.pageVisitHits.length >= MAX_PAGE_VISITS) {
        await blockIp(ip, state, now, 'page_visit_rate_limit', {
            method: req.method,
            path: req.originalUrl,
            detail: `${state.pageVisitHits.length} page visits / ${PAGE_VISIT_WINDOW_MS}ms`,
            durationMs: PAGE_VISIT_BLOCK_MS,
            persist: true
        });
        return true;
    }

    if (state.authRouteHits.length >= MAX_AUTH_ROUTE_REQUESTS) {
        await blockIp(ip, state, now, 'auth_route_rate_limit', {
            method: req.method,
            path: req.originalUrl,
            detail: `${state.authRouteHits.length} auth requests / ${AUTH_ROUTE_WINDOW_MS}ms`,
            durationMs: AUTH_ROUTE_BLOCK_MS,
            persist: true
        });
        return true;
    }

    if (state.requestHits.length > MAX_REQUESTS_PER_WINDOW) {
        await blockIp(ip, state, now, 'burst_requests', {
            method: req.method,
            path: req.originalUrl,
            detail: `${state.requestHits.length} requests / ${REQUEST_WINDOW_MS}ms`
        });
        return true;
    }

    if (state.authFailures.length >= MAX_AUTH_FAILURES) {
        await blockIp(ip, state, now, 'auth_failures', {
            method: req.method,
            path: req.originalUrl,
            detail: `${state.authFailures.length} auth failures / ${AUTH_WINDOW_MS}ms`,
            durationMs: AUTH_ROUTE_BLOCK_MS,
            persist: true
        });
        return true;
    }

    if (state.strikes.length >= MAX_STRIKES_PER_WINDOW) {
        await blockIp(ip, state, now, 'suspicious_activity', {
            method: req.method,
            path: req.originalUrl,
            detail: `${state.strikes.length} strikes / ${STRIKE_WINDOW_MS}ms`
        });
        return true;
    }

    return false;
}

function sendBlockedResponse(req, res, ip, state, now) {
    if (now - state.lastBlockedResponseAt > 30000) {
        logService.recordSecurity({
            action: 'blocked_request',
            ip,
            reason: state.blockedReason || 'temporary_block',
            detail: `retry_after_ms=${Math.max(state.blockUntil - now, 0)}`
        });
        state.lastBlockedResponseAt = now;
    }

    const retryAfterSeconds = Math.max(Math.ceil((state.blockUntil - now) / 1000), 1);
    res.set('Retry-After', String(retryAfterSeconds));

    if (BLOCK_REDIRECT_URL) {
        return res.redirect(302, BLOCK_REDIRECT_URL);
    }

    return res.status(BLOCK_STATUS_CODE).json({
        success: false,
        message: 'IP tam thoi bi khoa do hoat dong bat thuong. Vui long thu lai sau.'
    });
}

async function classifyResponse(req, res, ip, state, startedAt) {
    const now = Date.now();
    const status = res.statusCode || 0;
    const path = req.originalUrl || req.path || '';
    const isAuthPath = path.startsWith('/api/auth');
    const isAdminPath = path.startsWith('/api/admin');

    if (status === 401 || status === 403) {
        const points = isAuthPath ? 4 : (isAdminPath ? 3 : 2);
        addStrike(state, now, points, 'unauthorized', path);
        if (isAuthPath) {
            state.authFailures.push({ ts: now, path });
        }
    } else if (status === 404 && path.startsWith('/api/')) {
        addStrike(state, now, 1, 'not_found_scan', path);
    } else if (status === 429) {
        addStrike(state, now, 2, 'rate_limited', path);
    } else if (status >= 500) {
        addStrike(state, now, 1, 'server_error', path);
    }

    state.requestHits = pruneList(state.requestHits, now - REQUEST_WINDOW_MS);
    state.strikes = pruneList(state.strikes, now - STRIKE_WINDOW_MS);
    state.pageVisitHits = pruneList(state.pageVisitHits, now - PAGE_VISIT_WINDOW_MS);
    state.authFailures = pruneList(state.authFailures, now - AUTH_WINDOW_MS);
    state.authRouteHits = pruneList(state.authRouteHits, now - AUTH_ROUTE_WINDOW_MS);
    state.lastSeenAt = now;

    if (await maybeBlockByThreshold(ip, state, now, req)) {
        logService.recordSecurity({
            action: 'ip_suspicion',
            ip,
            reason: state.blockedReason,
            method: req.method,
            path,
            detail: `status=${status}; duration_ms=${now - startedAt}`
        });
    }
}

async function applyPersistentBlockIfNeeded(ip, state, now) {
    const persistent = await getPersistentIpBlock(ip, now);
    if (!persistent) {
        return;
    }

    state.blockUntil = persistent.blockUntil;
    state.blockedReason = persistent.reason || 'persistent_block';
    state.lastSeenAt = now;
}

async function getIpBlockStatus(ip, now = Date.now()) {
    const normalizedIp = normalizeIp(ip);
    cleanupState(now);

    if (!normalizedIp) {
        return {
            active: false,
            ip: '',
            reason: '',
            detail: '',
            blockUntil: 0,
            retryAfterSeconds: 0
        };
    }

    const state = ipState.get(normalizedIp);
    if (state?.blockUntil > now) {
        return {
            active: true,
            ip: normalizedIp,
            reason: state.blockedReason || 'temporary_block',
            detail: '',
            blockUntil: state.blockUntil,
            retryAfterSeconds: Math.max(Math.ceil((state.blockUntil - now) / 1000), 1)
        };
    }

    const persistent = await getPersistentIpBlock(normalizedIp, now);
    if (persistent?.blockUntil > now) {
        return {
            active: true,
            ip: normalizedIp,
            reason: persistent.reason || 'persistent_block',
            detail: persistent.detail || '',
            blockUntil: persistent.blockUntil,
            retryAfterSeconds: Math.max(Math.ceil((persistent.blockUntil - now) / 1000), 1)
        };
    }

    return {
        active: false,
        ip: normalizedIp,
        reason: '',
        detail: '',
        blockUntil: 0,
        retryAfterSeconds: 0
    };
}

async function ipGuard(req, res, next) {
    const now = Date.now();
    cleanupState(now);

    const ip = getClientIp(req);
    req.clientIp = ip;

    if (shouldSkipGuard(req, ip, now)) {
        return next();
    }

    try {
        const state = ensureState(ip);
        state.requestHits = pruneList(state.requestHits, now - REQUEST_WINDOW_MS);
        state.strikes = pruneList(state.strikes, now - STRIKE_WINDOW_MS);
        state.pageVisitHits = pruneList(state.pageVisitHits, now - PAGE_VISIT_WINDOW_MS);
        state.authFailures = pruneList(state.authFailures, now - AUTH_WINDOW_MS);
        state.authRouteHits = pruneList(state.authRouteHits, now - AUTH_ROUTE_WINDOW_MS);
        state.lastSeenAt = now;

        if (state.blockUntil <= now) {
            await applyPersistentBlockIfNeeded(ip, state, now);
        }

        if (state.blockUntil > now && isManualAdminBlock(state.blockedReason)) {
            return sendBlockedResponse(req, res, ip, state, now);
        }

        if (await isAdminIdentityRequest(req)) {
            return next();
        }

        if (state.blockUntil > now) {
            return sendBlockedResponse(req, res, ip, state, now);
        }

        const path = req.originalUrl || req.path || '';
        state.requestHits.push({ ts: now, path });

        if (isTrackedPageVisit(req)) {
            state.pageVisitHits.push({ ts: now, path });
        }

        if (isSensitiveAuthRoute(path)) {
            state.authRouteHits.push({ ts: now, path });
        }

        if (await maybeBlockByThreshold(ip, state, now, req)) {
            return sendBlockedResponse(req, res, ip, state, now);
        }

        res.on('finish', () => {
            void classifyResponse(req, res, ip, state, now).catch(() => {
                // Ignore guard logging errors
            });
        });

        return next();
    } catch (error) {
        return next(error);
    }
}

module.exports = {
    ipGuard,
    getClientIp,
    getIpBlockStatus,
    normalizeIp,
    blockIpTemporarily,
    clearIpBlockState,
    MANUAL_ADMIN_BLOCK_REASON
};
