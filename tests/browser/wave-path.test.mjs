import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium, firefox, webkit } from 'playwright';

const source = readFileSync(new URL('../../dist/index.js', import.meta.url), 'utf8');
const engines = { chromium, firefox, webkit };
const names = (process.env.WAVE_PATH_TEST_BROWSERS ?? 'chromium,firefox,webkit').split(',');

for (const name of names) {
  if (!Object.hasOwn(engines, name)) throw new Error(`Unknown browser: ${name}`);

  test(name, { timeout: 30000 }, async (t) => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setContent('<!doctype html><body></body>');
    await page.evaluate(async (code) => {
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      try {
        window.WavePath = (await import(url)).default;
      } finally {
        URL.revokeObjectURL(url);
      }
      window.nativeRequest = requestAnimationFrame;
      window.nativeCancel = cancelAnimationFrame;
      window.testFrames = new Map();
      let nextId = 0;
      window.requestAnimationFrame = (callback) => {
        window.testFrames.set(++nextId, callback);
        return nextId;
      };
      window.cancelAnimationFrame = (id) => window.testFrames.delete(id);
      window.frame = (timestamp) => {
        const callbacks = Array.from(window.testFrames.values());
        window.testFrames.clear();
        for (const callback of callbacks) callback(timestamp);
      };
      Object.defineProperty(window, 'crypto', { configurable: true, value: undefined });
      Math.random = () => 0.25;
      window.fixture = (options = {}) => {
        document.body.innerHTML =
          '<svg id="overlay" viewBox="0 0 100 100" width="200" height="200">' +
          '<path fill="red"/><path fill="green"/><path fill="blue"/></svg>';
        const wave = new window.WavePath({
          svgEl: '#overlay',
          duration: 1,
          delayPaths: 0.25,
          ...options,
        });
        wave.init();
        return { wave, paths: Array.from(document.querySelectorAll('path')) };
      };
      window.snapshot = (paths) => paths.map((path) => path.getAttribute('d'));
      window.coverage = (paths) =>
        paths.map((path) => {
          let mask = '';
          for (let y = 5; y < 100; y += 10) {
            for (let x = 5; x < 100; x += 10) {
              mask += path.isPointInFill(new DOMPoint(x, y)) ? '1' : '0';
            }
          }
          return mask;
        });
    }, source);

    await t.test('real SVG fill, layer order, endpoints and idempotence', async () => {
      const result = await page.evaluate(async () => {
        const { wave, paths } = window.fixture();
        const empty = window.coverage(paths);
        const opening = wave.open();
        window.frame(0);
        window.frame(250);
        const staggeredOpen = window.coverage(paths);
        window.frame(1500);
        await opening;
        const full = window.coverage(paths);
        const openedD = window.snapshot(paths);
        await wave.open();
        const idempotentOpen = JSON.stringify(openedD) === JSON.stringify(window.snapshot(paths));
        const closing = wave.close();
        window.frame(2000);
        window.frame(2250);
        const staggeredClose = window.coverage(paths);
        window.frame(3500);
        await closing;
        const closed = window.coverage(paths);
        const closedD = window.snapshot(paths);
        await wave.close();
        return {
          empty,
          full,
          closed,
          idempotentOpen,
          idempotentClose: JSON.stringify(closedD) === JSON.stringify(window.snapshot(paths)),
          staggeredOpen,
          staggeredClose,
          pending: window.testFrames.size,
        };
      });
      assert.deepEqual(result.empty, Array(3).fill('0'.repeat(100)));
      assert.deepEqual(result.full, Array(3).fill('1'.repeat(100)));
      assert.deepEqual(result.closed, result.empty);
      assert.ok(result.staggeredOpen[0].includes('1'));
      assert.equal(result.staggeredOpen[1], result.empty[1]);
      assert.equal(result.staggeredOpen[2], result.empty[2]);
      assert.equal(result.staggeredClose[0], result.full[0]);
      assert.equal(result.staggeredClose[1], result.full[1]);
      assert.ok(result.staggeredClose[2].includes('0'));
      assert.equal(result.idempotentOpen, true);
      assert.equal(result.idempotentClose, true);
      assert.equal(result.pending, 0);
    });

    await t.test('stopped layers retain their visible fill when resumed or reversed', async () => {
      const results = await page.evaluate(async () => {
        const results = [];
        for (const direction of ['open', 'close']) {
          for (const delayPaths of [0, 0.25]) {
            for (const reverse of [false, true]) {
              for (const elapsed of [0, 400]) {
                const { wave, paths } = window.fixture({
                  isOpened: direction === 'close',
                  delayPaths,
                });
                const original = wave[direction]();
                if (elapsed > 0) {
                  window.frame(0);
                  window.frame(elapsed);
                }
                wave.stopIfActive();
                await original;
                const before = window.coverage(paths);
                const beforeD = window.snapshot(paths);
                const target = reverse ? (direction === 'open' ? 'close' : 'open') : direction;
                const remaining = reverse ? elapsed : wave.totalDurationMs() - elapsed;
                const resumed = wave[target]();
                const after = window.coverage(paths);
                const afterD = window.snapshot(paths);
                if (remaining > 0) window.frame(2000);
                const firstFrame = window.coverage(paths);
                if (remaining > 0) window.frame(2000 + remaining);
                await resumed;
                results.push({
                  label: `${direction}/${delayPaths}/${reverse}/${elapsed}`,
                  before,
                  after,
                  firstFrame,
                  samePath: remaining === 0 || JSON.stringify(beforeD) === JSON.stringify(afterD),
                  endpoint: window.coverage(paths),
                  opened: target === 'open',
                  pending: window.testFrames.size,
                });
              }
            }
          }
        }
        return results;
      });
      for (const result of results) {
        assert.deepEqual(result.after, result.before, result.label);
        assert.deepEqual(result.firstFrame, result.before, result.label);
        assert.equal(result.samePath, true, result.label);
        assert.deepEqual(result.endpoint, Array(3).fill((result.opened ? '1' : '0').repeat(100)));
        assert.equal(result.pending, 0, result.label);
      }
    });

    await t.test('selectors, SVG namespaces and iframe containers', async () => {
      const result = await page.evaluate(async () => {
        const { wave, paths } = window.fixture({ pathEl: '*' });
        const svg = document.querySelector('svg');
        const rect = document.createElementNS(svg.namespaceURI, 'rect');
        const htmlPath = document.createElement('path');
        svg.append(rect, htmlPath);
        wave.init();
        const duration = wave.totalDurationMs();
        const errors = [];
        for (const options of [{ svgEl: '[' }, { svgEl: svg, pathEl: '[' }]) {
          const invalid = new window.WavePath(options);
          try {
            invalid.init();
          } catch (error) {
            errors.push(error.name);
          }
          if (invalid.totalDurationMs() !== 0) throw new Error('Invalid init retained paths');
        }
        const iframe = document.createElement('iframe');
        const loaded = new Promise((resolve) =>
          iframe.addEventListener('load', resolve, { once: true }),
        );
        iframe.srcdoc = '<svg xmlns="http://www.w3.org/2000/svg"><g><path/></g></svg>';
        document.body.append(iframe);
        await loaded;
        const foreign = new window.WavePath({
          svgEl: iframe.contentDocument.querySelector('g'),
          duration: 0,
          delayPaths: 0,
        });
        foreign.init();
        await foreign.open();
        const foreignPath = iframe.contentDocument.querySelector('path').getAttribute('d');
        wave.destroy();
        wave.destroy();
        wave.init();
        return {
          duration,
          errors,
          rectD: rect.getAttribute('d'),
          htmlD: htmlPath.getAttribute('d'),
          foreignPath,
          reinitialized: window.coverage(paths),
        };
      });
      assert.equal(result.duration, 1500);
      assert.deepEqual(result.errors, ['SyntaxError', 'SyntaxError']);
      assert.equal(result.rectD, null);
      assert.equal(result.htmlD, null);
      assert.match(result.foreignPath, /V 100 H 0$/);
      assert.deepEqual(result.reinitialized, Array(3).fill('0'.repeat(100)));
    });

    await t.test('reduced-motion recipe applies endpoints without RAF', async () => {
      for (const preference of ['reduce', 'no-preference']) {
        await page.emulateMedia({ reducedMotion: preference });
        const result = await page.evaluate(async () => {
          const reduceMotion =
            typeof matchMedia === 'function' &&
            matchMedia('(prefers-reduced-motion: reduce)').matches;
          const { wave, paths } = window.fixture({
            duration: reduceMotion ? 0 : 1.5,
            delayPaths: reduceMotion ? 0 : 0.25,
          });
          const opening = wave.open();
          const pending = window.testFrames.size;
          const immediate = window.coverage(paths);
          if (!reduceMotion) {
            window.frame(0);
            window.frame(2000);
          }
          await opening;
          return { duration: wave.totalDurationMs(), pending, immediate };
        });
        assert.equal(result.duration, preference === 'reduce' ? 0 : 2000);
        assert.equal(result.pending, preference === 'reduce' ? 0 : 1);
        if (preference === 'reduce')
          assert.deepEqual(result.immediate, Array(3).fill('1'.repeat(100)));
      }
    });

    await t.test('native RAF completes open and close on real SVG paths', async () => {
      const result = await page.evaluate(async () => {
        window.requestAnimationFrame = window.nativeRequest;
        window.cancelAnimationFrame = window.nativeCancel;
        const { wave, paths } = window.fixture({ duration: 0.05, delayPaths: 0.01 });
        await wave.open();
        const opened = window.coverage(paths);
        await wave.close();
        wave.destroy();
        return { opened, closed: window.coverage(paths) };
      });
      assert.deepEqual(result.opened, Array(3).fill('1'.repeat(100)));
      assert.deepEqual(result.closed, Array(3).fill('0'.repeat(100)));
    });

    assert.deepEqual(errors, [], 'browser must not report uncaught errors');
  });
}
