// ============================================
// SERVER ENTRY POINT
// File: backend/server.js
// ============================================

const express = require('express');
const path = require('path');
const bcrypt = require('bcrypt');
require('dotenv').config();

const app = require('./app');
const db = require('./config/database');
const { initTelegramBot } = require('./services/telegramBackupService');
const {
    ensureDatabase,
    ensureUserFrameColumn,
    ensureUserSecurityColumns,
    ensureProductReviewsTable,
    ensureNotificationColumns,
    ensureSecurityTables,
    ensureSecurityActionLogsTable
} = require('./utils/initDatabase');

app.use((req, res, next) => {
    const requestPath = String(req.path || '').replace(/\\/g, '/');
    const isProtectedFrontendAsset =
        (requestPath.startsWith('/pages/') && requestPath.endsWith('.html')) ||
        (requestPath.startsWith('/css/') && requestPath.endsWith('.css'));

    if (isProtectedFrontendAsset) {
        return res.status(404).send('Not found');
    }

    return next();
});

// Serve static files (local dev)
app.use(express.static(path.join(__dirname, '../frontend')));
app.use('/frames', express.static(path.join(__dirname, '../khungcanhan')));

// ============================================
// SERVE INDEX.HTML FOR ALL ROUTES (SPA)
// ============================================
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// ============================================
// CREATE DEFAULT ADMIN ACCOUNT
// ============================================
async function createDefaultAdmin() {
    try {
        const adminEmail = process.env.ADMIN_EMAIL || 'nguyenhongsang0207@gmail.com';
        const adminPassword = process.env.ADMIN_PASSWORD || 'Admin@123456';

        // Check if admin exists
        const [existing] = await db.execute(
            'SELECT id FROM users WHERE email = ?',
            [adminEmail]
        );

        if (existing.length === 0) {
            const passwordHash = await bcrypt.hash(adminPassword, 10);
            await db.execute(
                'INSERT INTO users (email, password_hash, full_name, role, is_verified) VALUES (?, ?, ?, ?, ?)',
                [adminEmail, passwordHash, 'System Admin', 'admin', 1]
            );
            console.log('Default admin account created');
            console.log(`   Email: ${adminEmail}`);
            console.log(`   Password: ${adminPassword}`);
        } else {
            await db.execute(
                'UPDATE users SET is_verified = 1 WHERE email = ?',
                [adminEmail]
            );
            console.log('Admin account already exists');
        }
    } catch (error) {
        console.error('Error creating admin account:', error.message);
    }
}

// ============================================
// START SERVER
// ============================================
async function startServer() {
    const PORT = process.env.PORT || 3000;

    // Auto-create schema + seed if database is empty
    const initResult = await ensureDatabase();
    if (initResult.created) {
        console.log(`Database initialized (${initResult.statements} statements applied)`);
    }
    await ensureUserFrameColumn();
    await ensureUserSecurityColumns();
    await ensureProductReviewsTable();
    await ensureNotificationColumns();
    await ensureSecurityTables();
    await ensureSecurityActionLogsTable();

    app.listen(PORT, async () => {
        console.log('\n============================================');
        console.log('SOURCE MARKET SERVER');
        console.log(`Server: http://localhost:${PORT}`);
        console.log(`API: http://localhost:${PORT}/api`);
        console.log('============================================\n');

        await createDefaultAdmin();
        initTelegramBot();
    });
}

startServer();
