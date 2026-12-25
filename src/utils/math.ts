export const mix = (a: number, b: number, t: number) => {
  return a + (b - a) * t;
};

export const lerp = (a: number, b: number, t: number) => {
  return a + (b - a) * t;
};

/** Frame-rate independent lerp: `speed` is the fraction covered per 60fps frame, it never overshoots. */
export const damp = (a: number, b: number, speed: number, deltaRatio: number) => {
  // gsap's deltaRatio is NaN until its first tick
  if (!(deltaRatio > 0)) return a;
  return lerp(a, b, 1 - Math.pow(1 - speed, deltaRatio));
};

export const smoothstep = (min: number, max: number, value: number) => {
  const t = clamp((value - min) / (max - min), 0, 1);
  return t * t * (3 - 2 * t);
};

export const clamp = (value: number, min: number, max: number) => {
  return Math.max(min, Math.min(value, max));
};
