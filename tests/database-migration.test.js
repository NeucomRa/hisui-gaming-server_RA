const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

// server/database.js opens (and migrates) its database when it is loaded, so every case runs it
// in a process of its own, on a database file of its own (AUTH_DB_PATH).
const DATABASE_MODULE = path.resolve(__dirname, '../server/database.js');

function withDbFile(setup, run) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-migration-test-'));
	const file = path.join(dir, 'auth.db');
	try {
		const raw = new Database(file);
		raw.pragma('foreign_keys = OFF');
		setup(raw);
		raw.close();
		return run(file);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// Loads server/database.js on the file, then runs `script` (which can use `d`, the module) and
// returns what the script made of `out`
function loadAndInspect(file, script = '') {
	const code = `
		const d = require(${JSON.stringify(DATABASE_MODULE)});
		const out = {};
		out.idType = d.db.prepare('PRAGMA table_info(accounts)').all().find((c) => c.name === 'id').type;
		out.legacy = d.db.prepare("SELECT name, sql FROM sqlite_master").all()
			.filter((r) => r.sql && r.sql.includes('_legacy')).map((r) => r.name);
		out.foreignKeyProblems = d.db.pragma('foreign_key_check').length;
		out.foreignKeysOn = d.db.pragma('foreign_keys', { simple: true });
		${script}
		process.stdout.write(JSON.stringify(out));
	`;
	const stdout = execFileSync(process.execPath, ['-e', code], {
		env: { ...process.env, AUTH_DB_PATH: file },
		encoding: 'utf8',
	});
	return JSON.parse(stdout);
}

// What the oldest databases look like: integer ids, and a sprite_favorites table that exists
// before the migration runs (so that it is one of the tables the migration does not rebuild).
function createOldDatabase(raw) {
	raw.exec(`
		CREATE TABLE accounts (
			id INTEGER PRIMARY KEY, account_type TEXT NOT NULL, username TEXT UNIQUE, password_hash TEXT,
			guest_uuid TEXT UNIQUE, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, expires_at INTEGER
		);
		CREATE TABLE sessions (
			token TEXT PRIMARY KEY, account_id INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		);
		CREATE TABLE account_data (
			account_id INTEGER PRIMARY KEY, achievements TEXT DEFAULT '{}', items TEXT DEFAULT '{}',
			progress TEXT DEFAULT '{}', custom_data TEXT DEFAULT '{}',
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		);
		CREATE TABLE friendships (
			id INTEGER PRIMARY KEY, requester_id INTEGER NOT NULL, addressee_id INTEGER NOT NULL,
			status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		);
		CREATE TABLE captures (
			id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, game_id TEXT NOT NULL,
			capture_id TEXT NOT NULL, created_at INTEGER NOT NULL
		);
		CREATE TABLE sprite_favorites (
			account_id INTEGER NOT NULL, game_id TEXT NOT NULL, sheet TEXT NOT NULL,
			sprite_index INTEGER NOT NULL, created_at INTEGER NOT NULL,
			PRIMARY KEY (account_id, game_id, sheet, sprite_index),
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		);
		INSERT INTO accounts VALUES (7, 'guest', NULL, NULL, 'guest-uuid-7', 1000, 1000, NULL);
		INSERT INTO accounts VALUES (8, 'registered', 'someone', 'hash', NULL, 1000, 1000, NULL);
		INSERT INTO sessions VALUES ('token-7', 7, 1000, 99999999999999);
		INSERT INTO account_data (account_id) VALUES (7);
		INSERT INTO sprite_favorites VALUES (7, 'yumenikki', 'Actor1', 3, 1000);
	`);
}

// What a database looks like after the first version of the migration ran on it
function createBrokenDatabase(raw) {
	raw.exec(`
		CREATE TABLE accounts (
			id TEXT PRIMARY KEY,
			account_type TEXT NOT NULL CHECK (account_type IN ('guest', 'registered')),
			username TEXT UNIQUE, password_hash TEXT, guest_uuid TEXT UNIQUE,
			created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, expires_at INTEGER,
			role INTEGER NOT NULL DEFAULT 0 CHECK (role IN (0, 1, 2))
		);
		CREATE TABLE sprite_favorites (
			account_id TEXT NOT NULL, game_id TEXT NOT NULL, sheet TEXT NOT NULL,
			sprite_index INTEGER NOT NULL, created_at INTEGER NOT NULL,
			PRIMARY KEY (account_id, game_id, sheet, sprite_index),
			FOREIGN KEY (account_id) REFERENCES "accounts_legacy"(id) ON DELETE CASCADE
		);
		CREATE INDEX idx_sprite_favorites_account_game ON sprite_favorites(account_id, game_id);
		CREATE TABLE banned_users (
			id INTEGER PRIMARY KEY, account_id TEXT NOT NULL UNIQUE, reason TEXT, banned_by TEXT,
			banned_at INTEGER NOT NULL, expires_at INTEGER,
			FOREIGN KEY (account_id) REFERENCES "accounts_legacy"(id) ON DELETE CASCADE
		);
		INSERT INTO accounts VALUES ('7', 'guest', NULL, NULL, 'guest-uuid-7', 1000, 1000, NULL, 0);
		INSERT INTO accounts VALUES ('8', 'registered', 'someone', 'hash', NULL, 1000, 1000, NULL, 0);
		INSERT INTO sprite_favorites VALUES ('7', 'yumenikki', 'Actor1', 3, 1000);
		INSERT INTO banned_users (account_id, reason, banned_by, banned_at) VALUES ('7', 'spam', 'admin', 1000);
	`);
}

const USE_THE_TABLES = `
	d.addSpriteFavorite('7', 'yumenikki', 'Actor2', 5);
	out.favorites = d.db.prepare('SELECT count(*) c FROM sprite_favorites').get().c;
	d.banAccount('8', 'rule breaking', 'admin');
	out.bannedBefore = d.isAccountBanned('8');
	out.unbanned = d.unbanAccount('8');
	d.banAccount('7', 'again', 'admin');
	out.banned = d.isAccountBanned('7');
	out.bannedRows = d.db.prepare('SELECT count(*) c FROM banned_users').get().c;
	out.indexes = d.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sprite_favorites'").all().map((r) => r.name);
`;

test('migrating integer ids keeps every table pointing at accounts and keeps the data', () => {
	const out = withDbFile(createOldDatabase, (file) => loadAndInspect(file, USE_THE_TABLES + `
		out.accounts = d.db.prepare('SELECT id FROM accounts ORDER BY id').all().map((r) => r.id);
		out.session = d.db.prepare("SELECT account_id FROM sessions WHERE token = 'token-7'").get();
		out.data = d.db.prepare('SELECT count(*) c FROM account_data').get().c;
	`));
	assert.equal(out.idType, 'TEXT');
	assert.deepEqual(out.legacy, [], 'nothing may refer to a *_legacy table afterwards');
	assert.equal(out.foreignKeyProblems, 0);
	assert.equal(out.foreignKeysOn, 1, 'foreign keys are switched on again');
	assert.deepEqual(out.accounts, ['7', '8']);
	assert.deepEqual(out.session, { account_id: '7' });
	assert.equal(out.data, 1);
	// the favourite that was there before, and the one that was just added
	assert.equal(out.favorites, 2);
	// banning works (this is what failed with "no such table: main.accounts_legacy")
	assert.equal(out.bannedBefore, true);
	assert.equal(out.unbanned, true);
	assert.equal(out.banned, true);
	assert.equal(out.bannedRows, 1);
});

test('a database that was already broken by the first version of the migration is repaired', () => {
	const file = (setup) => withDbFile(setup, (f) => {
		const first = loadAndInspect(f);
		// loading it a second time must not change anything and must not fail
		const second = loadAndInspect(f, USE_THE_TABLES);
		return { first, second };
	});
	const { first, second } = file(createBrokenDatabase);
	assert.deepEqual(first.legacy, []);
	assert.deepEqual(second.legacy, []);
	assert.equal(second.foreignKeyProblems, 0);
	assert.equal(second.foreignKeysOn, 1);
	// the row that was there, plus the one that was added
	assert.equal(second.favorites, 2);
	assert.equal(second.banned, true);
	// banned_users had one row (account 7); 8 was banned and unbanned; 7 is banned again (upsert)
	assert.equal(second.bannedRows, 1);
	assert.ok(second.indexes.includes('idx_sprite_favorites_account_game'), 'the index is rebuilt too');
});

test('a new database needs no migration and no repair', () => {
	const out = withDbFile(() => {}, (file) => loadAndInspect(file, `
		const g = d.createGuestAccount();
		d.addSpriteFavorite(g.accountId, 'yumenikki', 'Actor1', 1);
		out.favorites = d.db.prepare('SELECT count(*) c FROM sprite_favorites').get().c;
	`));
	assert.equal(out.idType, 'TEXT');
	assert.deepEqual(out.legacy, []);
	assert.equal(out.favorites, 1);
});
