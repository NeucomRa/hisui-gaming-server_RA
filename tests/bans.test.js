const test = require('node:test');
const assert = require('node:assert/strict');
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
