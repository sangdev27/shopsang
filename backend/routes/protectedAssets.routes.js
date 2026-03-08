const express = require('express');
const protectedAssetService = require('../services/protectedAssetService');

const router = express.Router();

function hasAjaxMarker(req) {
    return String(req.get('X-Requested-With') || '') === 'XMLHttpRequest';
}

router.get('/bootstrap', (req, res) => {
    try {
        if (!hasAjaxMarker(req)) {
            return res.status(404).json({
                success: false,
                message: 'Asset bootstrap not found'
            });
        }

        const session = protectedAssetService.issueAssetSession();
        res.cookie(protectedAssetService.ASSET_COOKIE_NAME, session.sessionId, {
            httpOnly: true,
            sameSite: 'lax',
            secure: process.env.NODE_ENV === 'production',
            maxAge: protectedAssetService.ASSET_SESSION_TTL_MS
        });
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            data: {
                assetKey: session.assetKey,
                expiresAt: session.expiresAt
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
});

router.get('/text', (req, res) => {
    try {
        if (!hasAjaxMarker(req)) {
            return res.status(404).json({
                success: false,
                message: 'Asset not found'
            });
        }

        const sessionId = req.cookies?.[protectedAssetService.ASSET_COOKIE_NAME] || '';
        const asset = protectedAssetService.getProtectedAsset(req.query.path || '', sessionId);
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            data: asset
        });
    } catch (error) {
        res.status(error.statusCode || 400).json({
            success: false,
            message: error.message
        });
    }
});

module.exports = router;
