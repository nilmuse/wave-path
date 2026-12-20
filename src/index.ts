export interface WavePathOptions {
  svgEl: string | SVGElement;
  pathEl?: string;
  numberPoints?: number;
  waveAmplitude?: number;
  delayPaths?: number;
  duration?: number;
  isOpened?: boolean;
}

type NormalizedOptions = Readonly<{
  svgEl: string | SVGElement;
  pathEl: string;
  numberPoints: number;
  waveAmplitude: number;
  delayPaths: number;
  duration: number;
  isOpened: boolean;
}>;

const PERCENT_MIN = 0;
const PERCENT_MAX = 100;
const POINT_COUNT_MIN = 3;
const POINT_COUNT_MAX = 32;
const POINT_COUNT_DEFAULT = 4;
const DURATION_DEFAULT = 1;
const PATH_DELAY_DEFAULT = 0.25;
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function finiteOrDefault(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(n: number): number {
  return n <= 0 ? 0 : n >= 1 ? 1 : n;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function easeInOutPow(t: number, k: number): number {
  const x = clamp01(t);
  if (x < 0.5) return 0.5 * (2 * x) ** k;
  return 1 - 0.5 * (2 * (1 - x)) ** k;
}

function easeInOutCos(t: number): number {
  const x = clamp01(t);
  return 0.5 - 0.5 * Math.cos(Math.PI * x);
}

function bellCurve(t: number, shape = 1): number {
  const x = clamp01(t);
  const b = Math.sin(Math.PI * x);
  return shape === 1 ? b : b ** shape;
}

function random01(): number {
  try {
    const g: unknown = globalThis as unknown;
    const cryptoObj = (g as { crypto?: Crypto }).crypto;

    if (cryptoObj?.getRandomValues) {
      const a = new Uint32Array(1);
      cryptoObj.getRandomValues(a);
      return (a[0] >>> 0) / 4294967296;
    }
  } catch {
    // ignore
  }

  return Math.random();
}

function normalizeOptions(opts: WavePathOptions): NormalizedOptions {
  const numberPoints = Math.round(
    clamp(
      finiteOrDefault(opts.numberPoints, POINT_COUNT_DEFAULT),
      POINT_COUNT_MIN,
      POINT_COUNT_MAX,
    ),
  );
  const waveAmplitude = clamp(finiteOrDefault(opts.waveAmplitude, 30), 0, 100);

  return {
    svgEl: opts.svgEl,
    pathEl: opts.pathEl ?? 'path',
    numberPoints,
    waveAmplitude,
    delayPaths: Math.max(0, finiteOrDefault(opts.delayPaths, PATH_DELAY_DEFAULT)),
    duration: Math.max(0, finiteOrDefault(opts.duration, DURATION_DEFAULT)),
    isOpened: opts.isOpened ?? false,
  };
}

export default class WavePath {
  private static readonly ENV_POWER = 0.5;
  private static readonly RIPPLE_FREQ = 2;
  private static readonly RIPPLE_GAIN = 0.5;
  private static readonly SECONDARY_RIPPLE_GAIN = 0.3;

  private static readonly LIFT_EASE_POW = 1.6;
  private static readonly BELL_SHAPE = 0.85;
  private static readonly RIPPLE_SHIFT = 0.0;

  private readonly svgRef: string | SVGElement;
  private readonly pathSelector: string;

  private readonly pointCount: number;
  private readonly pathDelay: number;
  private readonly durationSec: number;
  private readonly amplitude: number;

  private svg: SVGElement | null = null;
  private pathEls: SVGPathElement[] = [];
  private pathCount = 0;

  private segmentCount = 0;
  private segmentStep = 0;
  private pPositions: string[] = [];
  private cpPositions: string[] = [];

  private readonly dParts: string[] = [];
  private readonly pointStrings: string[] = [];
  private prevPathD: string[] = [];

  private yBuffers: Float32Array[] = [];
  private tValues: Float32Array = new Float32Array(0);
  private envValues: Float32Array = new Float32Array(0);
  private baseWave: Float32Array = new Float32Array(0);
  private maxPositive = 0;
  private maxNegative = 0;
  private readonly flatTopPoints: Float32Array;

  private isOpenState: boolean;
  private settledState: boolean | null = null;
  private transition: { opened: boolean; progress: number } | null = null;

  private rafId: number | null = null;
  private animToken = 0;
  private resolveAnim: (() => void) | null = null;

  constructor(opts: WavePathOptions) {
    const o = normalizeOptions(opts);

    this.svgRef = o.svgEl;
    this.pathSelector = o.pathEl;

    this.pointCount = o.numberPoints;
    this.pathDelay = o.delayPaths;
    this.durationSec = o.duration;
    this.amplitude = o.waveAmplitude;

    this.isOpenState = o.isOpened;

    this.flatTopPoints = new Float32Array(this.pointCount);

    this.computeSegmentParams();
    this.computePointParams();
  }

  public get isOpened(): boolean {
    return this.isOpenState;
  }

  public init(): void {
    this.cancelAnim();
    this.resetDomRefs();

    const svg =
      typeof this.svgRef === 'string'
        ? typeof document === 'undefined'
          ? null
          : document.querySelector<SVGElement>(this.svgRef)
        : (this.svgRef ?? null);

    if (svg?.namespaceURI !== SVG_NAMESPACE) return;

    const paths = Array.from(svg.querySelectorAll(this.pathSelector)).filter(
      (path): path is SVGPathElement =>
        path.namespaceURI === SVG_NAMESPACE && path.localName === 'path',
    );

    if (paths.length === 0) return;

    this.svg = svg;
    this.pathEls = paths;
    this.pathCount = paths.length;

    if (this.baseWave.length !== this.pointCount) this.computePointParams();
    this.allocateCaches();
    const stableD = this.buildCubicPath(this.flatTopPoints, this.isOpenState);
    for (let i = 0; i < this.pathCount; i++) this.setPathD(i, stableD);
    this.settledState = this.isOpenState;
  }

  public async open(): Promise<void> {
    if (this.isAnimating()) return;
    this.isOpenState = true;
    await this.playProgress(true);
  }

  public async close(): Promise<void> {
    if (this.isAnimating()) return;
    this.isOpenState = false;
    await this.playProgress(false);
  }

  public async toggle(): Promise<void> {
    if (this.isAnimating()) return;
    this.isOpenState = !this.isOpenState;
    await this.playProgress(this.isOpenState);
  }

  public totalDurationMs(): number {
    return this.pathCount === 0 ? 0 : Math.round(this.getTiming().total * 1000);
  }

  public stopIfActive(): void {
    this.cancelAnim();
  }

  public destroy(): void {
    this.cancelAnim();
    this.resetDomRefs();
    this.resetCaches();
  }

  private isAnimating(): boolean {
    return this.rafId != null;
  }

  private getTiming(): { duration: number; delay: number; total: number } {
    let duration = this.durationSec;
    let delay = this.pathDelay;
    let total = duration + delay * (this.pathCount - 1);
    if (!Number.isFinite(total * 1000)) {
      duration = DURATION_DEFAULT;
      delay = PATH_DELAY_DEFAULT;
      total = duration + delay * (this.pathCount - 1);
    }
    return { duration, delay, total };
  }

  private cancelAnim(): void {
    this.animToken++;
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resolveAnim?.();
    this.resolveAnim = null;
  }

  private resetDomRefs(): void {
    this.svg = null;
    this.pathEls = [];
    this.pathCount = 0;
    this.prevPathD = [];
    this.settledState = null;
    this.transition = null;
  }

  private resetCaches(): void {
    this.yBuffers = [];
    this.baseWave = new Float32Array(0);
  }

  private allocateCaches(): void {
    this.yBuffers = new Array(this.pathCount);
    this.prevPathD = new Array(this.pathCount);

    for (let i = 0; i < this.pathCount; i++) {
      this.yBuffers[i] = new Float32Array(this.pointCount);
      this.prevPathD[i] = '';
    }
  }

  private setPathD(i: number, d: string): void {
    if (this.prevPathD[i] === d) return;
    this.pathEls[i].setAttribute('d', d);
    this.prevPathD[i] = d;
  }

  private computeSegmentParams(): void {
    this.segmentCount = Math.max(1, this.pointCount - 1);
    this.segmentStep = PERCENT_MAX / this.segmentCount;

    this.pPositions = new Array(this.segmentCount);
    this.cpPositions = new Array(this.segmentCount);

    for (let j = 0; j < this.segmentCount; j++) {
      const pVal = (j + 1) * this.segmentStep;
      const cpVal = pVal - this.segmentStep / 2;

      this.pPositions[j] = WavePath.fmt(pVal);
      this.cpPositions[j] = WavePath.fmt(cpVal);
    }
  }

  private computePointParams(): void {
    const n = this.pointCount;

    this.tValues = new Float32Array(n);
    this.envValues = new Float32Array(n);
    this.baseWave = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0 : i / (n - 1);
      this.tValues[i] = t;

      const envRaw = 1 - Math.abs(2 * t - 1);
      this.envValues[i] = envRaw ** WavePath.ENV_POWER;
      this.baseWave[i] = 0;
    }
  }

  private static fmt(n: number): string {
    const v = Math.round(n * 10) / 10;
    const iv = v | 0;
    return v === iv ? String(iv) : String(v);
  }

  private static fmtY(n: number): string {
    const v = Math.round(n * 100) / 100;
    const iv = v | 0;
    return v === iv ? String(iv) : String(v);
  }

  private static motionProfile(p: number): { pos: number; bell: number } {
    const t = clamp01(p);

    const pos = easeInOutPow(t, WavePath.LIFT_EASE_POW);

    const rippleT = easeInOutCos(clamp01(t + WavePath.RIPPLE_SHIFT));
    const bell = bellCurve(rippleT, WavePath.BELL_SHAPE);

    return { pos, bell };
  }

  private rollWaveProfile(): void {
    const phase = random01() * Math.PI * 2;
    const secondaryPhase = random01() * Math.PI * 2;
    const n = this.pointCount;
    const FREQ = WavePath.RIPPLE_FREQ;
    let maxAbs = 0;

    for (let i = 0; i < n; i++) {
      const angle = this.tValues[i] * Math.PI * FREQ;
      const primary = Math.sin(angle + phase);
      const secondary = Math.sin(angle * 2 + secondaryPhase) * WavePath.SECONDARY_RIPPLE_GAIN;
      const value = (primary + secondary) * this.envValues[i];

      this.baseWave[i] = value;
      maxAbs = Math.max(maxAbs, Math.abs(value));
    }

    this.maxPositive = 0;
    this.maxNegative = 0;
    for (let i = 0; i < n; i++) {
      if (maxAbs > 1) this.baseWave[i] /= maxAbs;
      const value = this.baseWave[i];
      this.maxPositive = Math.max(this.maxPositive, value);
      this.maxNegative = Math.max(this.maxNegative, -value);
    }
  }

  private fillWaveAtProgress(out: Float32Array, p: number): void {
    const pp = p <= 0 ? 0 : p >= 1 ? 1 : p;
    const { pos, bell } = WavePath.motionProfile(pp);

    const lift = lerp(PERCENT_MAX, PERCENT_MIN, pos);
    let rippleFactor = this.amplitude * WavePath.RIPPLE_GAIN * bell;

    const maxUp = PERCENT_MAX - lift;
    const maxDown = lift - PERCENT_MIN;

    const upperLimit = this.maxPositive > 0 ? maxUp / this.maxPositive : Infinity;
    const lowerLimit = this.maxNegative > 0 ? maxDown / this.maxNegative : Infinity;

    let limit = Math.min(upperLimit, lowerLimit);
    if (Number.isFinite(limit)) {
      // Smooth the handoff between bounds so the ripple velocity stays continuous.
      // This soft minimum remains within both bounds and close to the original shape.
      const otherLimit = Math.max(upperLimit, lowerLimit);
      limit /= (1 + (limit / otherLimit) ** 8) ** (1 / 8);
      const safeLimit = Math.max(0, limit * 0.98);
      rippleFactor = safeLimit === 0 ? 0 : safeLimit * Math.tanh(rippleFactor / safeLimit);
    }

    for (let i = 0; i < this.pointCount; i++) {
      const y = lift + this.baseWave[i] * rippleFactor;
      out[i] = clamp(y, PERCENT_MIN, PERCENT_MAX);
    }
  }

  private buildCubicPath(y: Float32Array, opened: boolean): string {
    const { cpPositions, pPositions, segmentCount, dParts, pointStrings } = this;

    pointStrings.length = this.pointCount;
    for (let j = 0; j < this.pointCount; j++) {
      pointStrings[j] = WavePath.fmtY(y[j]);
    }

    dParts.length = 0;
    dParts.push(
      'M',
      '0',
      pointStrings[0],
      'C',
      cpPositions[0],
      pointStrings[0],
      cpPositions[0],
      pointStrings[1],
      pPositions[0],
      pointStrings[1],
    );

    for (let j = 1; j < segmentCount; j++) {
      dParts.push('S', cpPositions[j], pointStrings[j + 1], pPositions[j], pointStrings[j + 1]);
    }

    dParts.push('V', opened ? '100' : '0', 'H', '0');
    return dParts.join(' ');
  }

  private async playProgress(opened: boolean): Promise<void> {
    if (!this.svg || this.pathCount === 0 || this.settledState === opened) return;

    this.cancelAnim();
    this.settledState = null;
    const transition = this.transition ?? { opened, progress: 0 };
    if (!this.transition) this.rollWaveProfile();
    this.transition = transition;
    const from = transition.progress;
    const target = opened === transition.opened ? 1 : 0;
    const endD = this.buildCubicPath(this.flatTopPoints, transition.opened);
    const targetD =
      opened === transition.opened ? endD : this.buildCubicPath(this.flatTopPoints, opened);

    const { duration, delay, total } = this.getTiming();
    const totalMs = Math.abs(target - from) * (total * 1000);

    if (totalMs <= 0) {
      for (let i = 0; i < this.pathCount; i++) this.setPathD(i, targetD);
      this.settledState = opened;
      this.transition = null;
      return;
    }

    const startPoints = this.yBuffers[0];
    startPoints.fill(PERCENT_MAX);
    const startD = this.buildCubicPath(startPoints, transition.opened);
    const token = ++this.animToken;
    let start: number | null = null;

    const renderAt = (globalP: number): void => {
      transition.progress = clamp01(globalP);
      const tNow = transition.progress * total;

      for (let i = 0; i < this.pathCount; i++) {
        if (i > 0 && delay === 0) {
          this.setPathD(i, this.prevPathD[0]);
          continue;
        }

        const layerIndex = transition.opened ? i : this.pathCount - i - 1;
        const layerDelay = delay * layerIndex;

        const localP =
          duration === 0 ? (tNow >= layerDelay ? 1 : 0) : clamp01((tNow - layerDelay) / duration);

        if (localP <= 0 || localP >= 1) {
          this.setPathD(i, localP <= 0 ? startD : endD);
          continue;
        }

        const y = this.yBuffers[i];
        this.fillWaveAtProgress(y, localP);

        const d = this.buildCubicPath(y, transition.opened);
        this.setPathD(i, d);
      }
    };

    renderAt(from);

    await new Promise<void>((resolve) => {
      this.resolveAnim = resolve;
      const tick = (now: number) => {
        if (token !== this.animToken) return;

        // Use the frame clock so a delayed first callback cannot skip the start.
        start ??= now;
        const elapsed = now - start;
        const p = elapsed / totalMs;

        renderAt(from + (target - from) * clamp01(p));

        if (p >= 1) {
          this.rafId = null;

          for (let i = 0; i < this.pathCount; i++) this.setPathD(i, targetD);
          this.settledState = opened;
          this.transition = null;

          this.resolveAnim = null;
          resolve();
          return;
        }

        this.rafId = requestAnimationFrame(tick);
      };

      this.rafId = requestAnimationFrame(tick);
    });
  }
}
