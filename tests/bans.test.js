const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// These tests create and remove accounts, so they use a database of their own and never
// touch the real one (a failing test used to leave admin and moderator accounts behind).
const testDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-bans-test-'));
process.env.AUTH_DB_PATH = path.join(testDbDir, 'auth.db');

const MapServer = require('../server/mapserver');
const GameServer = require('../server/gameserver');
const {
	db,
	isAccountBanned,
	isIpBanned,
	banAccount,
	unbanAccount,
	banIp,
	unbanIp,
	listBannedAccounts,
	listBannedIps,
	createGuestAccount,
	createSession,
	now
} = require('../server/database');

function purgeAccount(accountId) {
	const id = accountId.toString();
	db.prepare('DELETE FROM sessions WHERE account_id = ?').run(id);
	db.prepare('DELETE FROM account_data WHERE account_id = ?').run(id);
	db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
}

function makeClient(connectionId, banned = false) {
	const out = [];
	return {
		connectionId,
		accountId: String(connectionId),
		isBanned: banned,
		mdata: { getFull: () => [], set: () => {} },
		sendConnectPacket: (c) => out.push(['connect', c.connectionId]),
		sendInMapPacket: (c) => out.push(['inmap', c.connectionId]),
		sendDisconnectPacket: (c) => out.push(['disconnect', c.connectionId]),
		sendMDataPackets: (slots) => out.push(['mdata', slots]),
		sent: () => out,
		clear: () => { out.length = 0; }
	};
}

test('database: account ban and unban', () => {
	const { accountId } = createGuestAccount();
	try {
		assert.equal(isAccountBanned(accountId), false);
		assert.equal(unbanAccount(accountId), false);

		banAccount(accountId, 'rule breaking', 'moderator');
		assert.equal(isAccountBanned(accountId), true);

		// re-banning upserts the row
		banAccount(accountId, 'spam', 'admin');
		assert.equal(isAccountBanned(accountId), true);

		const listed = listBannedAccounts();
		assert.equal(listed.some((row) => row.accountId === accountId), true);
		const row = listed.find((row) => row.accountId === accountId);
		assert.equal(row.reason, 'spam');

		assert.equal(unbanAccount(accountId), true);
		assert.equal(isAccountBanned(accountId), false);
		assert.equal(listBannedAccounts().some((row) => row.accountId === accountId), false);
		assert.equal(unbanAccount(accountId), false);
	} finally {
		db.prepare('DELETE FROM banned_users WHERE account_id = ?').run(accountId.toString());
		purgeAccount(accountId);
	}
});

test('database: expired account ban is not enforced', () => {
	const { accountId } = createGuestAccount();
	try {
		db.prepare(`
			INSERT INTO banned_users (account_id, reason, banned_by, banned_at, expires_at)
			VALUES (?, ?, ?, ?, ?)
		`).run(accountId.toString(), 'temporary', 'admin', now() - 10000, now() - 1000);
		assert.equal(isAccountBanned(accountId), false);
	} finally {
		db.prepare('DELETE FROM banned_users WHERE account_id = ?').run(accountId.toString());
		purgeAccount(accountId);
	}
});

test('database: ip ban and unban', () => {
	try {
		assert.equal(isIpBanned('203.0.113.10'), false);
		assert.equal(unbanIp('203.0.113.10'), false);

		banIp('203.0.113.10', 'attack', 'admin');
		assert.equal(isIpBanned('203.0.113.10'), true);
		assert.equal(listBannedIps().some((row) => row.ip === '203.0.113.10'), true);

		assert.equal(unbanIp('203.0.113.10'), true);
		assert.equal(isIpBanned('203.0.113.10'), false);
		assert.equal(listBannedIps().some((row) => row.ip === '203.0.113.10'), false);
	} finally {
		db.prepare('DELETE FROM banned_ips WHERE ip = ?').run('203.0.113.10');
	}
});

test('database: expired ip ban is not enforced', () => {
	try {
		db.prepare(`
			INSERT INTO banned_ips (ip, reason, banned_by, banned_at, expires_at)
			VALUES (?, ?, ?, ?, ?)
		`).run('198.51.100.23', 'temporary', 'admin', now() - 10000, now() - 1000);
		assert.equal(isIpBanned('198.51.100.23'), false);
	} finally {
		db.prepare('DELETE FROM banned_ips WHERE ip = ?').run('198.51.100.23');
	}
});

test('map: banned joining client is not announced to others', () => {
	const gameserver = new GameServer('test', null);
	const map = gameserver.getMap(1);
	const normal = makeClient(1);
	const banned = makeClient(2, true);

	map.connectClient(normal);
	normal.clear();
	map.connectClient(banned);

	const normalTraffic = normal.sent();
	assert.ok(!normalTraffic.some((m) => m[0] === 'connect' || m[0] === 'inmap'),
		'normal client must not receive connect/inmap about banned client');

	const bannedTraffic = banned.sent();
	assert.ok(bannedTraffic.some((m) => m[0] === 'inmap' && m[1] === 1),
		'banned client must receive inmap about normal client');
});

test('map: disconnect of banned client is not announced', () => {
	const gameserver = new GameServer('test', null);
	const map = gameserver.getMap(2);
	const normal = makeClient(1);
	const banned = makeClient(2, true);

	map.connectClient(normal);
	map.connectClient(banned);
	normal.clear();

	map.disconnectClient(banned);
	assert.equal(normal.sent().length, 0,
		'normal client must not receive disconnect about banned client');
});

