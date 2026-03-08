const crypto = require('crypto');
const db = require('../config/database');
const loginProtectionService = require('./loginProtectionService');
const { normalizeIp } = require('../middleware/ipGuard');

const MESSAGE_COOLDOWN_MS = parseInt(process.env.SPAM_MESSAGE_COOLDOWN_MS || '5000', 10);
const MESSAGE_WINDOW_MS = parseInt(process.env.SPAM_MESSAGE_WINDOW_MS || '60000', 10);
const MESSAGE_MAX_PER_WINDOW = parseInt(process.env.SPAM_MESSAGE_MAX_PER_WINDOW || '8', 10);
const MESSAGE_DUPLICATE_WINDOW_MS = parseInt(process.env.SPAM_MESSAGE_DUPLICATE_WINDOW_MS || '120000', 10);

const COMMENT_COOLDOWN_MS = parseInt(process.env.SPAM_COMMENT_COOLDOWN_MS || '10000', 10);
const COMMENT_WINDOW_MS = parseInt(process.env.SPAM_COMMENT_WINDOW_MS || '60000', 10);
const COMMENT_MAX_PER_WINDOW = parseInt(process.env.SPAM_COMMENT_MAX_PER_WINDOW || '6', 10);
const COMMENT_DUPLICATE_WINDOW_MS = parseInt(process.env.SPAM_COMMENT_DUPLICATE_WINDOW_MS || '300000', 10);

const FREE_PURCHASE_COOLDOWN_MS = parseInt(process.env.SPAM_FREE_PURCHASE_COOLDOWN_MS || '15000', 10);
const FREE_PURCHASE_WINDOW_MS = parseInt(process.env.SPAM_FREE_PURCHASE_WINDOW_MS || '600000', 10);
const FREE_PURCHASE_MAX_PER_WINDOW = parseInt(process.env.SPAM_FREE_PURCHASE_MAX_PER_WINDOW || '5', 10);
const FREE_PURCHASE_IP_WINDOW_MS = parseInt(process.env.SPAM_FREE_PURCHASE_IP_WINDOW_MS || '600000', 10);
const FREE_PURCHASE_IP_MAX_PER_WINDOW = parseInt(process.env.SPAM_FREE_PURCHASE_IP_MAX_PER_WINDOW || '12', 10);

const ACTION_LOG_RETENTION_DAYS = parseInt(process.env.SPAM_ACTION_LOG_RETENTION_DAYS || '7', 10);
const ACTION_LOG_CLEANUP_MS = parseInt(process.env.SPAM_ACTION_LOG_CLEANUP_MS || '3600000', 10);

let lastCleanupAt = 0;

