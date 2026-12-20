import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import WavePath from '../dist/index.js';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

function mockGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
}

function mockFrames(t) {
  const callbacks = new Map();
  let nextId = 0;

  mockGlobal(t, 'requestAnimationFrame', (callback) => {
    const id = ++nextId;
    callbacks.set(id, callback);
    return id;
  });
  mockGlobal(t, 'cancelAnimationFrame', (id) => callbacks.delete(id));
  mockGlobal(t, 'crypto', undefined);
  t.mock.method(Math, 'random', () => 0.25);
  t.mock.method(performance, 'now', () => 0);

  return {
    frame(timestamp) {
      assert.equal(callbacks.size, 1, 'one animation frame should be scheduled');
      const pending = Array.from(callbacks.values());
      callbacks.clear();
      for (const callback of pending) callback(timestamp);
    },
    pendingCount() {
      return callbacks.size;
    },
  };
}

function createWave(isOpened = false, options = {}) {
  const paths = Array.from({ length: 3 }, () => {
    const attributes = new Map();
    return {
      namespaceURI: SVG_NAMESPACE,
      localName: 'path',
      setAttribute(name, value) {
        attributes.set(name, value);
      },
      getAttribute(name) {
        return attributes.get(name);
      },
    };
  });
  const svg = { namespaceURI: SVG_NAMESPACE, localName: 'svg', querySelectorAll: () => paths };
  const wave = new WavePath({
    svgEl: svg,
    duration: 1,
    delayPaths: 0.25,
    isOpened,
    ...options,
  });
  wave.init();

  return {
    wave,
    svg,
    paths,
    snapshot: () => paths.map((path) => path.getAttribute('d')),
  };
}

function assertEndpoint(paths, opened) {
  assert.ok(
    paths.every((path) => path === paths[0]),
    'all layers should reach the same endpoint',
  );
  assert.match(paths[0], /^M 0 0 C /);
  assert.ok(paths[0].endsWith(`V ${opened ? 100 : 0} H 0`));
}

test('total duration is zero without initialized paths and after destroy', (t) => {
  let svg = null;
  mockGlobal(t, 'document', { querySelector: () => svg });
  const wave = new WavePath({ svgEl: '#overlay', duration: 0.1, delayPaths: 0.25 });
  assert.equal(wave.totalDurationMs(), 0, 'before init');
  wave.init();
  assert.equal(wave.totalDurationMs(), 0, 'missing SVG');
  svg = { namespaceURI: SVG_NAMESPACE, localName: 'svg', querySelectorAll: () => [] };
  wave.init();
  assert.equal(wave.totalDurationMs(), 0, 'empty SVG');

  const { wave: populated, paths } = createWave();
  assert.equal(populated.totalDurationMs(), 1500, 'three layers');
  paths.length = 1;
  populated.init();
  assert.equal(populated.totalDurationMs(), 1000, 'one layer has no delay');
  populated.destroy();
  assert.equal(populated.totalDurationMs(), 0, 'after destroy');
});

test('overflowing timing uses defaults while large representable timing is preserved', async (t) => {
  const frames = mockFrames(t);
  const defaultPaths = new Map();
  for (const direction of ['open', 'close']) {
    const { wave, snapshot } = createWave(direction === 'close');
    const animation = wave[direction]();
    frames.frame(0);
    frames.frame(750);
    defaultPaths.set(direction, snapshot());
    wave.stopIfActive();
    await animation;
  }
  const cases = [
    { duration: Number.MAX_VALUE, delayPaths: 0, expected: 1500 },
    { duration: 0, delayPaths: Number.MAX_VALUE, expected: 1500 },
    { duration: Number.MAX_VALUE / 800, delayPaths: 0, expected: 1500 },
    { duration: 0, delayPaths: Number.MAX_VALUE / 1500, expected: 1500 },
    {
      duration: Number.MAX_VALUE / 2000,
      delayPaths: Number.MAX_VALUE / 2000,
      expected: 1500,
    },
    { duration: Number.MAX_VALUE / 2000, delayPaths: 0 },
    { duration: 0, delayPaths: Number.MAX_VALUE / 4000 },
  ];

  for (const { duration, delayPaths, expected } of cases) {
    for (const direction of ['open', 'close']) {
      const { wave, snapshot } = createWave(direction === 'close', { duration, delayPaths });
      const totalMs = expected ?? Math.round((duration + 2 * delayPaths) * 1000);
      assert.equal(wave.totalDurationMs(), totalMs);
      assert.ok(Number.isFinite(totalMs));
      const animation = wave[direction]();
      frames.frame(0);
      frames.frame(totalMs / 2);
      assert.ok(snapshot().every((path) => !/NaN|Infinity/.test(path)));
      if (expected !== undefined) assert.deepEqual(snapshot(), defaultPaths.get(direction));
      frames.frame(totalMs);
      assert.equal(frames.pendingCount(), 0, 'timing must finish instead of looping');
      await animation;
      assertEndpoint(snapshot(), direction === 'open');
    }
  }
});

