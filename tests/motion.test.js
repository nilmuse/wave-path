import assert from 'node:assert/strict';
import test from 'node:test';
import WavePath from '../dist/index.js';

function createWave(amplitude, profile) {
  const wave = new WavePath({
    svgEl: {},
    numberPoints: profile.length,
    waveAmplitude: amplitude,
    duration: 1.25,
  });
  wave.baseWave.set(profile);
  updateExtrema(wave);
  return wave;
}

function updateExtrema(wave) {
  wave.maxPositive = 0;
  wave.maxNegative = 0;
  for (const value of wave.baseWave) {
    if (value > wave.maxPositive) wave.maxPositive = value;
    else if (-value > wave.maxNegative) wave.maxNegative = -value;
  }
}

function positionsAt(wave, progress) {
  // Keep rounding out of the numerical velocity measurement.
  const positions = new Float64Array(wave.pointCount);
  wave.fillWaveAtProgress(positions, progress);
  return positions;
}

function originalPositionsAt(wave, progress) {
  const pp = progress <= 0 ? 0 : progress >= 1 ? 1 : progress;
  const { pos, bell } = WavePath.motionProfile(pp);
  const lift = 100 * (1 - pos);
  let rippleFactor = wave.amplitude * 0.5 * bell;
  const maxUp = 100 - lift;
  const maxDown = lift;
  let upperLimit = Infinity;
  let lowerLimit = Infinity;

  for (const value of wave.baseWave) {
    if (value > 0) upperLimit = Math.min(upperLimit, maxUp / value);
    else if (value < 0) lowerLimit = Math.min(lowerLimit, maxDown / -value);
  }

  let limit = Math.min(upperLimit, lowerLimit);
  if (Number.isFinite(limit)) {
    const otherLimit = Math.max(upperLimit, lowerLimit);
    limit /= (1 + (limit / otherLimit) ** 8) ** (1 / 8);
    const safeLimit = Math.max(0, limit * 0.98);
    rippleFactor = safeLimit === 0 ? 0 : safeLimit * Math.tanh(rippleFactor / safeLimit);
  }

  return Float64Array.from(wave.baseWave, (value) =>
    Math.min(100, Math.max(0, lift + value * rippleFactor)),
  );
}

function extremaOf(values) {
  let maxPositive = 0;
  let maxNegative = 0;
  for (const value of values) {
    if (value > maxPositive) maxPositive = value;
    else if (-value > maxNegative) maxNegative = -value;
  }
  return { maxPositive, maxNegative };
}

test('wave velocity stays continuous when opposite bounds exchange control', () => {
  const profiles = [
    { values: [0, 0.6, 0.8, -0.8, -0.6, 0], crossing: 0.5 },
    {
      values: [0, 0.6, 0.8, -0.4, -0.2, 0],
      crossing: 1 - 0.5 * (2 / 3) ** (1 / 1.6),
    },
  ];
  const step = 0.00001;

  for (const amplitude of [0, 30, 90, 100]) {
    for (const { values, crossing } of profiles) {
      const wave = createWave(amplitude, values);
      const before = positionsAt(wave, crossing - step);
      const atCrossing = positionsAt(wave, crossing);
      const after = positionsAt(wave, crossing + step);

      for (let i = 0; i < values.length; i++) {
        const leftVelocity = (atCrossing[i] - before[i]) / step;
        const rightVelocity = (after[i] - atCrossing[i]) / step;
        assert.ok(
          Math.abs(leftVelocity - rightVelocity) < 0.1,
          `amplitude ${amplitude}, crossing ${crossing}, point ${i}: velocity jumped from ${leftVelocity} to ${rightVelocity}`,
        );
      }
    }
  }
});

test('wave positions reach endpoints and stay inside the overlay', () => {
  for (const pointCount of [6, 32]) {
    const alternating = Array.from({ length: pointCount }, (_, i) => {
      if (i === 0 || i === pointCount - 1) return 0;
      return i % 2 === 0 ? 1 : -1;
    });
    const profiles = [
      alternating,
      alternating.map(Math.abs),
      alternating.map((value) => -Math.abs(value)),
      new Array(pointCount).fill(0),
    ];

    for (const amplitude of [0, 30, 90, 100]) {
      for (const profile of profiles) {
        const wave = createWave(amplitude, profile);
        assert.ok(positionsAt(wave, 0).every((value) => value === 100));
        assert.ok(positionsAt(wave, 1).every((value) => Math.abs(value) < 1e-10));

        for (let frame = 1; frame < 120; frame++) {
          const positions = positionsAt(wave, frame / 120);
          assert.ok(
            positions.every((value) => Number.isFinite(value) && value >= 0 && value <= 100),
            `amplitude ${amplitude}, ${pointCount} points, frame ${frame}: invalid positions`,
          );
          if (amplitude === 0) {
            assert.ok(positions.every((value) => value === positions[0]));
          }
        }
      }
    }
  }
});

test('cached extrema match the original bounds scan for dense deterministic profiles', () => {
  let seed = 0x12345678;
  const randomSigned = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 0x100000000) * 2 - 1;
  };

  for (let pointCount = 3; pointCount <= 32; pointCount++) {
    const profiles = [
      new Array(pointCount).fill(0),
      Array.from({ length: pointCount }, (_, i) => (i === 0 ? 0 : (i + 1) / pointCount)),
      Array.from({ length: pointCount }, (_, i) => (i === 0 ? 0 : -(i + 1) / pointCount)),
      Array.from({ length: pointCount }, (_, i) => (i % 2 ? -1 : 1)),
      Array.from({ length: pointCount }, randomSigned),
    ];

    for (const profile of profiles) {
      for (const amplitude of [0, 30, 90, 100]) {
        const wave = createWave(amplitude, profile);
        const expectedExtrema = extremaOf(wave.baseWave);
        assert.deepEqual(
          { maxPositive: wave.maxPositive, maxNegative: wave.maxNegative },
          expectedExtrema,
        );

        for (let sample = 0; sample <= 40; sample++) {
          const progress = sample / 40;
          const actual = positionsAt(wave, progress);
          const expected = originalPositionsAt(wave, progress);
          for (let i = 0; i < pointCount; i++) {
            assert.ok(
              Math.abs(actual[i] - expected[i]) < 1e-10,
              `points ${pointCount}, amplitude ${amplitude}, progress ${progress}, point ${i}: ${actual[i]} != ${expected[i]}`,
            );
          }
        }
      }
    }
  }
});

test('rollWaveProfile refreshes extrema from the final Float32 values', (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  });
  let randomValue = 0.25;
  t.mock.method(Math, 'random', () => randomValue);

  const wave = new WavePath({ svgEl: {}, numberPoints: 32 });
  let previousProfile;
  for (const value of [0.25, 0.75]) {
    randomValue = value;
    wave.rollWaveProfile();
    if (previousProfile) assert.notDeepEqual(Array.from(wave.baseWave), previousProfile);
    assert.deepEqual(
      { maxPositive: wave.maxPositive, maxNegative: wave.maxNegative },
      extremaOf(wave.baseWave),
    );
    previousProfile = Array.from(wave.baseWave);
  }
});
