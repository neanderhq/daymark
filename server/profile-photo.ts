import { createHash } from "node:crypto";
import { Storage } from "@google-cloud/storage";
import sharp from "sharp";

const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");
const maximumPhotoPixels = 4096 * 4096;

export const maximumPhotoBytes = 2 * 1024 * 1024;
export function photoContentType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

export async function decodePhotoContentType(bytes: Buffer): Promise<string | null> {
  const type = photoContentType(bytes);
  if (!type) return null;
  if (type === "image/png" && !bytes.subarray(-pngEnd.length).equals(pngEnd)) return null;
  if (type === "image/webp" && bytes.readUInt32LE(4) + 8 > bytes.length) return null;

  try {
    const image = sharp(bytes, { failOn: "warning", animated: true, limitInputPixels: maximumPhotoPixels });
    // Check the combined frame area from headers before decoding pixels.
    const { width, height, pageHeight, pages } = await image.metadata();
    const pixels = width * (pageHeight ?? height) * (pages ?? 1);
    if (!(pixels > 0 && pixels <= maximumPhotoPixels)) return null;

    // Computing pixel statistics forces a decode, including frames of an animated WebP.
    await image.stats();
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