for (const direction of ['open', 'close']) {
  test(`${direction} is a no-op at its initialized and completed endpoint`, async (t) => {
    const frames = mockFrames(t);
    const { wave, paths, snapshot } = createWave(direction === 'open');
    const stablePaths = snapshot();
    const writes = paths.map((path) => t.mock.method(path, 'setAttribute'));
    const repeated = wave[direction]();
    assert.equal(frames.pendingCount(), 0);
    assert.deepEqual(snapshot(), stablePaths);
    assert.ok(writes.every((write) => write.mock.callCount() === 0));
    await repeated;

    for (const method of [direction === 'open' ? 'close' : 'open', direction]) {
      const animation = wave[method]();
      frames.frame(0);
      frames.frame(1500);
      await animation;
    }
    const completedPaths = snapshot();
    const writeCount = writes.reduce((sum, write) => sum + write.mock.callCount(), 0);
    const completedRepeat = wave[direction]();
    assert.equal(frames.pendingCount(), 0);
    assert.deepEqual(snapshot(), completedPaths);
    assert.equal(
      writes.reduce((sum, write) => sum + write.mock.callCount(), 0),
      writeCount,
    );
    await completedRepeat;
  });

  test(`${direction} can reach the same target after stopping before or during RAF`, async (t) => {
    const frames = mockFrames(t);
    for (const advance of [false, true]) {
      const { wave, snapshot } = createWave(direction === 'close');
      const interrupted = wave[direction]();
      if (advance) {
        frames.frame(0);
        frames.frame(500);
      }
      wave.stopIfActive();
      const stoppedPaths = snapshot();
      await interrupted;
      assert.deepEqual(snapshot(), stoppedPaths);
      assert.equal(wave.isOpened, direction === 'open');
      const restarted = wave[direction]();
      assert.equal(frames.pendingCount(), 1, 'an interrupted target is not a settled endpoint');
      frames.frame(2000);
      frames.frame(3500);
      await restarted;
      assertEndpoint(snapshot(), direction === 'open');
    }
  });

  test(`${direction} resumes and reverses the stopped geometry on the remaining timeline`, async (t) => {
    const frames = mockFrames(t);
    let phase = 0;
    t.mock.method(Math, 'random', () => (phase++ % 10) / 10);
    for (const delayPaths of [0, 0.25]) {
      for (const reverse of [false, true]) {
        for (const elapsed of [0, 400]) {
          const { wave, snapshot } = createWave(direction === 'close', { delayPaths });
          const fullDuration = wave.totalDurationMs();
          const original = wave[direction]();
          if (elapsed > 0) {
            frames.frame(100);
            frames.frame(100 + elapsed);
          }
          wave.stopIfActive();
          await original;
          const stoppedPaths = snapshot();
          const target = reverse ? (direction === 'open' ? 'close' : 'open') : direction;
          const remaining = reverse ? elapsed : fullDuration - elapsed;
          const resumed = wave[target]();
          assert.equal(wave.totalDurationMs(), fullDuration);
          if (remaining > 0) {
            assert.deepEqual(snapshot(), stoppedPaths, 'the restart must preserve every path');
            frames.frame(2000);
            assert.deepEqual(snapshot(), stoppedPaths, 'the first RAF must preserve every path');
            frames.frame(2000 + remaining - 1);
            assert.equal(frames.pendingCount(), 1, 'the remaining timeline is not yet complete');
            frames.frame(2000 + remaining);
          }
          assert.equal(frames.pendingCount(), 0);
          await resumed;
          assertEndpoint(snapshot(), target === 'open');
          assert.equal(wave.isOpened, target === 'open');
        }
      }
    }
  });
}

