const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

// server/database.js opens its database when it is loaded, so every case runs it in a process of
// its own, on a database file of its own (AUTH_DB_PATH).
const DATABASE_MODULE = path.resolve(__dirname, '../server/database.js');

function load(setup, script) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-database-test-'));
	const file = path.join(dir, 'auth.db');
	try {
		const raw = new Database(file);
		setup(raw);
		raw.close();
		return spawnSync(process.execPath, ['-e', `
			const d = require(${JSON.stringify(DATABASE_MODULE)});
			${script}
		`], { env: { ...process.env, AUTH_DB_PATH: file }, encoding: 'utf8' });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test('a new database works', () => {
	const result = load(() => {}, `
		const g = d.createGuestAccount();
		d.addSpriteFavorite(g.accountId, 'yumenikki', 'Actor1', 1);
		d.banAccount(g.accountId, 'test', 'admin');
		process.stdout.write(JSON.stringify({
			idType: d.db.prepare('PRAGMA table_info(accounts)').all().find((c) => c.name === 'id').type,
			banned: d.isAccountBanned(g.accountId),
			fkProblems: d.db.pragma('foreign_key_check').length,
		}));
	`);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { idType: 'TEXT', banned: true, fkProblems: 0 });
});

test('a database with integer account ids is refused with a clear message', () => {
	const result = load((raw) => raw.exec(`
		CREATE TABLE accounts (id INTEGER PRIMARY KEY, account_type TEXT NOT NULL, username TEXT UNIQUE,
			password_hash TEXT, guest_uuid TEXT UNIQUE, created_at INTEGER NOT NULL,
			last_activity_at INTEGER NOT NULL, expires_at INTEGER);
	`), '');
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /integer account ids.*no longer supported/s);
});
