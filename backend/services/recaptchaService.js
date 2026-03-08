const { isIP } = require('node:net');
const fetch = require('node-fetch');
const logService = require('./logService');

const RECAPTCHA_VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';

function getSiteKey() {
    return String(process.env.RECAPTCHA_SITE_KEY || '').trim();
}

function getSecretKey() {
    return String(process.env.RECAPTCHA_SECRET_KEY || '').trim();
}

function isEnabled() {
    return Boolean(getSiteKey() && getSecretKey());
}

function shouldEnforceLocal() {
    const value = String(process.env.RECAPTCHA_ENFORCE_LOCAL || '1').trim().toLowerCase();
    return !['0', 'false', 'no', 'off'].includes(value);
}

function shouldSendRemoteIp() {
    return String(process.env.RECAPTCHA_SEND_REMOTE_IP || '').trim() === '1';
}

function createStatusError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function normalizeHost(value = '') {
    const input = String(value || '').trim().toLowerCase();
    if (!input) {
        return '';
    }

    try {
        return new URL(input.includes('://') ? input : `http://${input}`).hostname.toLowerCase();
    } catch (_) {
        return input
            .replace(/^\[|\]$/g, '')
            .split(':')[0]
            .trim()
            .toLowerCase();
    }
}

function isPrivateIpv4(hostname) {
    return (
        hostname.startsWith('10.') ||
        hostname.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname) ||
        hostname.startsWith('127.')
    );
}

function isLocalHostname(hostname = '') {
    const normalized = normalizeHost(hostname);
    if (!normalized) {
        return false;
    }

    if (normalized === 'localhost' || normalized === '::1' || normalized.endsWith('.local')) {
        return true;
    }

    if (isIP(normalized) === 4) {
        return isPrivateIpv4(normalized);
    }

    if (isIP(normalized) === 6) {
        return normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd');
    }

    return false;
}

function getRequestHostname(req) {
    if (!req) {
        return '';
    }

    const origin = String(req.headers?.origin || '').trim();
    if (origin) {
        try {
            return new URL(origin).hostname.toLowerCase();
        } catch (_) {
            // Ignore invalid Origin header and fall back to Host headers.
        }
    }

    const forwardedHost = String(req.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
    if (forwardedHost) {
        return normalizeHost(forwardedHost);
    }

    return normalizeHost(req.headers?.host || '');
}

function isLocalDevelopmentRequest(req) {
    const nodeEnv = String(process.env.NODE_ENV || 'development').trim().toLowerCase();
    if (nodeEnv === 'production' || !req) {
        return false;
    }

    if (isLocalHostname(getRequestHostname(req))) {
        return true;
    }

    const requestIp = String(req.clientIp || req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
    return isLocalHostname(requestIp);
}

function shouldBypassVerification(req) {
    if (!isEnabled()) {
        return true;
    }

    return !shouldEnforceLocal() && isLocalDevelopmentRequest(req);
}

function getPublicConfig(req) {
    if (shouldBypassVerification(req)) {
        return {
            enabled: false,
            siteKey: ''
        };
    }

    return {
        enabled: true,
        siteKey: getSiteKey()
    };
}

function buildFailure(errorCodes) {
    if (errorCodes.includes('missing-input-secret') || errorCodes.includes('invalid-input-secret')) {
        return createStatusError('Cau hinh reCAPTCHA tren may chu khong hop le.', 500);
    }

    if (errorCodes.includes('missing-input-response')) {
        return createStatusError('Vui long xac nhan reCAPTCHA.', 400);
    }

    if (errorCodes.includes('timeout-or-duplicate')) {
        return createStatusError('reCAPTCHA da het han hoac da duoc su dung. Vui long xac nhan lai.', 400);
    }

    if (errorCodes.includes('invalid-input-response')) {
        return createStatusError('Token reCAPTCHA khong hop le hoac key/domain dang khong khop.', 400);
    }

    if (errorCodes.includes('bad-request')) {
        return createStatusError('Yeu cau xac minh reCAPTCHA khong hop le.', 400);
    }

    const detail = errorCodes.length ? ` (${errorCodes.join(', ')})` : '';
    return createStatusError(`Xac minh reCAPTCHA that bai${detail}.`, 400);
}

function logFailure({ action, ip, req, payload, errorCodes }) {
    const detailParts = [
        `action=${action || 'unknown'}`,
        `request_host=${getRequestHostname(req) || 'unknown'}`,
        `recaptcha_host=${String(payload?.hostname || '').trim() || 'unknown'}`,
        `challenge_ts=${String(payload?.challenge_ts || '').trim() || 'unknown'}`,
        `errors=${errorCodes.length ? errorCodes.join('|') : 'none'}`
    ];

    logService.recordSecurity({
        action: 'recaptcha_failed',
        ip: String(ip || '').trim(),
        reason: errorCodes[0] || 'verification_failed',
        detail: detailParts.join('; ')
    });
}

async function assertVerified({ token, ip, req, action = 'unknown' }) {
    if (shouldBypassVerification(req)) {
        return;
    }

    const captchaToken = String(token || '').trim();
    if (!captchaToken) {
        throw createStatusError('Vui long xac nhan reCAPTCHA.', 400);
    }

    const params = new URLSearchParams();
    params.set('secret', getSecretKey());
    params.set('response', captchaToken);

    const remoteIp = String(ip || '').trim();
    if (shouldSendRemoteIp() && remoteIp) {
        params.set('remoteip', remoteIp);
    }

    let payload = null;
    try {
        const response = await fetch(RECAPTCHA_VERIFY_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: params.toString(),
            timeout: 10000
        });

        payload = await response.json();
    } catch (_) {
        throw createStatusError('Khong the xac minh reCAPTCHA luc nay. Vui long thu lai.', 502);
    }

    if (payload?.success) {
        return;
    }

    const errorCodes = Array.isArray(payload?.['error-codes']) ? payload['error-codes'] : [];
    logFailure({
        action,
        ip: remoteIp,
        req,
        payload,
        errorCodes
    });

    throw buildFailure(errorCodes);
}

module.exports = {
    assertVerified,
    getPublicConfig,
    isEnabled
};