test('toggle preserves ignored calls during transitions and changes settled endpoints', async (t) => {
  const frames = mockFrames(t);
  const { wave, snapshot } = createWave();
  for (const opened of [true, false]) {
    const animation = wave.toggle();
    const startPaths = snapshot();
    for (const method of ['open', 'close', 'toggle']) {
      await wave[method]();
      assert.equal(wave.isOpened, opened);
      assert.deepEqual(snapshot(), startPaths);
      assert.equal(frames.pendingCount(), 1);
    }
    frames.frame(0);
    frames.frame(1500);
    await animation;
    assertEndpoint(snapshot(), opened);
  }
});

test('targets without paths are applied on init and reset by destroy or empty init', async (t) => {
  const frames = mockFrames(t);
  const { wave, paths, snapshot } = createWave();
  wave.destroy();
  const uninitialized = new WavePath({
    svgEl: { namespaceURI: SVG_NAMESPACE, localName: 'svg', querySelectorAll: () => paths },
  });
  for (const instance of [uninitialized, wave]) {
    for (const method of ['open', 'close', 'toggle']) {
      await instance[method]();
      assert.equal(frames.pendingCount(), 0);
      assert.equal(instance.totalDurationMs(), 0);
    }
  }
  wave.init();
  assertEndpoint(snapshot(), true);
  await wave.open();
  assert.equal(frames.pendingCount(), 0);

  const closing = wave.close();
  wave.init();
  await closing;
  assertEndpoint(snapshot(), false);
  await wave.close();
  assert.equal(frames.pendingCount(), 0);

  paths.length = 0;
  wave.init();
  await wave.open();
  assert.equal(frames.pendingCount(), 0);
  assert.equal(wave.isOpened, true);
  assert.equal(wave.totalDurationMs(), 0);
});

test('init rejects HTML roots and filters non-path or non-SVG matches', () => {
  const { wave, paths } = createWave();
  const invalid = [
    { namespaceURI: 'http://www.w3.org/1999/xhtml', localName: 'path' },
    { namespaceURI: SVG_NAMESPACE, localName: 'rect' },
  ].map((node) => ({
    ...node,
    setAttribute() {
      assert.fail('invalid nodes must not receive d attributes');
    },
  }));
  paths.push(...invalid);
  wave.init();
  assert.equal(wave.totalDurationMs(), 1500);

  const htmlRoot = new WavePath({
    svgEl: {
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      localName: 'div',
      querySelectorAll: () => invalid,
    },
  });
  htmlRoot.init();
  assert.equal(htmlRoot.totalDurationMs(), 0);
});

for (const failingQuery of ['svg', 'paths']) {
  test(`failed ${failingQuery} selection during init cancels RAF and clears active references`, async (t) => {
    const frames = mockFrames(t);
    const fixture = createWave();
    let fail = false;
    const query = () => {
      if (fail) throw new DOMException('Invalid selector', 'SyntaxError');
      return failingQuery === 'svg' ? fixture.svg : fixture.paths;
    };
    mockGlobal(t, 'document', { querySelector: query });
    if (failingQuery === 'paths') t.mock.method(fixture.svg, 'querySelectorAll', query);
    const wave = new WavePath({ svgEl: failingQuery === 'svg' ? '#overlay' : fixture.svg });
    wave.init();
    const animation = wave.open();
    frames.frame(0);
    frames.frame(500);
    const stoppedPaths = fixture.snapshot();
    fail = true;
    assert.throws(() => wave.init(), { name: 'SyntaxError' });
    assert.equal(frames.pendingCount(), 0);
    await animation;
    assert.equal(wave.totalDurationMs(), 0);
    await wave.close();
    assert.equal(frames.pendingCount(), 0);
    assert.deepEqual(fixture.snapshot(), stoppedPaths);
    fail = false;
    wave.init();
    assertEndpoint(fixture.snapshot(), false);
  });
}

