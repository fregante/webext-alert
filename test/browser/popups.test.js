// Real browser tests of the published module and page: run `npm run build` first
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
	after,
	before,
	describe,
	it,
} from 'node:test';
import {optimizeHtml} from '@parcel/rust';
import puppeteer from 'puppeteer';
import {build} from 'vite';

const repository = path.resolve(import.meta.dirname, '../..');
const publishedModule = path.join(repository, 'distribution/module/index.js');

if (!fs.existsSync(publishedModule)) {
	throw new Error('distribution/ is missing, run `npm run build` first');
}

const fixture = path.join(import.meta.dirname, 'extension');
const publishedPage = path.join(repository, 'distribution/web');

const variants = [
	{name: 'published page', transform: html => html},
	{
		name: 'page minified by Parcel',
		transform(html) {
			// What Parcel does to the page of anyone who bundles it with `url:webext-alert/page.html`
			const minified = Buffer.from(optimizeHtml({code: Buffer.from(html), xml: false}).code).toString();
			if (minified === html) {
				throw new Error('Expected Parcel to minify the page');
			}

			return minified;
		},
	},
];

// Bundle the test extension against the published module, then copy the published page next to it
async function buildExtension(background, transformPage) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'webext-alert-'));

	await build({
		configFile: false,
		logLevel: 'silent',
		root: fixture,
		publicDir: false,
		resolve: {alias: {'webext-alert': publishedModule}},
		build: {
			outDir: directory,
			emptyOutDir: false,
			minify: false,
			rollupOptions: {
				input: path.join(fixture, background),
				output: {entryFileNames: 'background.js'},
			},
		},
	});

	for (const file of ['manifest.json', 'runner.html']) {
		fs.copyFileSync(path.join(fixture, file), path.join(directory, file));
	}

	fs.mkdirSync(path.join(directory, 'webext-alert'));
	for (const file of fs.readdirSync(publishedPage)) {
		const content = fs.readFileSync(path.join(publishedPage, file), 'utf8');
		fs.writeFileSync(path.join(directory, 'webext-alert', file), file.endsWith('.html') ? transformPage(content) : content);
	}

	return directory;
}

// Launches a browser with a freshly built test extension and returns a function to use the popups it opens
async function launchExtension({background = 'background.js', transformPage = html => html, getPopupUrl}) {
	const directory = await buildExtension(background, transformPage);
	const browser = await puppeteer.launch({
		headless: true,
		enableExtensions: [directory],
		// The sandbox isn't available as root or on the CI runners
		args: process.env.CI || process.getuid?.() === 0 ? ['--no-sandbox'] : [],
	});

	const worker = await browser.waitForTarget(target => target.type() === 'service_worker' && target.url().startsWith('chrome-extension://'));
	// `URL.origin` is opaque for extension URLs
	const extensionOrigin = `chrome-extension://${new URL(worker.url()).host}`;
	const popupUrl = getPopupUrl(extensionOrigin);
	const runner = await browser.newPage();
	await runner.goto(`${extensionOrigin}/runner.html`);

	// Calls the library from the service worker, then lets `interact` use the popup it opens
	async function usePopup({call, args, expectedMessage}, interact) {
		const knownTargets = new Set(browser.targets());
		const answer = runner.evaluate(
			(testCall, testArguments) => chrome.runtime.sendMessage({testCall, args: testArguments}),
			call,
			args,
		);
		const target = await browser.waitForTarget(
			target => !knownTargets.has(target) && target.type() === 'page' && target.url().startsWith(popupUrl),
			{timeout: 5000},
		);
		const closed = new Promise(resolve => {
			browser.on('targetdestroyed', function onDestroyed(destroyed) {
				if (destroyed !== target) {
					return;
				}

				browser.off('targetdestroyed', onDestroyed);
				resolve();
			});
		});

		const page = await target.asPage();
		const problems = [];
		page.on('pageerror', error => {
			problems.push(String(error));
		});
		page.on('requestfailed', request => {
			problems.push(`Request failed: ${request.url()}`);
		});
		page.on('console', message => {
			if (message.type() === 'error') {
				problems.push(message.text());
			}
		});

		page.setDefaultTimeout(5000);

		let ui;
		try {
			await page.waitForFunction(message => document.querySelector('main')?.textContent === message, {}, expectedMessage);
			ui = await interact(page);
		} catch (error) {
			// Otherwise the popup would stay open and block the next test
			await page.close();
			throw error;
		}

		await closed;
		return {answer: await answer, problems, ui};
	}

	return {
		usePopup,
		async close() {
			await browser.close();
			fs.rmSync(directory, {recursive: true, force: true});
		},
	};
}

