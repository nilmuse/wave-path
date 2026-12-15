import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import WavePath from '../dist/index.js';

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
      setAttribute(name, value) {
        attributes.set(name, value);
      },
      getAttribute(name) {
        return attributes.get(name);
      },
    };
  });
  const wave = new WavePath({
    svgEl: { querySelectorAll: () => paths },
    duration: 1,
    delayPaths: 0.25,
    isOpened,
    ...options,
  });
  wave.init();

  return {
    wave,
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

test('stopped animation can restart in the opposite direction with fresh endpoints', async (t) => {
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
