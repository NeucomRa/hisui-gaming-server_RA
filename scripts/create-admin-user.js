#!/usr/bin/env node

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const dbPath = path.resolve(__dirname, '../../data/auth.db');
const dataDir = path.dirname(dbPath);

if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const db = new Database(dbPath);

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
    `);
}

initializeSchema();

function hashPassword(password) {
    return bcrypt.hashSync(password, 12);
}

function generateAccountId() {
    const buffer = crypto.randomBytes(8);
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

function generateRandomString(length = 16) {
    return crypto.randomBytes(length).toString('base64url').slice(0, length);
}

function createAccountWithRole(username, password, role) {
    if (role !== 1 && role !== 2) {
        throw new Error('Invalid role. Use 1 for moderator, 2 for admin');
    }
    const accountId = generateUniqueAccountId();
    const passwordHash = hashPassword(password);
    const timestamp = Date.now();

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

function printUsage() {
    console.log(`
Usage: node scripts/create-admin-user.js [options]

Options:
  --role <role>       Role to assign: "moderator" (1) or "admin" (2) [required]
  --username <name>   Username for the account (auto-generated if not provided)
  --password <pass>   Password for the account (auto-generated if not provided)
  --help              Show this help message

Examples:
  node scripts/create-admin-user.js --role admin
  node scripts/create-admin-user.js --role moderator --username mymod --password mypass
  node scripts/create-admin-user.js --role admin --username myadmin
`);
    process.exit(1);
}

const args = process.argv.slice(2);
const options = {};

for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
        printUsage();
    } else if (arg === '--role') {
        options.role = args[++i];
    } else if (arg === '--username') {
        options.username = args[++i];
    } else if (arg === '--password') {
        options.password = args[++i];
    }
}

if (!options.role) {
    console.error('Error: --role is required');
    printUsage();
}

let role;
if (options.role === 'moderator' || options.role === '1') {
    role = 1;
} else if (options.role === 'admin' || options.role === '2') {
    role = 2;
} else {
    console.error('Error: Invalid role. Use "moderator" (1) or "admin" (2)');
    process.exit(1);
}

const username = options.username || `user_${generateRandomString(8)}`;
const password = options.password || generateRandomString(16);

try {
    const result = createAccountWithRole(username, password, role);
    const roleName = role === 1 ? 'Moderator' : 'Admin';
    console.log(`${roleName} account created successfully!`);
    console.log(`Account ID: ${result.accountId}`);
    console.log(`Username: ${result.username}`);
    console.log(`Password: ${password}`);
    console.log('');
    console.log('IMPORTANT: Save the password now - it cannot be recovered!');
} catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
} finally {
    db.close();
}