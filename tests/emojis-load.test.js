const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadEmojis } = require('../server/emojis-load');

test('a missing emojis folder gives an empty index instead of stopping the server', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-emojis-test-'));
	try {
		assert.deepEqual(loadEmojis(path.join(dir, 'does-not-exist')), { all: {} });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('emojis are indexed by category and in "all"', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-emojis-test-'));
	try {
		fs.mkdirSync(path.join(dir, 'faces'));
		fs.writeFileSync(path.join(dir, 'faces', 'smile.png'), 'x');
		fs.writeFileSync(path.join(dir, 'faces', 'notes.txt'), 'not an image');
		const index = loadEmojis(dir);
		assert.deepEqual(Object.keys(index.all), ['smile']);
		assert.deepEqual(Object.keys(index.faces), ['smile']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('an emojis path that is not a folder is still an error', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-emojis-test-'));
	try {
		const file = path.join(dir, 'a-file');
		fs.writeFileSync(file, 'x');
		assert.throws(() => loadEmojis(file));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
