import { describe, expect, it } from "vitest";
import { FAVICON_SIZES, renderFavicon, renderShareImage, SHARE_IMAGE_SIZE, type Raster } from "../scripts/share-art";
import { FAVICON_ICO_BASE64, SHARE_IMAGE_PNG_BASE64 } from "../src/site/share-assets.generated";

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** Reads an 8-bit RGBA PNG whose rows all use filter 0, as scripts/build-share-assets.mjs writes. */
async function decodePng(png: Uint8Array): Promise<Raster> {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  expect(Array.from(png.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  expect(Array.from(png.slice(24, 29))).toEqual([8, 6, 0, 0, 0]);
  const parts: Uint8Array[] = [];
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.slice(at + 4, at + 8));
    if (type === "IDAT") parts.push(png.slice(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const inflated = new Uint8Array(await new Response(new Blob(parts as BlobPart[]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    expect(inflated[y * (width * 4 + 1)]).toBe(0);
    rgba.set(inflated.subarray(y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1)), y * width * 4);
  }
  return { width, height, rgba };
}

describe("static share assets", () => {
  it("commits the bytes that scripts/share-art.ts renders: run npm run build:share-assets after editing it", async () => {
    const image = await decodePng(bytes(SHARE_IMAGE_PNG_BASE64));
    expect(image).toEqual(renderShareImage());
    expect({ width: image.width, height: image.height }).toEqual(SHARE_IMAGE_SIZE);
    // Fully opaque, so a card shows no transparent edge on a dark or light page.
    for (let at = 3; at < image.rgba.length; at += 4) expect(image.rgba[at]).toBe(255);
  });

  it("commits a favicon.ico holding one PNG per size", async () => {
    const ico = bytes(FAVICON_ICO_BASE64);
    const view = new DataView(ico.buffer);
    expect(view.getUint16(4, true)).toBe(FAVICON_SIZES.length);
    for (const [index, size] of FAVICON_SIZES.entries()) {
      const entry = 6 + index * 16;
      expect([ico[entry], ico[entry + 1]]).toEqual([size, size]);
      const offset = view.getUint32(entry + 12, true);
      const image = ico.slice(offset, offset + view.getUint32(entry + 8, true));
      expect(await decodePng(image)).toEqual(renderFavicon(size));
    }
  });

  it("draws only letters it has glyphs for, inside the image", () => {
    // The renderer throws on a missing glyph or text wider than the image.
    expect(() => renderShareImage()).not.toThrow();
  });
});