function parseDbDateTime(value) {
    if (!value) return 0;
    const text = String(value).trim();
    if (!text) return 0;

    const normalized = text.includes('T') ? text : text.replace(' ', 'T');
    const parsed = Date.parse(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
    return Number.isNaN(parsed) ? 0 : parsed;
}

function toWindowOffset(ms) {
    return `-${Math.max(Math.ceil(ms / 1000), 1)} seconds`;
}

function normalizeText(value = '') {
    return String(value || '')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function hashContent(value = '') {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function createSpamError(prefix, untilMs) {
    const retryAfterSeconds = Math.max(Math.ceil((untilMs - Date.now()) / 1000), 1);
    return loginProtectionService.createRateLimitError(
        `${prefix} Vui long thu lai sau ${retryAfterSeconds} giay.`,
        untilMs
    );
}

async function cleanupActionLogs(executor = db) {
    const now = Date.now();
    if (now - lastCleanupAt < ACTION_LOG_CLEANUP_MS) {
        return;
    }

    lastCleanupAt = now;
    await executor.execute(
        `DELETE FROM security_action_logs
         WHERE created_at < datetime('now', ?)`,
        [`-${Math.max(ACTION_LOG_RETENTION_DAYS, 1)} days`]
    );
}

async function getActionStats(executor, { actionType, userId = null, ip = '', contentHash = '' }, windowMs) {
    const conditions = ['action_type = ?', "created_at >= datetime('now', ?)"];
    const params = [actionType, toWindowOffset(windowMs)];

    if (userId !== null && userId !== undefined) {
        conditions.push('actor_user_id = ?');
        params.push(userId);
    }

    if (ip) {
        conditions.push('actor_ip = ?');
        params.push(ip);
    }

    if (contentHash) {
        conditions.push('content_hash = ?');
        params.push(contentHash);
    }

    const [rows] = await executor.execute(
        `SELECT COUNT(*) as total,
                MIN(created_at) as oldest_at,
                MAX(created_at) as latest_at
         FROM security_action_logs
         WHERE ${conditions.join(' AND ')}`,
        params
    );

    return rows[0] || { total: 0, oldest_at: null, latest_at: null };
}

async function assertCooldown(executor, { actionType, userId, ip, cooldownMs, message }) {
    if (!cooldownMs) {
        return;
    }

    const stats = await getActionStats(executor, { actionType, userId, ip }, cooldownMs);
    const latestAtMs = parseDbDateTime(stats.latest_at);
    if (!latestAtMs) {
        return;
    }

    const untilMs = latestAtMs + cooldownMs;
    if (untilMs > Date.now()) {
        throw createSpamError(message, untilMs);
    }
}

async function assertWindowLimit(executor, { actionType, userId, ip, windowMs, maxPerWindow, message }) {
    if (!windowMs || !maxPerWindow) {
        return;
    }

    const stats = await getActionStats(executor, { actionType, userId, ip }, windowMs);
    const total = Number(stats.total || 0);
    if (total < maxPerWindow) {
        return;
    }

    const oldestAtMs = parseDbDateTime(stats.oldest_at);
    const untilMs = oldestAtMs ? oldestAtMs + windowMs : Date.now() + windowMs;
    throw createSpamError(message, untilMs);
}

async function assertDuplicate(executor, { actionType, userId, ip, contentHash, windowMs, message }) {
    if (!contentHash || !windowMs) {
        return;
    }

    const stats = await getActionStats(executor, { actionType, userId, ip, contentHash }, windowMs);
    const total = Number(stats.total || 0);
    if (total <= 0) {
        return;
    }

    const latestAtMs = parseDbDateTime(stats.latest_at);
    const untilMs = latestAtMs ? latestAtMs + windowMs : Date.now() + windowMs;
    throw createSpamError(message, untilMs);
}

async function recordAction(executor, { actionType, userId = null, ip = '', targetKey = null, contentHash = null }) {
    await executor.execute(
        `INSERT INTO security_action_logs (
            action_type, actor_user_id, actor_ip, target_key, content_hash
        ) VALUES (?, ?, ?, ?, ?)`,
        [actionType, userId || null, ip || null, targetKey || null, contentHash || null]
    );
}

async function guardMessageSend(executor, { userId, ip = '', receiverId, messageType = 'text', content = '', mediaUrl = '' }) {
    const actionType = 'message_send';
    const normalizedIp = normalizeIp(ip);
    const contentHash = hashContent([
        `receiver:${receiverId}`,
        `type:${String(messageType || '').trim().toLowerCase()}`,
        `content:${normalizeText(content)}`,
        `media:${normalizeText(mediaUrl)}`
    ].join('|'));

    await cleanupActionLogs(executor);
    await assertCooldown(executor, {
        actionType,
        userId,
        cooldownMs: Math.max(MESSAGE_COOLDOWN_MS, 0),
        message: 'Ban dang gui tin nhan qua nhanh.'
    });
    await assertWindowLimit(executor, {
        actionType,
        userId,
        windowMs: Math.max(MESSAGE_WINDOW_MS, 0),
        maxPerWindow: Math.max(MESSAGE_MAX_PER_WINDOW, 0),
        message: 'Ban da gui qua nhieu tin nhan trong thoi gian ngan.'
    });
    await assertDuplicate(executor, {
        actionType,
        userId,
        contentHash,
        windowMs: Math.max(MESSAGE_DUPLICATE_WINDOW_MS, 0),
        message: 'Ban vua gui noi dung tin nhan nay.'
    });

    await recordAction(executor, {
        actionType,
        userId,
        ip: normalizedIp,
        targetKey: `receiver:${receiverId}`,
        contentHash
    });
}

async function guardCommentCreate(executor, { userId, ip = '', postId, content = '' }) {
    const actionType = 'post_comment';
    const normalizedIp = normalizeIp(ip);
    const contentHash = hashContent([
        `post:${postId}`,
        `content:${normalizeText(content)}`
    ].join('|'));

    await cleanupActionLogs(executor);
    await assertCooldown(executor, {
        actionType,
        userId,
        cooldownMs: Math.max(COMMENT_COOLDOWN_MS, 0),
        message: 'Ban dang binh luan qua nhanh.'
    });
    await assertWindowLimit(executor, {
        actionType,
        userId,
        windowMs: Math.max(COMMENT_WINDOW_MS, 0),
        maxPerWindow: Math.max(COMMENT_MAX_PER_WINDOW, 0),
        message: 'Ban da binh luan qua nhieu trong thoi gian ngan.'
    });
    await assertDuplicate(executor, {
        actionType,
        userId,
        contentHash,
        windowMs: Math.max(COMMENT_DUPLICATE_WINDOW_MS, 0),
        message: 'Ban vua gui binh luan trung noi dung nay.'
    });

    await recordAction(executor, {
        actionType,
        userId,
        ip: normalizedIp,
        targetKey: `post:${postId}`,
        contentHash
    });
}

async function guardFreePurchase(executor, { userId, ip = '', productId }) {
    const actionType = 'free_product_purchase';
    const normalizedIp = normalizeIp(ip);

    await cleanupActionLogs(executor);
    await assertCooldown(executor, {
        actionType,
        userId,
        cooldownMs: Math.max(FREE_PURCHASE_COOLDOWN_MS, 0),
        message: 'Ban dang nhan san pham mien phi qua nhanh.'
    });
    await assertWindowLimit(executor, {
        actionType,
        userId,
        windowMs: Math.max(FREE_PURCHASE_WINDOW_MS, 0),
        maxPerWindow: Math.max(FREE_PURCHASE_MAX_PER_WINDOW, 0),
        message: 'Ban da nhan qua nhieu san pham mien phi trong thoi gian ngan.'
    });

    if (normalizedIp) {
        await assertWindowLimit(executor, {
            actionType,
            ip: normalizedIp,
            windowMs: Math.max(FREE_PURCHASE_IP_WINDOW_MS, 0),
            maxPerWindow: Math.max(FREE_PURCHASE_IP_MAX_PER_WINDOW, 0),
            message: 'IP nay dang nhan qua nhieu san pham mien phi trong thoi gian ngan.'
        });
    }

    await recordAction(executor, {
        actionType,
        userId,
        ip: normalizedIp,
        targetKey: `product:${productId}`
    });
}

module.exports = {
    guardCommentCreate,
    guardFreePurchase,
    guardMessageSend
};
