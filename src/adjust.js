// Target tone adjustments applied before matching: brightness, contrast,
// gamma. One 256-entry lookup table shared by the matching worker (luminance)
// and the live target thumbnail (per channel), so what you see is exactly
// what the matcher sees.

export const NEUTRAL = { brightness: 0, contrast: 1, gamma: 1 };

// brightness -0.5..0.5, contrast 0.2..3, gamma 0.2..3
export function makeAdjustLUT({ brightness = 0, contrast = 1, gamma = 1 } = {}) {
  const lut = new Uint8Array(256);
  const invGamma = 1 / Math.max(0.01, gamma);
  for (let i = 0; i < 256; i++) {
    let n = i / 255;
    n = (n - 0.5) * contrast + 0.5 + brightness;
    n = Math.min(1, Math.max(0, n));
    n = Math.pow(n, invGamma);
    lut[i] = Math.round(n * 255);
  }
  return lut;
}
