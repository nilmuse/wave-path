# wave-path

Animate layered SVG overlays with wave-shaped edges when they open and close.

[![npm](https://img.shields.io/npm/v/wave-path.svg?colorB=brightgreen)](https://www.npmjs.com/package/wave-path)
[![NPM Downloads](https://img.shields.io/npm/dm/wave-path.svg?style=flat)](https://www.npmjs.com/package/wave-path)

[Demo](https://codepen.io/ux-ui/pen/Jjervqg)

## Installation

```bash
npm install wave-path
```

The package declares `engines.node: >=20.19.0`.

## Quick start

In a browser app with a bundler, add a button and an SVG with one `<path>` per layer. Use a `0 0 100 100` viewBox because the generated path coordinates run from `0` to `100`:

```html
<button id="toggle-wave" type="button">Toggle wave</button>

<svg
  id="wave-overlay"
  class="wave-preview"
  viewBox="0 0 100 100"
  preserveAspectRatio="none"
  aria-hidden="true"
>
  <path fill="#98b4c9"></path>
  <path fill="#536f88"></path>
  <path fill="#243b53"></path>
</svg>
```

```css
.wave-preview {
  display: block;
  width: 100%;
  height: 320px;
  background: #101820;
}
```

Run this TypeScript module after the markup exists:

```ts
import WavePath from 'wave-path';

const button = document.getElementById('toggle-wave');

if (!button) {
  throw new Error('Wave toggle button was not found');
}

const wavePath = new WavePath({
  svgEl: '#wave-overlay',
  isOpened: false,
  numberPoints: 6,
  waveAmplitude: 30,
  delayPaths: 0.25,
  duration: 1.5,
});

wavePath.init();
button.addEventListener('click', () => void wavePath.toggle());
```

Click the button to open or close the layers. WavePath updates each path's `d` attribute; SVG sizing and colors come from your markup and CSS. Call `wavePath.destroy()` before removing the SVG.

## API

`WavePath` is the default export. `WavePathOptions` is the constructor options type:

```ts
import WavePath from 'wave-path';
import type { WavePathOptions } from 'wave-path';
```

CommonJS exports the class directly: `const WavePath = require('wave-path');`.

### Options

Pass these options to `new WavePath(options)`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `svgEl` | `string \| SVGElement` | Required | The container, specified as a selector or an SVG element such as an `<svg>` or `<g>`. Elements from other documents, including iframes, are supported. |
| `pathEl` | `string` | `'path'` | Selector for layers within the container. Only matching SVG `<path>` elements are animated. |
| `numberPoints` | `number` | `4` | Number of points along the wave edge. Finite values are rounded to the nearest integer and clamped to `3`–`32`; `NaN` and infinities use the default. Higher values add detail to the edge. |
| `waveAmplitude` | `number` | `30` | Ripple amplitude, clamped to `0`–`100`; `NaN` and infinities use the default. Use `0` for a straight edge. |
| `delayPaths` | `number` | `0.25` | Delay between path layers, in seconds. Finite negative values are clamped to `0`; `NaN` and infinities use the default. |
| `duration` | `number` | `1` | Animation duration for each layer, in seconds. Finite negative values are clamped to `0`; `NaN` and infinities use the default. |
| `isOpened` | `boolean` | `false` | Initial state, applied by `init()`. Change it with `open()`, `close()`, or `toggle()`. |

If the total duration in milliseconds, including all layer delays, is too large to represent as a finite JavaScript number, the entire transition uses `duration: 1` and `delayPaths: 0.25`. Both the animation and `totalDurationMs()` use these fallback values. Large timings are kept if the total in milliseconds is still finite.

### Methods

| Method | Returns | Description |
| --- | --- | --- |
| `init()` | `void` | Find the SVG and paths, restore internal buffers, and apply the stable shape for the current logical state. Call again if the SVG content changes or to reuse the instance after `destroy()`. Cancels any active transition. |
| `toggle()` | `Promise<void>` | Toggle the overlay state and animate the transition. |
| `open()` | `Promise<void>` | Open the overlay. Resolves without changing paths or scheduling frames if already fully open. |
| `close()` | `Promise<void>` | Close the overlay. Resolves without changing paths or scheduling frames if already fully closed. |
| `totalDurationMs()` | `number` | Total animation duration in milliseconds, including layer delays. Returns `0` before `init()`, when no paths are found, and after `destroy()`. |
| `stopIfActive()` | `void` | Cancel any running animation without changing the current shape or the logical `isOpened` state. |
| `destroy()` | `void` | Cancel animation and release active SVG/path references and per-path buffers. Keep the original SVG selector or element so the instance can be reused with `init()`. Safe to call more than once. |

`wavePath.isOpened` indicates whether the current target is open or closed. The animation promises resolve when the transition completes or is canceled by `stopIfActive()`, `destroy()`, or `init()`; cancellation does not reject them. Calls to `open()`, `close()`, or `toggle()` while an animation is running are ignored.

After `stopIfActive()`, the next transition picks up from the saved position on the timeline, using the same wave profile. The visible shape does not change at the start. Requesting the same target continues forward along the timeline. Requesting the opposite target runs it backward, keeping each layer's fill side until the endpoint. The duration is proportional to the distance remaining on the timeline. `totalDurationMs()` still reports the full configured duration. A stopped transition is not treated as a completed endpoint. `init()` discards the saved timeline and applies the current logical target immediately.

`init()` first cancels any transition and clears the active DOM references. The instance remains uninitialized if the container cannot be found, is outside the SVG namespace, or contains no matching SVG paths. Invalid selectors propagate the browser's `SyntaxError` and also leave the instance uninitialized. Without a DOM, selector-based `init()` is a no-op; importing and constructing WavePath is safe during SSR.

When an element is passed to the constructor, `destroy()` retains that original element so the same instance can be initialized again. To release it completely, also release your references to the WavePath instance.

## Sequence transitions

Continuing with `wavePath` from Quick start, run transitions one after another:

```ts
await wavePath.open();
await wavePath.close();
await wavePath.toggle();
```

## Animation timing

Animation timing starts with the first rendered frame and is based on elapsed time. The display's refresh rate does not affect `duration` or `delayPaths`. The library draws the SVG edges with cubic Bézier curves and smoothly limits large ripples to the top and bottom bounds. Typed arrays and reused string buffers reduce allocations during rendering.

Browsers may run `requestAnimationFrame` callbacks less often in low-power modes; WavePath does not guarantee a fixed frame rate. Fast fullscreen transitions have larger steps between frames on a 60 Hz display than on a 120 or 144 Hz display. Increase `duration` to reduce the distance moved per frame. `numberPoints` changes edge detail, not frame rate.

## Reduced motion

To respect the system preference when creating an overlay, set both timing options to zero:

```ts
import WavePath from 'wave-path';

const reduceMotion =
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

const wavePath = new WavePath({
  svgEl: '#wave-overlay',
  duration: reduceMotion ? 0 : 1.5,
  delayPaths: reduceMotion ? 0 : 0.25,
});
wavePath.init();
```

With reduced motion enabled, each transition applies the final shape immediately and resolves its promise without scheduling any animation frames. `totalDurationMs()` returns `0`. Without `matchMedia`, the recipe uses normal timing. WavePath itself does not read or watch the preference. If the system preference changes, destroy and recreate the instance with the new timing and the previous `isOpened` value.

## Browser support

Call `init()` after the SVG and its paths exist in the browser. The animation uses SVG paths and `requestAnimationFrame`.

## License

[MIT](./LICENSE)
