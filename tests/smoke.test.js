import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import WavePath from 'wave-path';

const require = createRequire(import.meta.url);

function typeDiagnostics(extension, module, moduleResolution, source, esModuleInterop = false) {
  const file = resolve(`tests/consumer.${extension}`);
  const options = {
    module,
    moduleResolution,
    esModuleInterop,
    // Exercise interop=false consumers on TypeScript 6 without disabling type checks.
    ignoreDeprecations: '6.0',
    strict: true,
    noEmit: true,
    types: [],
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  };
  const host = ts.createCompilerHost(options);
  const originalGetSourceFile = host.getSourceFile;
  host.getSourceFile = (name, languageVersion, ...args) =>
    resolve(name) === file
      ? ts.createSourceFile(name, source, languageVersion, true)
      : originalGetSourceFile(name, languageVersion, ...args);
  return ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
}

const expectedArtifacts = [
  'dist/index.js',
  'dist/index.cjs',
  'dist/index.d.ts',
  'dist/index.d.cts',
];

test('dist artifacts exist', () => {
  for (const artifact of expectedArtifacts) {
    assert.equal(existsSync(artifact), true, `${artifact} should exist`);
  }
});

test('public ESM API exports default class', async () => {
  const mod = await import('wave-path');

  assert.equal(typeof WavePath, 'function');
  assert.equal(mod.default, WavePath);
  assert.deepEqual(Object.keys(mod), ['default']);
});

test('public CJS API requires the class directly', () => {
  const CommonJSWavePath = require('wave-path');

  assert.equal(typeof CommonJSWavePath, 'function');
  assert.equal(CommonJSWavePath.default, undefined);
  assert.equal(typeof new CommonJSWavePath({ svgEl: {} }).init, 'function');
});

test('public types support ESM, require and CommonJS default interop', () => {
  const usage = `
    import type { WavePathOptions } from 'wave-path';
    const options: WavePathOptions = { svgEl: '#overlay', duration: 1 };
    const wave = new WavePath(options);
    const opened: boolean = wave.isOpened;
    const result: Promise<void> = wave.open();
  `;
  const imports = [
    ['mts', "import WavePath from 'wave-path';", false],
    ['cts', "import WavePath = require('wave-path');", false],
    ['cts', "import WavePath from 'wave-path';", true],
    [
      'cts',
      "import * as WavePathModule from 'wave-path'; const WavePath = WavePathModule.default;",
      true,
    ],
  ];
  for (const [mode, module, resolution] of [
    ['node16', ts.ModuleKind.Node16, ts.ModuleResolutionKind.Node16],
    ['nodenext', ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
    ['bundler', ts.ModuleKind.Preserve, ts.ModuleResolutionKind.Bundler],
  ]) {
    for (const [extension, statement, interop] of imports) {
      if (mode === 'bundler' && interop) continue;
      const diagnostics = typeDiagnostics(
        extension,
        module,
        resolution,
        statement + usage,
        interop,
      );
      assert.deepEqual(
        diagnostics.map((diagnostic) =>
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        ),
        [],
        `${mode}/${extension}/interop=${interop}`,
      );
    }
  }
});

test('CommonJS options remain checked rather than becoming any', () => {
  const diagnostics = typeDiagnostics(
    'cts',
    ts.ModuleKind.Node16,
    ts.ModuleResolutionKind.Node16,
    `import WavePath = require('wave-path');
     import type { WavePathOptions } from 'wave-path';
     const options: WavePathOptions = { svgEl: '#overlay', duration: 'fast' };
     new WavePath({ svgEl: '#overlay', duration: 'fast' });`,
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.code),
    [2322, 2322],
  );
});

test('numeric options default non-finite values and normalize finite boundaries', async () => {
  const { default: WavePath } = await import('../dist/index.js');
  const cases = [
    {
      option: 'numberPoints',
      field: 'pointCount',
      fallback: 4,
      finite: [
        [2.4, 3],
        [2.5, 3],
        [4.49, 4],
        [4.5, 5],
        [32.4, 32],
        [32.6, 32],
      ],
    },
    {
      option: 'waveAmplitude',
      field: 'amplitude',
      fallback: 30,
      finite: [
        [-1, 0],
        [0, 0],
        [50.5, 50.5],
        [100, 100],
        [101, 100],
      ],
    },
    {
      option: 'delayPaths',
      field: 'pathDelay',
      fallback: 0.25,
      finite: [
        [-1, 0],
        [-0, 0],
        [0, 0],
        [0.25, 0.25],
      ],
    },
    {
      option: 'duration',
      field: 'durationSec',
      fallback: 1,
      finite: [
        [-1, 0],
        [-0, 0],
        [0, 0],
        [1.5, 1.5],
      ],
    },
  ];

  for (const { option, field, fallback, finite } of cases) {
    for (const value of [NaN, Infinity, -Infinity]) {
      const wave = new WavePath({ svgEl: {}, [option]: value });
      assert.equal(wave[field], fallback, `${option}=${value} should use its default`);
    }

    for (const [value, expected] of finite) {
      const wave = new WavePath({ svgEl: {}, [option]: value });
      assert.equal(wave[field], expected, `${option}=${value}`);
    }
  }
});

test('wave profiles vary independently and retain subpixel precision', async () => {
  const { default: WavePath } = await import('../dist/index.js');
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const originalRandom = Math.random;
  const randomValues = [0, 0, 0, 0.25];

  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: undefined,
  });
  Math.random = () => randomValues.shift() ?? 0;

  try {
    const atMax = new WavePath({ svgEl: {}, numberPoints: 32 });
    const overMax = new WavePath({ svgEl: {}, numberPoints: 33 });
    assert.equal(atMax.pointCount, 32);
    assert.equal(overMax.pointCount, 32);

    const wavePath = new WavePath({ svgEl: {}, numberPoints: 4 });

    wavePath.rollWaveProfile();
    const firstProfile = Array.from(wavePath.baseWave);

    wavePath.rollWaveProfile();
    const secondProfile = Array.from(wavePath.baseWave);

    assert.notDeepEqual(firstProfile, secondProfile);
    assert.ok(secondProfile.every((value) => Math.abs(value) <= 1));
    assert.equal(WavePath.fmtY(12.346), '12.35');
  } finally {
    Math.random = originalRandom;
    if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});