test('selector init without a document stays uninitialized', async (t) => {
  const frames = mockFrames(t);
  mockGlobal(t, 'document', undefined);
  const wave = new WavePath({ svgEl: '#overlay' });
  wave.init();
  await wave.open();
  assert.equal(wave.totalDurationMs(), 0);
  assert.equal(frames.pendingCount(), 0);
});

for (const direction of ['open', 'close']) {
  test(`${direction} preserves the beginning after a delayed first frame and staggers layers`, async (t) => {
    const frames = mockFrames(t);
    const { wave, snapshot } = createWave(direction === 'close');
    const animation = wave[direction]();
    const initialPaths = snapshot();

    frames.frame(400);
    assert.deepEqual(
      snapshot(),
      initialPaths,
      'the first displayed frame should still be at progress 0',
    );

    frames.frame(500);
    const activeLayer = direction === 'open' ? 0 : 2;
    for (let index = 0; index < initialPaths.length; index++) {
      if (index === activeLayer) assert.notEqual(snapshot()[index], initialPaths[index]);
      else
        assert.equal(snapshot()[index], initialPaths[index], 'delayed layers should remain still');
    }

    frames.frame(400 + wave.totalDurationMs());
    await animation;
    assertEndpoint(snapshot(), direction === 'open');
    assert.equal(frames.pendingCount(), 0);
  });
}

test('duration and layer delays are measured from the first animation frame', async (t) => {
  const frames = mockFrames(t);
  const { wave, snapshot } = createWave();
  let completed = false;
  const animation = wave.open().then(() => {
    completed = true;
  });
  assert.equal(wave.totalDurationMs(), 1500);

  frames.frame(400);
  frames.frame(1500);
  await nextTurn();
  assert.equal(completed, false, 'time waiting for the first frame must not shorten the animation');

  frames.frame(1899);
  await nextTurn();
  assert.equal(completed, false, 'the last layer must receive its full duration');

  frames.frame(1900);
  await animation;
  assert.equal(completed, true);
  assertEndpoint(snapshot(), true);
  assert.equal(frames.pendingCount(), 0);
});

test('60, 120 and 144 Hz produce the same paths at the same elapsed times', async (t) => {
  const frames = mockFrames(t);

  for (const direction of ['open', 'close']) {
    const samplesByRate = [];
    for (const refreshRate of [60, 120, 144]) {
      const { wave, snapshot } = createWave(direction === 'close');
      const animation = wave[direction]();
      const samples = [];
      const frameCount = (wave.totalDurationMs() / 1000) * refreshRate;

      for (let index = 0; index <= frameCount; index++) {
        frames.frame((index * 1000) / refreshRate);
        if (index % (refreshRate / 4) === 0) samples.push(snapshot());
      }

      await animation;
      assertEndpoint(snapshot(), direction === 'open');
      assert.equal(frames.pendingCount(), 0);
      samplesByRate.push(samples);
    }

    assert.deepEqual(samplesByRate[1], samplesByRate[0], `${direction}: 120 Hz should match 60 Hz`);
    assert.deepEqual(samplesByRate[2], samplesByRate[0], `${direction}: 144 Hz should match 60 Hz`);
  }
});

test('zero duration and delays settle open and close without scheduling an animation frame', async (t) => {
  const frames = mockFrames(t);
  const { wave, snapshot } = createWave(false, { duration: 0, delayPaths: 0 });

  assert.equal(wave.totalDurationMs(), 0);
  for (const direction of ['open', 'close']) {
    const animation = wave[direction]();
    assert.equal(frames.pendingCount(), 0, `${direction} should not schedule an animation frame`);
    assertEndpoint(snapshot(), direction === 'open');
    assert.ok(snapshot().every((path) => !path.includes('NaN') && !path.includes('Infinity')));
    await animation;
  }
});