for (const variant of variants) {
	describe(`popups with the ${variant.name}`, () => {
		let extension;

		before(async () => {
			extension = await launchExtension({
				transformPage: variant.transform,
				getPopupUrl: origin => `${origin}/webext-alert/index.html`,
			});
		});

		after(async () => {
			await extension?.close();
		});

		const usePopup = (...arguments_) => extension.usePopup(...arguments_);

		const getUi = page => page.evaluate(() => ({
			stylesApplied: (document.styleSheets[0]?.cssRules.length ?? 0) > 0,
			input: document.querySelector('input:not([type="submit"])')?.hidden === false,
			inputValue: document.querySelector('input:not([type="submit"])')?.value,
			cancel: document.querySelector('button[type="button"]')?.hidden === false,
			focused: document.activeElement.matches('input[type="submit"]') ? 'ok' : document.activeElement.tagName.toLowerCase(),
		}));

		it('alert() should show the message, focus Ok and close on Ok', async t => {
			const {answer, problems, ui} = await usePopup({call: 'alert', args: ['Hello alert'], expectedMessage: 'Hello alert'}, async page => {
				await page.waitForFunction(() => document.activeElement?.matches('input[type="submit"]'));
				const ui = await getUi(page);
				await page.click('input[type="submit"]');
				return ui;
			});

			t.assert.deepStrictEqual(ui, {
				stylesApplied: true, input: false, inputValue: '', cancel: false, focused: 'ok',
			});
			t.assert.deepStrictEqual(answer, {value: null});
			t.assert.deepStrictEqual(problems, []);
		});

		it('confirm() should resolve to true on Ok', async t => {
			const {answer, problems, ui} = await usePopup({call: 'confirm', args: ['Sure?'], expectedMessage: 'Sure?'}, async page => {
				await page.waitForFunction(() => document.activeElement?.matches('input[type="submit"]'));
				const ui = await getUi(page);
				await page.click('input[type="submit"]');
				return ui;
			});

			t.assert.deepStrictEqual(ui, {
				stylesApplied: true, input: false, inputValue: '', cancel: true, focused: 'ok',
			});
			t.assert.deepStrictEqual(answer, {value: true});
			t.assert.deepStrictEqual(problems, []);
		});

		for (const [call, value] of [['alert', null], ['confirm', true]]) {
			it(`${call}() should submit with Enter`, async t => {
				const {answer, problems} = await usePopup({call, args: ['Enter to continue'], expectedMessage: 'Enter to continue'}, async page => {
					await page.waitForFunction(() => document.activeElement?.matches('input[type="submit"]'));
					await page.keyboard.down('Enter');
				});

				t.assert.deepStrictEqual(answer, {value});
				t.assert.deepStrictEqual(problems, []);
			});
		}

		it('confirm() should resolve to false on Cancel', async t => {
			const {answer, problems} = await usePopup({call: 'confirm', args: ['Sure again?'], expectedMessage: 'Sure again?'}, async page => {
				await page.click('button[type="button"]');
			});

			t.assert.deepStrictEqual(answer, {value: false});
			t.assert.deepStrictEqual(problems, []);
		});

		it('prompt() should focus the input with the default value and resolve to the typed text on Ok', async t => {
			const {answer, problems, ui} = await usePopup({call: 'prompt', args: ['Your name?', 'Ada'], expectedMessage: 'Your name?'}, async page => {
				await page.waitForFunction(() => document.activeElement?.matches('input:not([type="submit"])'));
				const ui = await getUi(page);
				await page.$eval('input:not([type="submit"])', input => {
					input.select();
				});
				await page.keyboard.type('Grace');
				await page.click('input[type="submit"]');
				return ui;
			});

			t.assert.deepStrictEqual(ui, {
				stylesApplied: true, input: true, inputValue: 'Ada', cancel: true, focused: 'input',
			});
			t.assert.deepStrictEqual(answer, {value: 'Grace'});
			t.assert.deepStrictEqual(problems, []);
		});

		it('prompt() should submit with Enter', async t => {
			const {answer, problems} = await usePopup({call: 'prompt', args: ['Name via Enter?', 'Lin'], expectedMessage: 'Name via Enter?'}, async page => {
				await page.waitForFunction(() => document.activeElement?.matches('input:not([type="submit"])'));
				await page.keyboard.down('Enter');
			});

			t.assert.deepStrictEqual(answer, {value: 'Lin'});
			t.assert.deepStrictEqual(problems, []);
		});

		it('prompt() should resolve to null on Cancel', async t => {
			const {answer, problems} = await usePopup({call: 'prompt', args: ['Cancel me?', 'x'], expectedMessage: 'Cancel me?'}, async page => {
				await page.click('button[type="button"]');
			});

			t.assert.deepStrictEqual(answer, {value: null});
			t.assert.deepStrictEqual(problems, []);
		});
	});
}

describe('alert() in a window, without a local page', () => {
	let extension;

	before(async () => {
		extension = await launchExtension({
			background: 'background-without-local-page.js',
			getPopupUrl: () => 'data:text/html',
		});
	});

	after(async () => {
		await extension?.close();
	});

	for (const [name, close] of [
		['Ok', page => page.click('input[type="submit"]')],
		['Enter', page => page.keyboard.down('Enter')],
	]) {
		it(`should show the message, focus Ok and close on ${name}`, async t => {
			const {answer, problems} = await extension.usePopup({call: 'alert', args: ['Hello window'], expectedMessage: 'Hello window'}, async page => {
				await page.waitForFunction(() => document.activeElement?.matches('input[type="submit"]'));
				await close(page);
			});

			t.assert.deepStrictEqual(answer, {value: null});
			t.assert.deepStrictEqual(problems, []);
		});
	}
});
