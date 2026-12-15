import { createHash } from "node:crypto";
import { Storage } from "@google-cloud/storage";
import sharp from "sharp";
import { completePng } from "./profile-photo-png";
import { completeWebp } from "./profile-photo-webp";

export const maximumPhotoBytes = 2 * 1024 * 1024;
const sharpDefaultPixelLimit = 268_402_689;
const maximumJpegPixels = 65_535 ** 2; // JPEG frame dimensions are 16-bit fields.

export function photoContentType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

export async function validatedPhotoContentType(bytes: Buffer): Promise<string | null> {
  const type = photoContentType(bytes);
  if (!type) return null;
  if (type === "image/png") return await completePng(bytes) ? type : null;
  try {
    if (type === "image/webp") return await completeWebp(bytes) ? type : null;
    const image = sharp(bytes, {
      failOn: "warning",
      limitInputPixels: maximumJpegPixels,
    });
    const { format, width, height } = await image.metadata();
    if (`image/${format}` !== type || !width || !height) return null;
    if (width * height > sharpDefaultPixelLimit) {
      // Decode with libjpeg's scaled loading and a one-pixel output. Keep
      // strict decoder warnings and store the original JPEG bytes on success.
      await image.resize(1, 1, { fit: "fill", fastShrinkOnLoad: true }).raw().toBuffer();
    } else {
      await image.stats();
    }
    return type;
  } catch {
    return null;
  }
}

export function profilePhoto(userId: string) {
  if (!process.env.NEANDER_STORAGE_BUCKET) throw new Error("Profile storage is still being provisioned.");
  const key = "profile-photos/" + createHash("sha256").update(userId).digest("hex");
  return new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT }).bucket(process.env.NEANDER_STORAGE_BUCKET).file(key);
}