test('stable staggered layers reuse cached endpoint paths', async (t) => {
  const frames = mockFrames(t);
  const { wave, snapshot } = createWave();
  let fillCount = 0;
  let buildCount = 0;
  const fill = wave.fillWaveAtProgress;
  const build = wave.buildCubicPath;
  t.mock.method(wave, 'fillWaveAtProgress', function (...args) {
    fillCount++;
    return fill.apply(this, args);
  });
  t.mock.method(wave, 'buildCubicPath', function (...args) {
    buildCount++;
    return build.apply(this, args);
  });

  const animation = wave.open();
  assert.equal(fillCount, 0, 'the initial stable paths should skip wave calculation');
  assert.equal(buildCount, 2, 'start and end paths should be built once');
  frames.frame(400);
  assert.equal(fillCount, 0, 'the first frame remains at progress zero');
  frames.frame(500);
  assert.equal(fillCount, 1, 'only the first staggered layer should be active');
  assert.equal(buildCount, 3, 'only the active layer should build an animated path');
  frames.frame(1900);
  assert.equal(fillCount, 1, 'completed layers should reuse the cached endpoint');
  assert.equal(buildCount, 3);
  await animation;
  assertEndpoint(snapshot(), true);
});

test('zero-delay layers share active geometry and skip stable endpoints', async (t) => {
  const frames = mockFrames(t);
  const { wave, snapshot } = createWave(false, { delayPaths: 0 });
  let fillCount = 0;
  const fill = wave.fillWaveAtProgress;
  t.mock.method(wave, 'fillWaveAtProgress', function (...args) {
    fillCount++;
    return fill.apply(this, args);
  });

  const animation = wave.open();
  assert.equal(fillCount, 0);
  frames.frame(100);
  frames.frame(200);
  assert.equal(fillCount, 1, 'all layers should share the same computed path');
  assert.ok(snapshot().every((path) => path === snapshot()[0]));
  frames.frame(1100);
  assert.equal(fillCount, 1, 'the endpoint frame should skip all layers');
  await animation;
  assertEndpoint(snapshot(), true);
});

test('zero-duration layers settle at their delays without invalid coordinates', async (t) => {
  const frames = mockFrames(t);
  for (const direction of ['open', 'close']) {
    const { wave, snapshot } = createWave(direction === 'close', { duration: 0 });
    const animation = wave[direction]();
    const firstLayer = direction === 'open' ? 0 : 2;
    assert.match(snapshot()[firstLayer], /^M 0 0 C /);
    frames.frame(100);
    frames.frame(350);
    assert.match(snapshot()[1], /^M 0 0 C /);
    assert.ok(snapshot().every((path) => !path.includes('NaN') && !path.includes('Infinity')));
    frames.frame(600);
    await animation;
    assertEndpoint(snapshot(), direction === 'open');
  }
});

test('stopped animation resolves its promise and reaches the opposite endpoint', async (t) => {
  const frames = mockFrames(t);
  const { wave, snapshot } = createWave();
  let interruptedSettled = false;
  const interrupted = wave.open().then(() => {
    interruptedSettled = true;
  });
  frames.frame(400);
  frames.frame(650);
  wave.stopIfActive();
  assert.equal(frames.pendingCount(), 0);
  const stoppedPaths = snapshot();
  await nextTurn();
  assert.equal(interruptedSettled, true, 'stopping should resolve the interrupted transition');
  assert.deepEqual(snapshot(), stoppedPaths, 'stopping should preserve the current geometry');
  assert.equal(wave.isOpened, true, 'stopping should preserve the logical target state');
  await interrupted;

  const restarted = wave.close();
  frames.frame(1000);
  frames.frame(2500);
  await restarted;
  assertEndpoint(snapshot(), false);
  assert.equal(frames.pendingCount(), 0);
});

