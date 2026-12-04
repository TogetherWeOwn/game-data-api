export const IMAGE_CLIENT_CACHE_CONTROL = "private, no-store";

export const IGDB_IMAGE_SIZES = [
  "t_thumb", "t_cover_small", "t_cover_big", "t_screenshot_med", "t_720p", "t_1080p",
] as const;

export type IgdbImageSize = (typeof IGDB_IMAGE_SIZES)[number];

export const IGDB_IMAGE_ID = /^[a-z0-9]{1,64}$/;

export function isIgdbImageId(value: unknown): value is string {
  return typeof value === "string" && IGDB_IMAGE_ID.test(value);
}

export function isIgdbImageSize(value: string): value is IgdbImageSize {
  return IGDB_IMAGE_SIZES.some((size) => size === value);
}

export function igdbImagePath(size: IgdbImageSize, imageId: string): string {
  return `/v1/img/${size}/${imageId}`;
}
