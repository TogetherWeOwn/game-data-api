/**
 * Pixel art for the link-preview image and the favicon. Pure functions with no Node or
 * Worker imports and no fonts: letters come from the 5x7 table below, so the image is
 * identical on every machine. `scripts/build-share-assets.mjs` encodes these rasters
 * into `src/site/share-assets.generated.ts`, and a test renders them again to prove
 * the committed bytes match.
 */

export interface Raster {
  width: number;
  height: number;
  /** Straight (non-premultiplied) RGBA, row by row. */
  rgba: Uint8Array;
}

export type Color = readonly [number, number, number];

// The same palette as /assets/site.css in dark mode, plus the light-mode brand blue.
const BACKGROUND: Color = [17, 19, 24];
const FOREGROUND: Color = [231, 233, 238];
const MUTED: Color = [160, 166, 180];
const ACCENT: Color = [143, 160, 255];
const BRAND: Color = [58, 79, 216];
const RULE: Color = [43, 48, 59];
const WHITE: Color = [255, 255, 255];

export const SHARE_IMAGE_SIZE = { width: 1200, height: 630 } as const;
export const FAVICON_SIZES = [16, 32, 48] as const;

const GLYPHS: Record<string, string> = {
  A: "01110 10001 10001 11111 10001 10001 10001",
  B: "11110 10001 10001 11110 10001 10001 11110",
  C: "01110 10001 10000 10000 10000 10001 01110",
  D: "11110 10001 10001 10001 10001 10001 11110",
  E: "11111 10000 10000 11110 10000 10000 11111",
  F: "11111 10000 10000 11110 10000 10000 10000",
  G: "01110 10001 10000 10111 10001 10001 01111",
  H: "10001 10001 10001 11111 10001 10001 10001",
  I: "01110 00100 00100 00100 00100 00100 01110",
  J: "00111 00010 00010 00010 00010 10010 01100",
  K: "10001 10010 10100 11000 10100 10010 10001",
  L: "10000 10000 10000 10000 10000 10000 11111",
  M: "10001 11011 10101 10101 10001 10001 10001",
  N: "10001 11001 10101 10011 10001 10001 10001",
  O: "01110 10001 10001 10001 10001 10001 01110",
  P: "11110 10001 10001 11110 10000 10000 10000",
  Q: "01110 10001 10001 10001 10101 10010 01101",
  R: "11110 10001 10001 11110 10100 10010 10001",
  S: "01111 10000 10000 01110 00001 00001 11110",
  T: "11111 00100 00100 00100 00100 00100 00100",
  U: "10001 10001 10001 10001 10001 10001 01110",
  V: "10001 10001 10001 10001 10001 01010 00100",
  W: "10001 10001 10001 10101 10101 10101 01010",
  X: "10001 10001 01010 00100 01010 10001 10001",
  Y: "10001 10001 01010 00100 00100 00100 00100",
  Z: "11111 00001 00010 00100 01000 10000 11111",
  ",": "00000 00000 00000 00000 00110 00100 01000",
  ".": "00000 00000 00000 00000 00000 01100 01100",
  "-": "00000 00000 00000 11111 00000 00000 00000",
  " ": "00000 00000 00000 00000 00000 00000 00000",
};
const GLYPH_COLUMNS = 5;
const GLYPH_ROWS = 7;
const GLYPH_ADVANCE = GLYPH_COLUMNS + 1;

function raster(width: number, height: number, fill?: Color): Raster {
  const rgba = new Uint8Array(width * height * 4);
  if (fill) {
    for (let i = 0; i < rgba.length; i += 4) rgba.set([fill[0], fill[1], fill[2], 255], i);
  }
  return { width, height, rgba };
}

/** Source-over compositing of one color at `alpha` (0..1) onto the pixel. */
function blend(target: Raster, x: number, y: number, color: Color, alpha: number): void {
  if (alpha <= 0 || x < 0 || y < 0 || x >= target.width || y >= target.height) return;
  const at = (y * target.width + x) * 4;
  const below = target.rgba[at + 3] / 255;
  const out = alpha + below * (1 - alpha);
  for (let channel = 0; channel < 3; channel++) {
    target.rgba[at + channel] = Math.round((color[channel] * alpha + target.rgba[at + channel] * below * (1 - alpha)) / out);
  }
  target.rgba[at + 3] = Math.round(out * 255);
}

function fillRect(target: Raster, x: number, y: number, width: number, height: number, color: Color): void {
  for (let row = y; row < y + height; row++) {
    for (let column = x; column < x + width; column++) blend(target, column, row, color, 1);
  }
}

