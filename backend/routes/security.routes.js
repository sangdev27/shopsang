const express = require('express');
const router = express.Router();
const { optionalAuth } = require('../middleware/auth');
const { getIpBlockStatus, normalizeIp } = require('../middleware/ipGuard');
const { enforceClientViolation } = require('../services/ipAccountSecurityService');

router.get('/block-status', optionalAuth, async (req, res) => {
    try {
        const normalizedIp = normalizeIp(
            req.clientIp ||
            req.ip ||
            req.socket?.remoteAddress ||
            ''
        );

        if (!normalizedIp) {
            return res.status(400).json({ success: false, message: 'Invalid IP' });
        }

        const status = await getIpBlockStatus(normalizedIp);
        return res.json({
            success: true,
            data: {
                ...status,
                serverNowMs: Date.now()
            }
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message
        });
    }
});

router.post('/client-violation', optionalAuth, async (req, res) => {
    try {
        if (req.user?.role === 'admin') {
            return res.json({ success: true, data: { ignored: true } });
        }

        const normalizedIp = normalizeIp(
            req.clientIp ||
            req.ip ||
            req.socket?.remoteAddress ||
            ''
        );

        if (!normalizedIp) {
            return res.status(400).json({ success: false, message: 'Invalid IP' });
        }

        const result = await enforceClientViolation({
            ip: normalizedIp,
            reason: req.body?.reason || 'client_violation',
            detail: req.body?.detail || '',
            userId: req.user?.id || null,
            email: req.user?.email || '',
            userAgent: req.headers['user-agent'] || ''
        });

        return res.json({
            success: true,
            data: result
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message
        });
    }
});

module.exports = router;
