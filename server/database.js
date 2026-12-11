const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

// AUTH_DB_PATH lets tests (and anybody else) use a database of their own
const DB_PATH = process.env.AUTH_DB_PATH
    ? path.resolve(process.env.AUTH_DB_PATH)
    : path.resolve(__dirname, '../../data/auth.db');
const DATA_DIR = path.dirname(DB_PATH);

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initializeSchema() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY,
            account_type TEXT NOT NULL CHECK (account_type IN ('guest', 'registered')),
            username TEXT UNIQUE,
            password_hash TEXT,
            guest_uuid TEXT UNIQUE,
            created_at INTEGER NOT NULL,
            last_activity_at INTEGER NOT NULL,
            expires_at INTEGER,
            role INTEGER NOT NULL DEFAULT 0 CHECK (role IN (0, 1, 2))
        );

        CREATE INDEX IF NOT EXISTS idx_accounts_guest_uuid ON accounts(guest_uuid);
        CREATE INDEX IF NOT EXISTS idx_accounts_username ON accounts(username);
        CREATE INDEX IF NOT EXISTS idx_accounts_expires_at ON accounts(expires_at);

        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            account_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
        CREATE INDEX IF NOT EXISTS idx_sessions_account_id ON sessions(account_id);

        CREATE TABLE IF NOT EXISTS account_data (
            account_id TEXT PRIMARY KEY,
            achievements TEXT DEFAULT '{}',
            items TEXT DEFAULT '{}',
            progress TEXT DEFAULT '{}',
            custom_data TEXT DEFAULT '{}',
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS friendships (
            id INTEGER PRIMARY KEY,
            requester_id TEXT NOT NULL,
            addressee_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            FOREIGN KEY (requester_id) REFERENCES accounts(id) ON DELETE CASCADE,
            FOREIGN KEY (addressee_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_friendships_pair ON friendships(requester_id, addressee_id);
        CREATE INDEX IF NOT EXISTS idx_friendships_requester ON friendships(requester_id);
        CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id);

        CREATE TABLE IF NOT EXISTS captures (
            id INTEGER PRIMARY KEY,
            account_id TEXT NOT NULL,
            game_id TEXT NOT NULL,
            capture_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_captures_account_game_capture ON captures(account_id, game_id, capture_id);
        CREATE INDEX IF NOT EXISTS idx_captures_account_game ON captures(account_id, game_id);

        CREATE TABLE IF NOT EXISTS sprite_favorites (
            account_id TEXT NOT NULL,
            game_id TEXT NOT NULL,
            sheet TEXT NOT NULL,
            sprite_index INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (account_id, game_id, sheet, sprite_index),
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_sprite_favorites_account_game ON sprite_favorites(account_id, game_id);

        CREATE TABLE IF NOT EXISTS banned_users (
            id INTEGER PRIMARY KEY,
            account_id TEXT NOT NULL UNIQUE,
            reason TEXT,
            banned_by TEXT,
            banned_at INTEGER NOT NULL,
            expires_at INTEGER,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_banned_users_account_id ON banned_users(account_id);
        CREATE INDEX IF NOT EXISTS idx_banned_users_expires_at ON banned_users(expires_at);

        CREATE TABLE IF NOT EXISTS banned_ips (
            id INTEGER PRIMARY KEY,
            ip TEXT NOT NULL UNIQUE,
            reason TEXT,
            banned_by TEXT,
            banned_at INTEGER NOT NULL,
            expires_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_banned_ips_ip ON banned_ips(ip);
        CREATE INDEX IF NOT EXISTS idx_banned_ips_expires_at ON banned_ips(expires_at);
    `);
}

function ensureGuestNameColumn() {
    const columns = db.prepare('PRAGMA table_info(accounts)').all();
    if (!columns.some((column) => column.name === 'guest_name')) {
        db.exec('ALTER TABLE accounts ADD COLUMN guest_name TEXT');
    }
}

function ensurePlaytimeColumns() {
    const columns = db.prepare('PRAGMA table_info(account_data)').all();
    const names = columns.map((column) => column.name);
    if (!names.includes('playtime_total')) {
        db.exec('ALTER TABLE account_data ADD COLUMN playtime_total INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.includes('playtime_by_game')) {
        db.exec("ALTER TABLE account_data ADD COLUMN playtime_by_game TEXT NOT NULL DEFAULT '{}'");
    }
}

function ensureRoleColumn() {
    const columns = db.prepare('PRAGMA table_info(accounts)').all();
    if (!columns.some((column) => column.name === 'role')) {
        db.exec('ALTER TABLE accounts ADD COLUMN role INTEGER NOT NULL DEFAULT 0 CHECK (role IN (0, 1, 2))');
    }
}

function migrateLegacyIntegerIds() {
    const info = db.prepare('PRAGMA table_info(accounts)').all();
    const idCol = info.find((column) => column.name === 'id');
    if (!idCol || idCol.type !== 'INTEGER') return;

    const hasGuestName = info.some((column) => column.name === 'guest_name');
    const hasRole = info.some((column) => column.name === 'role');

    db.pragma('foreign_keys = OFF');
    // Since SQLite 3.26 a rename also rewrites the foreign keys of every OTHER table that
    // points at the renamed table, unless legacy_alter_table is on. Without this, tables that
    // this migration does not rebuild (sprite_favorites, banned_users) end up pointing at
    // accounts_legacy, which is dropped below, and every write to them fails with
    // "no such table: main.accounts_legacy".
    db.pragma('legacy_alter_table = ON');
    const transaction = db.transaction(() => {
        db.exec('ALTER TABLE accounts RENAME TO accounts_legacy');
        db.exec(`
            CREATE TABLE accounts (
                id TEXT PRIMARY KEY,
                account_type TEXT NOT NULL CHECK (account_type IN ('guest', 'registered')),
                username TEXT UNIQUE,
                password_hash TEXT,
                guest_uuid TEXT UNIQUE,
                ${hasGuestName ? 'guest_name TEXT,' : ''}
                created_at INTEGER NOT NULL,
                last_activity_at INTEGER NOT NULL,
                expires_at INTEGER,
                role INTEGER NOT NULL DEFAULT 0 CHECK (role IN (0, 1, 2))
            );
        `);
        db.exec(`
            INSERT INTO accounts (id, account_type, username, password_hash, guest_uuid, ${hasGuestName ? 'guest_name,' : ''} created_at, last_activity_at, expires_at${hasRole ? ', role' : ''})
            SELECT CAST(id AS TEXT), account_type, username, password_hash, guest_uuid, ${hasGuestName ? 'guest_name,' : ''} created_at, last_activity_at, expires_at${hasRole ? ', role' : ', 0'} FROM accounts_legacy;
        `);

        db.exec('ALTER TABLE sessions RENAME TO sessions_legacy');
        db.exec(`
            CREATE TABLE sessions (
                token TEXT PRIMARY KEY,
                account_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
            );
        `);
        db.exec(`
            INSERT INTO sessions (token, account_id, created_at, expires_at)
            SELECT token, CAST(account_id AS TEXT), created_at, expires_at FROM sessions_legacy;
        `);

        db.exec('ALTER TABLE account_data RENAME TO account_data_legacy');
        db.exec(`
            CREATE TABLE account_data (
                account_id TEXT PRIMARY KEY,
                achievements TEXT DEFAULT '{}',
                items TEXT DEFAULT '{}',
                progress TEXT DEFAULT '{}',
                custom_data TEXT DEFAULT '{}',
                FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
            );
        `);
        db.exec(`
            INSERT INTO account_data (account_id, achievements, items, progress, custom_data)
            SELECT CAST(account_id AS TEXT), achievements, items, progress, custom_data FROM account_data_legacy;
        `);

        db.exec('ALTER TABLE friendships RENAME TO friendships_legacy');
        db.exec(`
            CREATE TABLE friendships (
                id INTEGER PRIMARY KEY,
                requester_id TEXT NOT NULL,
                addressee_id TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY (requester_id) REFERENCES accounts(id) ON DELETE CASCADE,
                FOREIGN KEY (addressee_id) REFERENCES accounts(id) ON DELETE CASCADE
            );
        `);
        db.exec(`
            INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
            SELECT CAST(requester_id AS TEXT), CAST(addressee_id AS TEXT), status, created_at, updated_at FROM friendships_legacy;
        `);

        db.exec('ALTER TABLE captures RENAME TO captures_legacy');
        db.exec(`
            CREATE TABLE captures (
                id INTEGER PRIMARY KEY,
                account_id TEXT NOT NULL,
                game_id TEXT NOT NULL,
                capture_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
            );
        `);
        db.exec(`
            INSERT INTO captures (account_id, game_id, capture_id, created_at)
            SELECT CAST(account_id AS TEXT), game_id, capture_id, created_at FROM captures_legacy;
        `);

        db.exec('DROP TABLE accounts_legacy');
        db.exec('DROP TABLE sessions_legacy');
        db.exec('DROP TABLE account_data_legacy');
        db.exec('DROP TABLE friendships_legacy');
        db.exec('DROP TABLE captures_legacy');
    });
    try {
        transaction();
    } finally {
        db.pragma('legacy_alter_table = OFF');
        db.pragma('foreign_keys = ON');
    }
}

// Databases that were migrated by the earlier version of migrateLegacyIntegerIds() have
// tables whose foreign keys point at the table accounts_legacy, which does not exist any
// more. Rebuild those tables so that they point at accounts again (their rows are kept).
function repairLegacyForeignKeys() {
    const broken = db.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%accounts\\_legacy%' ESCAPE '\\'"
    ).all();
    if (broken.length === 0) return;

    db.pragma('foreign_keys = OFF');
    db.pragma('legacy_alter_table = ON');
    try {
        db.transaction(() => {
            for (const { name, sql } of broken) {
                const indexes = db.prepare(
                    "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL"
                ).all(name);
                const old = `${name}_broken`;
                db.exec(`ALTER TABLE "${name}" RENAME TO "${old}"`);
                db.exec(sql.replace(/accounts_legacy/g, 'accounts'));
                db.exec(`INSERT INTO "${name}" SELECT * FROM "${old}"`);
                db.exec(`DROP TABLE "${old}"`);
                for (const index of indexes) db.exec(index.sql);
            }
        })();
    } finally {
        db.pragma('legacy_alter_table = OFF');
        db.pragma('foreign_keys = ON');
    }
}

initializeSchema();
ensureGuestNameColumn();
ensurePlaytimeColumns();
ensureRoleColumn();
migrateLegacyIntegerIds();
repairLegacyForeignKeys();

function generateAccountId() {
    const buffer = crypto.randomBytes(8);
    // Full unsigned 64-bit range. Stored as TEXT so no precision is lost and
    // values above 2^63-1 (which SQLite INTEGER cannot hold) are supported.
    let id = buffer.readBigUInt64LE(0);
    if (id === 0n) id = 1n;
    return id;
}

function accountIdExists(id) {
    const stmt = db.prepare('SELECT 1 FROM accounts WHERE id = ?');
    return !!stmt.get(id.toString());
}

function generateUniqueAccountId() {
    let id;
    do {
        id = generateAccountId();
    } while (accountIdExists(id));
    return id;
}

function generateGuestUuid() {
    return crypto.randomUUID();
}

function guestUuidExists(uuid) {
    const stmt = db.prepare('SELECT 1 FROM accounts WHERE guest_uuid = ?');
    return !!stmt.get(uuid);
}

function generateUniqueGuestUuid() {
    let uuid;
    do {
        uuid = generateGuestUuid();
    } while (guestUuidExists(uuid));
    return uuid;
}

function hashPassword(password) {
    return bcrypt.hashSync(password, 12);
}

function verifyPassword(password, hash) {
    return bcrypt.compareSync(password, hash);
}

function generateSessionToken() {
    return crypto.randomBytes(32).toString('hex');
}

const DEFAULT_GUEST_TTL_DAYS = 30;
const GUEST_TTL_MS = (process.env.GUEST_ACCOUNT_TTL_DAYS ? parseInt(process.env.GUEST_ACCOUNT_TTL_DAYS) : DEFAULT_GUEST_TTL_DAYS) * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function now() {
    return Date.now();
}

function createGuestAccount() {
    const accountId = generateUniqueAccountId();
    const guestUuid = generateUniqueGuestUuid();
    const timestamp = now();

    // Guest accounts are persistent (no expiry): they behave like normal
    // accounts, they are just created automatically and only need a name.
    const stmt = db.prepare(`
        INSERT INTO accounts (id, account_type, guest_uuid, created_at, last_activity_at, expires_at, role)
        VALUES (?, 'guest', ?, ?, ?, NULL, 0)
    `);
    stmt.run(accountId.toString(), guestUuid, timestamp, timestamp);

    const dataStmt = db.prepare('INSERT INTO account_data (account_id) VALUES (?)');
    dataStmt.run(accountId.toString());

    return {
        accountId: accountId.toString(),
        guestUuid
    };
}

function getGuestAccountByUuid(guestUuid) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE guest_uuid = ? AND account_type = ?');
    const account = stmt.get(guestUuid, 'guest');
    if (!account) return null;
    if (account.expires_at && account.expires_at < now()) {
        return { expired: true };
    }
    return account;
}

function loadGuestAccount(guestUuid) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE guest_uuid = ? AND account_type = ?');
    return stmt.get(guestUuid, 'guest');
}

function setGuestName(guestUuid, username) {
    const timestamp = now();
    const result = db.prepare(`
        UPDATE accounts SET guest_name = ?, last_activity_at = ?
        WHERE guest_uuid = ? AND account_type = ?
    `).run(username, timestamp, guestUuid, 'guest');

    if (result.changes === 0) {
        throw new Error('Guest account not found');
    }

    const account = loadGuestAccount(guestUuid);
    return { accountId: account.id.toString(), username };
}

function refreshGuestAccountExpiration(guestUuid) {
    const newExpiresAt = now() + GUEST_TTL_MS;
    const stmt = db.prepare('UPDATE accounts SET last_activity_at = ?, expires_at = ? WHERE guest_uuid = ? AND account_type = ?');
    stmt.run(now(), newExpiresAt, guestUuid, 'guest');
    return newExpiresAt;
}

function createSession(accountId) {
    const token = generateSessionToken();
    const timestamp = now();
    const expiresAt = timestamp + SESSION_TTL_MS;

    const stmt = db.prepare('INSERT INTO sessions (token, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)');
    stmt.run(token, accountId.toString(), timestamp, expiresAt);

    return { token, expiresAt };
}

function validateSession(token) {
    const stmt = db.prepare(`
        SELECT s.*, a.account_type, a.username, a.guest_name, a.guest_uuid, a.role
        FROM sessions s
        JOIN accounts a ON s.account_id = a.id
        WHERE s.token = ? AND s.expires_at > ?
    `);
    const session = stmt.get(token, now());
    if (!session) return null;
    return {
        accountId: session.account_id.toString(),
        accountType: session.account_type,
        username: session.username ?? session.guest_name,
        guestUuid: session.guest_uuid,
        role: session.role,
        expiresAt: session.expires_at
    };
}

function deleteSession(token) {
    const stmt = db.prepare('DELETE FROM sessions WHERE token = ?');
    stmt.run(token);
}

function deleteSessionsForAccount(accountId) {
    const stmt = db.prepare('DELETE FROM sessions WHERE account_id = ?');
    stmt.run(accountId.toString());
}

function getAccountById(accountId) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE id = ?');
    return stmt.get(accountId.toString());
}

function getUsernameById(accountId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return null;
    }

    const query = `
        SELECT a.id, a.username, a.guest_name, a.account_type, a.role, d.playtime_total
        FROM accounts a
        LEFT JOIN account_data d ON d.account_id = a.id
        WHERE a.id = ?
    `;
    const account = db.prepare(query).get(id);

    if (!account) return null;
    return {
        id: account.id.toString(),
        username: account.username ?? account.guest_name,
        accountType: account.account_type,
        role: account.role,
        playtimeTotal: Number(account.playtime_total) || 0
    };
}

function getAccountByUsername(username) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE username = ? AND account_type = ?');
    return stmt.get(username, 'registered');
}

function registerGuestAccount(guestUuid, username, password) {
    const transaction = db.transaction((guestUuid, username, password) => {
        const account = db.prepare('SELECT * FROM accounts WHERE guest_uuid = ? AND account_type = ?').get(guestUuid, 'guest');
        if (!account) {
            throw new Error('Guest account not found');
        }
        if (account.expires_at && account.expires_at < now()) {
            throw new Error('Guest account has expired');
        }

        const existingUsername = db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username);
        if (existingUsername) {
            throw new Error('Username already taken');
        }

        const passwordHash = hashPassword(password);
        const timestamp = now();

        db.prepare('UPDATE accounts SET account_type = ?, username = ?, password_hash = ?, guest_uuid = NULL, guest_name = NULL, last_activity_at = ?, expires_at = NULL WHERE id = ?')
            .run('registered', username, passwordHash, timestamp, account.id);

        db.prepare('DELETE FROM sessions WHERE account_id = ?').run(account.id);

        return { accountId: account.id.toString(), username };
    });

    return transaction(guestUuid, username, password);
}

function createRegisteredAccount(username, password) {
    const accountId = generateUniqueAccountId();
    const passwordHash = hashPassword(password);
    const timestamp = now();

    const transaction = db.transaction(() => {
        const existingUsername = db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username);
        if (existingUsername) {
            throw new Error('Username already taken');
        }

        db.prepare(`
            INSERT INTO accounts (id, account_type, username, password_hash, created_at, last_activity_at, role)
            VALUES (?, 'registered', ?, ?, ?, ?, 0)
        `).run(accountId.toString(), username, passwordHash, timestamp, timestamp);

        db.prepare('INSERT INTO account_data (account_id) VALUES (?)').run(accountId.toString());
    });

    transaction();
    return { accountId: accountId.toString(), username };
}

function createAccountWithRole(username, password, role) {
    if (role !== 1 && role !== 2) {
        throw new Error('Invalid role. Use 1 for moderator, 2 for admin');
    }
    const accountId = generateUniqueAccountId();
    const passwordHash = hashPassword(password);
    const timestamp = now();

    const transaction = db.transaction(() => {
        const existingUsername = db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username);
        if (existingUsername) {
            throw new Error('Username already taken');
        }

        db.prepare(`
            INSERT INTO accounts (id, account_type, username, password_hash, created_at, last_activity_at, role)
            VALUES (?, 'registered', ?, ?, ?, ?, ?)
        `).run(accountId.toString(), username, passwordHash, timestamp, timestamp, role);

        db.prepare('INSERT INTO account_data (account_id) VALUES (?)').run(accountId.toString());
    });

    transaction();
    return { accountId: accountId.toString(), username };
}

function loginAccount(username, password) {
    const account = getAccountByUsername(username);
    if (!account) return null;
    if (!verifyPassword(password, account.password_hash)) return null;

    const timestamp = now();
    db.prepare('UPDATE accounts SET last_activity_at = ? WHERE id = ?').run(timestamp, account.id);

    return { accountId: account.id.toString(), username: account.username };
}

function getAccountData(accountId) {
    const stmt = db.prepare('SELECT * FROM account_data WHERE account_id = ?');
    const key = accountId.toString();
    let data = stmt.get(key);
    if (!data) {
        const insertStmt = db.prepare('INSERT INTO account_data (account_id) VALUES (?)');
        insertStmt.run(key);
        data = stmt.get(key);
    }
    return {
        achievements: JSON.parse(data.achievements || '{}'),
        items: JSON.parse(data.items || '{}'),
        progress: JSON.parse(data.progress || '{}'),
        customData: JSON.parse(data.custom_data || '{}'),
        playtimeTotal: Number(data.playtime_total) || 0,
        playtimeByGame: JSON.parse(data.playtime_by_game || '{}')
    };
}

function addPlaytime(accountId, gameId, seconds) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return getAccountData(id);
    }
    const delta = Math.floor(Number(seconds));
    if (!Number.isFinite(delta) || delta <= 0 || !gameId) {
        return getAccountData(id);
    }

    const transaction = db.transaction(() => {
        db.prepare('INSERT OR IGNORE INTO account_data (account_id) VALUES (?)').run(id);

        const row = db.prepare('SELECT playtime_total, playtime_by_game FROM account_data WHERE account_id = ?').get(id);
        let byGame = {};
        try {
            byGame = JSON.parse(row.playtime_by_game || '{}');
        } catch (_) {
            byGame = {};
        }
        byGame[gameId] = (Number(byGame[gameId]) || 0) + delta;

        db.prepare('UPDATE account_data SET playtime_total = ?, playtime_by_game = ? WHERE account_id = ?')
            .run((Number(row.playtime_total) || 0) + delta, JSON.stringify(byGame), id);
    });

    transaction();
    return getAccountData(id);
}

function setAccountData(accountId, key, value) {
    const allowedKeys = ['achievements', 'items', 'progress', 'customData'];
    if (!allowedKeys.includes(key)) throw new Error('Invalid data key');
    const dbKey = key === 'customData' ? 'custom_data' : key;
    const stmt = db.prepare(`UPDATE account_data SET ${dbKey} = ? WHERE account_id = ?`);
    stmt.run(JSON.stringify(value), accountId.toString());
}

function cleanupExpiredGuests() {
    const expiredAccounts = db.prepare('SELECT id FROM accounts WHERE account_type = ? AND expires_at IS NOT NULL AND expires_at < ?').all('guest', now());
    if (expiredAccounts.length === 0) return 0;

    const ids = expiredAccounts.map(a => a.id);
    const placeholders = ids.map(() => '?').join(',');
    
    const transaction = db.transaction((ids) => {
        db.prepare(`DELETE FROM account_data WHERE account_id IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM sessions WHERE account_id IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM accounts WHERE id IN (${placeholders})`).run(...ids);
    });
    transaction(ids);
    return ids.length;
}

function getGuestAccountTtlDays() {
    return process.env.GUEST_ACCOUNT_TTL_DAYS ? parseInt(process.env.GUEST_ACCOUNT_TTL_DAYS) : DEFAULT_GUEST_TTL_DAYS;
}

function getFriendships(accountId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return { accepted: [], outgoing: [], incoming: [] };
    }

    const rows = db.prepare(`
        SELECT requester_id, addressee_id, status
        FROM friendships
        WHERE requester_id = ? OR addressee_id = ?
    `).all(id, id);

    const accepted = [];
    const outgoing = [];
    const incoming = [];
    for (const row of rows) {
        const requester = row.requester_id;
        const addressee = row.addressee_id;
        if (row.status === 'accepted') {
            accepted.push(requester === id ? addressee : requester);
        } else if (requester === id) {
            outgoing.push(addressee);
        } else {
            incoming.push(requester);
        }
    }
    return { accepted, outgoing, incoming };
}

function createFriendRequest(requesterId, addresseeId) {
    const requester = requesterId.toString();
    const addressee = addresseeId.toString();
    if (!/^\d+$/.test(requester) || !/^\d+$/.test(addressee)) {
        throw new Error('Invalid account id');
    }
    if (requester === addressee) {
        throw new Error('Cannot friend yourself');
    }
    if (!getAccountById(requester) || !getAccountById(addressee)) {
        throw new Error('Account not found');
    }

    const existing = db.prepare(`
        SELECT status FROM friendships
        WHERE (requester_id = ? AND addressee_id = ?)
           OR (requester_id = ? AND addressee_id = ?)
    `).get(requester, addressee, addressee, requester);

    if (existing) {
        throw new Error(existing.status === 'accepted' ? 'Already friends' : 'Request already exists');
    }

    const timestamp = now();
    db.prepare(`
        INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
        VALUES (?, ?, 'pending', ?, ?)
    `).run(requester, addressee, timestamp, timestamp);
}

function respondFriendRequest(accountId, requesterId, accept) {
    const account = accountId.toString();
    const requester = requesterId.toString();
    if (!/^\d+$/.test(account) || !/^\d+$/.test(requester)) {
        throw new Error('Invalid account id');
    }

    const request = db.prepare(`
        SELECT id FROM friendships
        WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'
    `).get(requester, account);

    if (!request) {
        throw new Error('Request not found');
    }

    if (accept) {
        db.prepare('UPDATE friendships SET status = ?, updated_at = ? WHERE id = ?')
            .run('accepted', now(), request.id);
    } else {
        db.prepare('DELETE FROM friendships WHERE id = ?').run(request.id);
    }
}

function removeFriendship(accountId, otherId) {
    const account = accountId.toString();
    const other = otherId.toString();
    if (!/^\d+$/.test(account) || !/^\d+$/.test(other)) {
        throw new Error('Invalid account id');
    }

    db.prepare(`
        DELETE FROM friendships
        WHERE (requester_id = ? AND addressee_id = ?)
           OR (requester_id = ? AND addressee_id = ?)
    `).run(account, other, other, account);
}

/**
 * Persist a capture (screenshot) reference for an account.
 *
 * Captures are keyed by account id, so they automatically follow a guest
 * account when it is converted into a registered one (the account id is kept
 * during registration). Duplicate saves are ignored.
 *
 * @param {string|number} accountId
 * @param {string} gameId
 * @param {string} captureId - 14-character capture identifier (no extension)
 * @returns {{captureId: string, gameId: string, createdAt: number}}
 */
function saveCapture(accountId, gameId, captureId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        throw new Error('Invalid user id arguments');
    }
    if(!gameId) 
    {
        throw new Error('Invalid game id');    
    }
    if(!captureId) 
    {
        throw new Error('Invalid capture id');    
    }

    const timestamp = now();
    db.prepare(`
        INSERT OR IGNORE INTO captures (account_id, game_id, capture_id, created_at)
        VALUES (?, ?, ?, ?)
    `).run(id, String(gameId), String(captureId), timestamp);

    return { captureId: String(captureId), gameId: String(gameId), createdAt: timestamp };
}

/**
 * List the captures saved for an account within a specific game, newest first.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @returns {Array<{captureId: string, gameId: string, createdAt: number}>}
 */
function getCaptures(accountId, gameId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId) {
        return [];
    }

    const rows = db.prepare(`
        SELECT capture_id, game_id, created_at
        FROM captures
        WHERE account_id = ? AND game_id = ?
        ORDER BY created_at DESC, id DESC
    `).all(id, String(gameId));

    return rows.map((row) => ({
        captureId: row.capture_id,
        gameId: row.game_id,
        createdAt: Number(row.created_at)
    }));
}

/**
 * Remove a saved capture reference from an account.
 *
 * Only the account that saved the capture can remove it. The underlying
 * binary file is kept so existing chat references keep rendering.
 *
 * @param {string|number|bigint} accountId
 * @param {string} captureId - 14-character capture identifier (no extension)
 * @param {string} gameId
 * @returns {boolean} true when a capture was removed
 */
function deleteCapture(accountId, captureId, gameId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !captureId || !gameId) {
        return false;
    }

    const result = db.prepare(`
        DELETE FROM captures
        WHERE account_id = ? AND capture_id = ? AND game_id = ?
    `).run(id, String(captureId), String(gameId));

    return result.changes > 0;
}

/**
 * List the favorite sprites saved for an account within a specific game.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @returns {Array<{sheet: string, spriteIndex: number}>}
 */
function getSpriteFavorites(accountId, gameId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId) {
        return [];
    }

    const rows = db.prepare(`
        SELECT sheet, sprite_index
        FROM sprite_favorites
        WHERE account_id = ? AND game_id = ?
        ORDER BY created_at DESC
    `).all(id, String(gameId));

    return rows.map((row) => ({
        sheet: row.sheet,
        spriteIndex: row.sprite_index
    }));
}

/**
 * Save a favorite sprite for an account within a specific game.
 *
 * Duplicate saves are ignored. Sprite index must be 0-7.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @param {string} sheet - Sprite sheet name (no extension)
 * @param {number} spriteIndex - Character index (0-7)
 */
function addSpriteFavorite(accountId, gameId, sheet, spriteIndex) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId || !sheet) {
        throw new Error('Invalid favorite arguments');
    }
    const index = Number(spriteIndex);
    if (!Number.isInteger(index) || index < 0 || index > 7) {
        throw new Error('Invalid sprite index');
    }

    db.prepare(`
        INSERT OR IGNORE INTO sprite_favorites (account_id, game_id, sheet, sprite_index, created_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(id, String(gameId), String(sheet), index, now());
}

/**
 * Remove a saved favorite sprite from an account.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @param {string} sheet - Sprite sheet name (no extension)
 * @param {number} spriteIndex - Character index (0-7)
 * @returns {boolean} true when a favorite was removed
 */
function removeSpriteFavorite(accountId, gameId, sheet, spriteIndex) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId || !sheet) {
        return false;
    }
    const index = Number(spriteIndex);

    const result = db.prepare(`
        DELETE FROM sprite_favorites
        WHERE account_id = ? AND game_id = ? AND sheet = ? AND sprite_index = ?
    `).run(id, String(gameId), String(sheet), index);

    return result.changes > 0;
}

function isAccountBanned(accountId) {
    const id = accountId.toString();
    const row = db.prepare('SELECT expires_at FROM banned_users WHERE account_id = ?').get(id);
    if (!row) return false;
    if (row.expires_at && row.expires_at < now()) return false;
    return true;
}

function isIpBanned(ip) {
    if (!ip) return false;
    const row = db.prepare('SELECT expires_at FROM banned_ips WHERE ip = ?').get(ip);
    if (!row) return false;
    if (row.expires_at && row.expires_at < now()) return false;
    return true;
}

function banAccount(accountId, reason, bannedBy, expiresAt) {
    const id = accountId.toString();
    if (!getAccountById(id)) {
        throw new Error('Account not found');
    }
    const timestamp = now();
    db.prepare(`
        INSERT INTO banned_users (account_id, reason, banned_by, banned_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
            reason = excluded.reason,
            banned_by = excluded.banned_by,
            banned_at = excluded.banned_at,
            expires_at = excluded.expires_at
    `).run(id, reason ?? null, bannedBy ?? null, timestamp, expiresAt ?? null);
    return { accountId: id, reason, bannedAt: timestamp, expiresAt };
}

function unbanAccount(accountId) {
    const id = accountId.toString();
    const result = db.prepare('DELETE FROM banned_users WHERE account_id = ?').run(id);
    return result.changes > 0;
}

function banIp(ip, reason, bannedBy, expiresAt) {
    if (!ip) throw new Error('IP required');
    const timestamp = now();
    db.prepare(`
        INSERT INTO banned_ips (ip, reason, banned_by, banned_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(ip) DO UPDATE SET
            reason = excluded.reason,
            banned_by = excluded.banned_by,
            banned_at = excluded.banned_at,
            expires_at = excluded.expires_at
    `).run(ip, reason ?? null, bannedBy ?? null, timestamp, expiresAt ?? null);
    return { ip, reason, bannedAt: timestamp, expiresAt };
}

function unbanIp(ip) {
    if (!ip) return false;
    const result = db.prepare('DELETE FROM banned_ips WHERE ip = ?').run(ip);
    return result.changes > 0;
}

function listBannedAccounts() {
    const rows = db.prepare(`
        SELECT bu.account_id, a.username, a.account_type, bu.reason, bu.banned_by, bu.banned_at, bu.expires_at
        FROM banned_users bu
        LEFT JOIN accounts a ON a.id = bu.account_id
        ORDER BY bu.banned_at DESC
    `).all();
    return rows.map((row) => ({
        accountId: row.account_id.toString(),
        username: row.username ?? null,
        accountType: row.account_type ?? null,
        reason: row.reason,
        bannedBy: row.banned_by,
        bannedAt: row.banned_at,
        expiresAt: row.expires_at
    }));
}

function listBannedIps() {
    const rows = db.prepare('SELECT ip, reason, banned_by, banned_at, expires_at FROM banned_ips ORDER BY banned_at DESC').all();
    return rows.map((row) => ({
        ip: row.ip,
        reason: row.reason,
        bannedBy: row.banned_by,
        bannedAt: row.banned_at,
        expiresAt: row.expires_at
    }));
}

module.exports = {
    db,
    createGuestAccount,
    getGuestAccountByUuid,
    loadGuestAccount,
    setGuestName,
    refreshGuestAccountExpiration,
    createSession,
    validateSession,
    deleteSession,
    deleteSessionsForAccount,
    getAccountById,
    getUsernameById,
    getAccountByUsername,
    registerGuestAccount,
    createRegisteredAccount,
    createAccountWithRole,
    loginAccount,
    getAccountData,
    setAccountData,
    addPlaytime,
    cleanupExpiredGuests,
    getGuestAccountTtlDays,
    getFriendships,
    createFriendRequest,
    respondFriendRequest,
    removeFriendship,
    saveCapture,
    getCaptures,
    deleteCapture,
    getSpriteFavorites,
    addSpriteFavorite,
    removeSpriteFavorite,
    isAccountBanned,
    isIpBanned,
    banAccount,
    unbanAccount,
    banIp,
    unbanIp,
    listBannedAccounts,
    listBannedIps,
    now,
    GUEST_TTL_MS,
    SESSION_TTL_MS
};