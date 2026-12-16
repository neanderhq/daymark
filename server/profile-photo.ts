import { createHash } from "node:crypto";
import { Storage } from "@google-cloud/storage";
import sharp from "sharp";
import { completePng } from "./profile-photo-png";
import { completeWebp } from "./profile-photo-webp";

export const maximumPhotoBytes = 2 * 1024 * 1024;
const maximumMultiscanJpegPixels = 32 * 1024 * 1024;

export function photoContentType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

function firstJpegScanIncludesAllComponents(bytes: Buffer, channels: number) {
  // Start after SOI and walk length-prefixed segments up to the first scan.
  // Skipping segment payloads avoids mistaking metadata for a scan marker.
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    if (marker === 0xda) return length >= 6 && bytes[offset + 2] === channels;
    offset += length;
  }
  return false;
}

export async function validatedPhotoContentType(bytes: Buffer): Promise<string | null> {
  const type = photoContentType(bytes);
  if (!type) return null;
  try {
    if (type === "image/png") return await completePng(bytes) ? type : null;
    if (type === "image/webp") return await completeWebp(bytes) ? type : null;

    const image = sharp(bytes, { failOn: "warning", limitInputPixels: 65_535 ** 2 });
    const { format, width, height, channels, isProgressive } = await image.metadata();
    if (format !== "jpeg" || !width || !height || !channels) return null;
    // Multi-scan decoders retain DCT coefficients for the whole image even
    // with scaled output. Single-scan JPEGs can be decoded a row at a time.
    if (width * height > maximumMultiscanJpegPixels &&
        (isProgressive || !firstJpegScanIncludesAllComponents(bytes, channels))) return null;
    await image.resize(1, 1, { fit: "fill", fastShrinkOnLoad: true }).raw().toBuffer();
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
