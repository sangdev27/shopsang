// ============================================
// AUTHENTICATION SERVICE
// File: backend/services/authService.js
// ============================================

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const { JWT_SECRET } = require('../middleware/auth');
const loginProtectionService = require('./loginProtectionService');
const ipAccountSecurityService = require('./ipAccountSecurityService');

const SALT_ROUNDS = 10;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const parsedRegistrationCooldownMs = Number.parseInt(process.env.REGISTRATION_COOLDOWN_MS || '30000', 10);
const REGISTRATION_COOLDOWN_MS = Number.isFinite(parsedRegistrationCooldownMs)
    ? Math.max(parsedRegistrationCooldownMs, 0)
    : 30000;
const REGISTRATION_COOLDOWN_SECONDS = Math.ceil(REGISTRATION_COOLDOWN_MS / 1000);
const REGISTRATION_COOLDOWN_SETTING_KEY = 'internal_registration_next_allowed_at';
const REGISTRATION_COOLDOWN_SETTING_DESCRIPTION = 'Internal security setting for global registration cooldown';

function parseDbDateTime(value) {
    if (!value) return 0;
    const text = String(value).trim();
    if (!text) return 0;

    const normalized = text.includes('T') ? text : text.replace(' ', 'T');
    const parsed = Date.parse(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
    return Number.isNaN(parsed) ? 0 : parsed;
}

function getRetryAfterSeconds(untilMs, now = Date.now()) {
    return Math.max(Math.ceil((untilMs - now) / 1000), 1);
}

function buildRegistrationCooldownMessage(untilMs) {
    const retryAfterSeconds = getRetryAfterSeconds(untilMs);
    return `He thong vua co tai khoan moi dang ky. Vui long thu lai sau ${retryAfterSeconds} giay.`;
}

async function claimRegistrationSlot(connection) {
    if (REGISTRATION_COOLDOWN_MS <= 0) {
        return;
    }

    const cooldownOffset = `+${REGISTRATION_COOLDOWN_SECONDS} seconds`;
    const [claimedRows] = await connection.execute(
        `INSERT INTO system_settings (setting_key, setting_value, description, updated_at)
         VALUES (?, datetime('now', ?), ?, CURRENT_TIMESTAMP)
         ON CONFLICT(setting_key) DO UPDATE SET
             setting_value = datetime('now', ?),
             description = excluded.description,
             updated_at = CURRENT_TIMESTAMP
         WHERE COALESCE(datetime(system_settings.setting_value), datetime('1970-01-01 00:00:00')) <= datetime('now')
         RETURNING setting_value`,
        [
            REGISTRATION_COOLDOWN_SETTING_KEY,
            cooldownOffset,
            REGISTRATION_COOLDOWN_SETTING_DESCRIPTION,
            cooldownOffset
        ]
    );

    if (claimedRows.length > 0) {
        return;
    }

    const [rows] = await connection.execute(
        `SELECT setting_value
         FROM system_settings
         WHERE setting_key = ?
         LIMIT 1`,
        [REGISTRATION_COOLDOWN_SETTING_KEY]
    );

    const untilMs = parseDbDateTime(rows[0]?.setting_value);
    if (untilMs > Date.now()) {
        throw loginProtectionService.createRateLimitError(
            buildRegistrationCooldownMessage(untilMs),
            untilMs
        );
    }

    throw new Error('Khong the tao tai khoan luc nay. Vui long thu lai sau.');
}

class AuthService {
    async register(email, password, fullName, gender, context = {}) {
        const clientIp = context.ip || '';
        const normalizedEmail = String(email || '').trim().toLowerCase();
        const safeGender = ['male', 'female', 'other'].includes(gender) ? gender : 'male';

        await ipAccountSecurityService.assertRegistrationAllowed(clientIp);

        const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
        const connection = await db.getConnection();
        let committed = false;

        try {
            await connection.beginTransaction();

            const [existing] = await connection.execute(
                'SELECT id FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1',
                [normalizedEmail]
            );

            if (existing.length > 0) {
                throw new Error('Email already exists');
            }

            await claimRegistrationSlot(connection);

            const [result] = await connection.execute(
                `INSERT INTO users (
                    email, password_hash, full_name, gender, register_ip, last_login_ip, last_login
                ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
                [normalizedEmail, passwordHash, fullName, safeGender, clientIp || null, clientIp || null]
            );

            const userId = result.insertId;
            const [users] = await connection.execute(
                `SELECT id, email, full_name, avatar, gender, bio, contact_info, role, balance, is_verified, created_at
                 FROM users
                 WHERE id = ?`,
                [userId]
            );

            await connection.commit();
            committed = true;

            const token = jwt.sign({ userId }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
            return {
                token,
                user: users[0]
            };
        } catch (error) {
            if (!committed) {
                try {
                    await connection.rollback();
                } catch (_) {
                    // Ignore rollback errors so the original registration error is preserved.
                }
            }
            throw error;
        } finally {
            await connection.release();
        }
    }

    async login(email, password, context = {}) {
        try {
            const clientIp = context.ip || '';
            const normalizedEmail = String(email || '').trim().toLowerCase();

            await loginProtectionService.assertLoginAllowed({
                email: normalizedEmail,
                ip: clientIp
            });

            const [users] = await db.execute(
                'SELECT * FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1',
                [normalizedEmail]
            );

            if (users.length === 0) {
                const enforcement = await loginProtectionService.registerFailedAttempt({
                    email: normalizedEmail,
                    ip: clientIp
                });

                if (enforcement.ipBlockedUntil) {
                    throw loginProtectionService.createRateLimitError(
                        'IP tam thoi bi chan do co qua nhieu lan dang nhap that bai.',
                        enforcement.ipBlockedUntil
                    );
                }

                throw new Error('Invalid email or password');
            }

            const user = users[0];

            if (user.status === 'banned') {
                throw new Error('Account has been banned');
            }

            const isValid = await bcrypt.compare(password, user.password_hash);

            if (!isValid) {
                const enforcement = await loginProtectionService.registerFailedAttempt({
                    email: normalizedEmail,
                    ip: clientIp
                });

                if (enforcement.accountLockedUntil) {
                    throw loginProtectionService.createRateLimitError(
                        'Tai khoan tam thoi bi khoa dang nhap do co qua nhieu lan sai mat khau.',
                        enforcement.accountLockedUntil
                    );
                }

                if (enforcement.ipBlockedUntil) {
                    throw loginProtectionService.createRateLimitError(
                        'IP tam thoi bi chan do co qua nhieu lan dang nhap that bai.',
                        enforcement.ipBlockedUntil
                    );
                }

                throw new Error('Invalid email or password');
            }

            await loginProtectionService.registerSuccessfulLogin({
                email: normalizedEmail,
                ip: clientIp,
                userId: user.id
            });

            await db.execute(
                "UPDATE users SET last_login = datetime('now') WHERE id = ?",
                [user.id]
            );

            await ipAccountSecurityService.trackUserLoginIp(user.id, clientIp);

            const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
            delete user.password_hash;

            return {
                token,
                user
            };
        } catch (error) {
            throw error;
        }
    }

    async getCurrentUser(userId) {
        try {
            const [users] = await db.execute(
                `SELECT id, email, full_name, avatar, cover_image, frame_url, profile_music_url, profile_music_title,
                        gender, bio, contact_info, phone, role, balance, status, is_verified, created_at, last_login
                 FROM users
                 WHERE id = ?`,
                [userId]
            );

            if (users.length === 0) {
                throw new Error('User not found');
            }

            return users[0];
        } catch (error) {
            throw error;
        }
    }

    async updateProfile(userId, data) {
        try {
            const updates = [];
            const values = [];

            if (data.full_name !== undefined) {
                updates.push('full_name = ?');
                values.push(data.full_name);
            }

            if (data.phone !== undefined) {
                updates.push('phone = ?');
                values.push(data.phone);
            }

            if (data.avatar !== undefined) {
                updates.push('avatar = ?');
                values.push(data.avatar);
            }

            if (data.cover_image !== undefined) {
                updates.push('cover_image = ?');
                values.push(data.cover_image);
            }

            if (data.profile_music_url !== undefined) {
                updates.push('profile_music_url = ?');
                values.push(data.profile_music_url || null);
            }

            if (data.profile_music_title !== undefined) {
                updates.push('profile_music_title = ?');
                values.push(data.profile_music_title || null);
            }

            if (data.gender !== undefined) {
                updates.push('gender = ?');
                values.push(data.gender);
            }

            if (data.bio !== undefined) {
                updates.push('bio = ?');
                values.push(data.bio);
            }

            if (data.contact_info !== undefined) {
                updates.push('contact_info = ?');
                values.push(data.contact_info);
            }

            if (updates.length === 0) {
                throw new Error('No data to update');
            }

            values.push(userId);

            await db.execute(
                `UPDATE users SET ${updates.join(', ')} WHERE id = ?`,
                values
            );

            return await this.getCurrentUser(userId);
        } catch (error) {
            throw error;
        }
    }

    async changePassword(userId, oldPassword, newPassword) {
        try {
            const [users] = await db.execute(
                'SELECT password_hash FROM users WHERE id = ?',
                [userId]
            );

            if (users.length === 0) {
                throw new Error('User not found');
            }

            const isValid = await bcrypt.compare(oldPassword, users[0].password_hash);

            if (!isValid) {
                throw new Error('Old password is incorrect');
            }

            const newPasswordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

            await db.execute(
                'UPDATE users SET password_hash = ? WHERE id = ?',
                [newPasswordHash, userId]
            );

            return true;
        } catch (error) {
            throw error;
        }
    }
}

module.exports = new AuthService();
