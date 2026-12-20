import { defineLibrary } from '@nilmuse/tsdown-config';

export default defineLibrary({
  platform: 'browser',
  inputOptions(options, _format, { cjsDts }) {
    if (!cjsDts) return;
    options.plugins = [
      options.plugins,
      {
        name: 'wave-path-cjs-types',
        generateBundle: {
          order: 'post',
          handler(_output, bundle) {
            for (const chunk of Object.values(bundle)) {
              if (chunk.type !== 'chunk' || !chunk.isEntry || !chunk.fileName.endsWith('.d.cts'))
                continue;
              const exports = 'export { WavePathOptions, WavePath as default };';
              if (!chunk.code.includes(exports)) this.error('Unexpected WavePath type exports');
              // shortcut: pinned mixed-export shape; remove when the dts plugin emits export= here.
              chunk.code = chunk.code.replace(
                exports,
                'declare namespace WavePath { export { WavePathOptions }; }\nexport = WavePath;',
              );
            }
          },
        },
      },
    ];
  },
});