test('map: packets from a banned client are ignored and not broadcast', () => {
	const gameserver = new GameServer('test', null);
	const map = gameserver.getMap(3);
	const normal = makeClient(1);
	const banned = makeClient(2, true);

	map.connectClient(normal);
	map.connectClient(banned);
	normal.clear();
	banned.clear();

	map.processDataPacket(banned, {
		flags: { broadcastForMap: 1 },
		slot: 9,
		data: Buffer.from([42])
	});
	assert.equal(normal.sent().length, 0, 'normal client must not receive data from banned client');
	assert.equal(banned.sent().length, 0, 'banned client must not receive its own echoed data');

	// a normal client's data still reaches everyone, including the banned client
	normal.clear();
	banned.clear();
	map.processDataPacket(normal, {
		flags: { broadcastForMap: 1 },
		slot: 9,
		data: Buffer.from([7])
	});
	assert.ok(banned.sent().some((m) => m[0] === 'mdata'),
		'banned client must still receive packets from other players');
});

test('ban routes: enforce roles, ban by accountId or username, and unban', async () => {
	const express = require('express');
	const http = require('http');
	const {
		createRegisteredAccount,
		createAccountWithRole,
		createSession,
		deleteSessionsForAccount
	} = require('../server/database');
	const createBanRouter = require('../server/ban-routes');

	const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
	const regular = createRegisteredAccount(`reg_${suffix}`, 'password123');
	const mod = createAccountWithRole(`mod_${suffix}`, 'password123', 1);
	const admin = createAccountWithRole(`adm_${suffix}`, 'password123', 2);

	const regSession = createSession(regular.accountId);
	const modSession = createSession(mod.accountId);
	const adminSession = createSession(admin.accountId);

	let bannedAccountId = null;
	const fakeMainServer = {
		findClientByConnectionId: () => null,
		findClientByUsername: () => null,
		setAccountBanned: (id, flag) => { if (flag) bannedAccountId = String(id); },
		setIpBanned: () => {}
	};

	const app = express();
	app.use(express.json());
	app.use('/api', createBanRouter(fakeMainServer));

	const server = http.createServer(app);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	const baseUrl = `http://127.0.0.1:${port}`;

	const callApi = async (path, method, token, body) => {
		const res = await fetch(`${baseUrl}${path}`, {
			method,
			headers: {
				'Content-Type': 'application/json',
				...(token ? { Authorization: `Bearer ${token}` } : {})
			},
			body: body ? JSON.stringify(body) : undefined
		});
		return { status: res.status, data: await res.json() };
	};

	try {
		// Unauthenticated -> 401
		const unauth = await callApi('/api/bans', 'GET');
		assert.equal(unauth.status, 401);

		// Regular user -> 403
		const regBan = await callApi('/api/bans/account', 'POST', regSession.token, {
			accountId: regular.accountId
		});
		assert.equal(regBan.status, 403);

		// Moderator cannot ban admin -> 403
		const modBanAdmin = await callApi('/api/bans/account', 'POST', modSession.token, {
			accountId: admin.accountId,
			reason: 'test'
		});
		assert.equal(modBanAdmin.status, 403);

		// Moderator can ban regular user by username -> 200
		const modBanUser = await callApi('/api/bans/account', 'POST', modSession.token, {
			username: regular.username,
			reason: 'griefing'
		});
		assert.equal(modBanUser.status, 200);
		assert.equal(modBanUser.data.success, true);
		assert.equal(bannedAccountId, String(regular.accountId));

		// List bans includes the banned user
		const listRes = await callApi('/api/bans', 'GET', modSession.token);
		assert.equal(listRes.status, 200);
		assert.ok(listRes.data.accounts.some((a) => a.accountId === String(regular.accountId)));

		// Admin can ban moderator -> 200
		const adminBanMod = await callApi('/api/bans/account', 'POST', adminSession.token, {
			accountId: mod.accountId,
			reason: 'abuse'
		});
		assert.equal(adminBanMod.status, 200);

		// Unban both
		const unbanReg = await callApi('/api/bans/unban', 'POST', adminSession.token, {
			accountId: regular.accountId
		});
		assert.equal(unbanReg.status, 200);
		assert.equal(unbanReg.data.success, true);

		const unbanMod = await callApi('/api/bans/unban', 'POST', adminSession.token, {
			accountId: mod.accountId
		});
		assert.equal(unbanMod.status, 200);
		assert.equal(unbanMod.data.success, true);
	} finally {
		server.close();
		deleteSessionsForAccount(regular.accountId);
		deleteSessionsForAccount(mod.accountId);
		deleteSessionsForAccount(admin.accountId);
		db.prepare('DELETE FROM banned_users WHERE account_id IN (?, ?, ?)').run(
			String(regular.accountId),
			String(mod.accountId),
			String(admin.accountId)
		);
		db.prepare('DELETE FROM accounts WHERE id IN (?, ?, ?)').run(
			String(regular.accountId),
			String(mod.accountId),
			String(admin.accountId)
		);
	}
});

test.after(() => {
	db.close();
	fs.rmSync(testDbDir, { recursive: true, force: true });
});