export function textWidth(text: string, scale: number): number {
  return text.length * GLYPH_ADVANCE * scale - scale;
}

function drawText(target: Raster, text: string, x: number, y: number, scale: number, color: Color): void {
  if (x + textWidth(text, scale) > target.width) throw new Error(`"${text}" does not fit at scale ${scale}`);
  [...text].forEach((letter, index) => {
    const glyph = GLYPHS[letter];
    if (!glyph) throw new Error(`No glyph for "${letter}"`);
    glyph.split(" ").forEach((row, rowIndex) => {
      [...row].forEach((cell, columnIndex) => {
        if (cell !== "1") return;
        fillRect(target, x + (index * GLYPH_ADVANCE + columnIndex) * scale, y + rowIndex * scale, scale, scale, color);
      });
    });
  });
}

/** The brand mark on a 32-unit grid: a rounded square holding a stepped price line. */
const MARK_UNITS = 32;
const MARK_RADIUS = 7;
const MARK_STROKE = 3;
const MARK_PATH: readonly (readonly [number, number])[] = [[6, 22], [12, 22], [12, 15], [19, 15], [19, 19], [26, 19], [26, 9]];
const MARK_STEPS = MARK_PATH.slice(1).map(([x, y], i) => {
  const [fromX, fromY] = MARK_PATH[i];
  const half = MARK_STROKE / 2;
  return { left: Math.min(fromX, x) - half, right: Math.max(fromX, x) + half, top: Math.min(fromY, y) - half, bottom: Math.max(fromY, y) + half };
});

function inRoundedSquare(u: number, v: number): boolean {
  const dx = Math.max(MARK_RADIUS - u, u - (MARK_UNITS - MARK_RADIUS), 0);
  const dy = Math.max(MARK_RADIUS - v, v - (MARK_UNITS - MARK_RADIUS), 0);
  return u >= 0 && v >= 0 && u <= MARK_UNITS && v <= MARK_UNITS && dx * dx + dy * dy <= MARK_RADIUS * MARK_RADIUS;
}

function drawMark(target: Raster, left: number, top: number, size: number): void {
  const samples = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let square = 0;
      let line = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = ((x + (sx + 0.5) / samples) / size) * MARK_UNITS;
          const v = ((y + (sy + 0.5) / samples) / size) * MARK_UNITS;
          if (!inRoundedSquare(u, v)) continue;
          square++;
          if (MARK_STEPS.some((step) => u >= step.left && u <= step.right && v >= step.top && v <= step.bottom)) line++;
        }
      }
      const total = samples * samples;
      blend(target, left + x, top + y, BRAND, square / total);
      blend(target, left + x, top + y, WHITE, line / total);
    }
  }
}

export function renderFavicon(size: number): Raster {
  const icon = raster(size, size);
  drawMark(icon, 0, 0, size);
  return icon;
}

/** A thick stepped line: horizontal and vertical runs with square caps, like the mark. */
function drawSteps(target: Raster, points: readonly (readonly [number, number])[], thickness: number, color: Color): void {
  const half = thickness / 2;
  points.slice(1).forEach(([x, y], i) => {
    const [fromX, fromY] = points[i];
    const left = Math.min(fromX, x) - half;
    const top = Math.min(fromY, y) - half;
    fillRect(target, left, top, Math.max(fromX, x) + half - left, Math.max(fromY, y) + half - top, color);
  });
}

export function renderShareImage(): Raster {
  const { width, height } = SHARE_IMAGE_SIZE;
  const image = raster(width, height, BACKGROUND);
  const margin = 72;

  drawMark(image, margin, 56, 88);
  drawText(image, "GAME DATA API", margin + 88 + 28, 56 + Math.round((88 - GLYPH_ROWS * 5) / 2), 5, FOREGROUND);

  drawText(image, "GAME PRICES, HISTORY,", margin, 196, 7, FOREGROUND);
  drawText(image, "RANKS AND CROSS-STORE IDS", margin, 196 + GLYPH_ROWS * 7 + 24, 7, ACCENT);
  drawText(image, "OFFICIAL-STORE DATA FOR DEVELOPERS", margin, 368, 4, MUTED);

  for (const y of [410, 470, 530]) fillRect(image, margin, y, width - margin * 2, 2, RULE);
  drawSteps(image, [[margin + 5, 440], [300, 440], [300, 520], [520, 520], [520, 480], [700, 480], [700, 548], [880, 548], [880, 432], [width - margin - 5, 432]], 10, ACCENT);

  drawText(image, "BY TWO GAMING LLC", margin, 584, 3, MUTED);
  return image;
}