for (const cancelMethod of ['init', 'destroy']) {
  test(`${cancelMethod} resolves canceled animation promises`, async (t) => {
    const frames = mockFrames(t);
    for (const direction of ['open', 'close', 'toggle']) {
      const { wave } = createWave(direction === 'close');
      let settled = false;
      const animation = wave[direction]().then(() => {
        settled = true;
      });
      wave[cancelMethod]();
      assert.equal(frames.pendingCount(), 0);
      await nextTurn();
      assert.equal(settled, true, 'canceling before the first frame should resolve the Promise');
      await animation;
    }
  });
}

test('destroyed instances can init again and reproduce valid animated paths', async (t) => {
  const frames = mockFrames(t);
  const reference = createWave();
  const referenceAnimation = reference.wave.open();
  frames.frame(0);
  frames.frame(500);
  const expectedPaths = reference.snapshot();
  frames.frame(1500);
  await referenceAnimation;

  const { wave, snapshot } = createWave();
  wave.destroy();
  wave.destroy();
  wave.init();
  const opening = wave.open();
  frames.frame(2000);
  frames.frame(2500);
  assert.deepEqual(snapshot(), expectedPaths, 're-init should restore the original wave geometry');
  assert.ok(snapshot().every((path) => !/NaN|Infinity/.test(path)));
  frames.frame(3500);
  await opening;
  assertEndpoint(snapshot(), true);

  const closing = wave.close();
  frames.frame(4000);
  frames.frame(5500);
  await closing;
  assertEndpoint(snapshot(), false);
});

test('non-finite numeric options produce valid paths and finish the transition', async (t) => {
  const frames = mockFrames(t);
  for (const value of [NaN, Infinity, -Infinity]) {
    const { wave, snapshot } = createWave(false, {
      numberPoints: value,
      waveAmplitude: value,
      duration: value,
      delayPaths: value,
    });
    const opening = wave.open();
    assert.equal(wave.totalDurationMs(), 1500);
    frames.frame(0);
    frames.frame(500);
    assert.ok(snapshot().every((path) => !/NaN|Infinity/.test(path)));
    frames.frame(wave.totalDurationMs());
    assert.equal(frames.pendingCount(), 0, 'fallback timing should finish instead of looping');
    await opening;
    assertEndpoint(snapshot(), true);
  }
});

test('init can refresh paths and animate again without destroy', async (t) => {
  const frames = mockFrames(t);
  const { wave, paths, snapshot } = createWave();
  const opening = wave.open();
  frames.frame(100);
  frames.frame(1600);
  await opening;
  assertEndpoint(snapshot(), true);

  const attributes = new Map();
  paths.push({
    namespaceURI: SVG_NAMESPACE,
    localName: 'path',
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    getAttribute(name) {
      return attributes.get(name);
    },
  });
  wave.init();
  assert.equal(snapshot().length, 4);
  assertEndpoint(snapshot(), true);

  const closing = wave.close();
  frames.frame(2000);
  frames.frame(3750);
  await closing;
  assertEndpoint(snapshot(), false);
});

test('30 Hz and irregular frame schedules produce the same paths at matching times', async (t) => {
  const frames = mockFrames(t);

  for (const direction of ['open', 'close']) {
    const sampleSchedule = async (elapsedTimes) => {
      const { wave, snapshot } = createWave(direction === 'close');
      const animation = wave[direction]();
      const samples = new Map();
      frames.frame(400);
      for (const elapsed of elapsedTimes) {
        frames.frame(400 + elapsed);
        if (elapsed === 500 || elapsed === 1000 || elapsed === 1500) {
          samples.set(elapsed, snapshot());
        }
      }
      await animation;
      return samples;
    };

    const thirtyHzTimes = Array.from({ length: 45 }, (_, index) => ((index + 1) * 1000) / 30);
    const irregularTimes = [33, 117, 250, 333, 500, 731, 1000, 1111, 1420, 1500];
    const thirtyHz = await sampleSchedule(thirtyHzTimes);
    const irregular = await sampleSchedule(irregularTimes);

    for (const elapsed of [500, 1000, 1500]) {
      assert.deepEqual(
        thirtyHz.get(elapsed),
        irregular.get(elapsed),
        `${direction} at ${elapsed} ms`,
      );
    }
  }
});
