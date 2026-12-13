import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { Storage } from "@google-cloud/storage";

type PhotoDecoder = (
  bytes: Buffer,
  options: { animated: boolean; failOn: "warning" },
) => { stats(): Promise<unknown> };

// pnpm installs Sharp under Next.js, which also includes it in the standalone runtime.
const requireFromApp = createRequire(import.meta.url);
const requireFromNext = createRequire(requireFromApp.resolve("next/package.json"));
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");

export const maximumPhotoBytes = 2 * 1024 * 1024;
export function photoContentType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

export async function validatedPhotoContentType(bytes: Buffer): Promise<string | null> {
  const type = photoContentType(bytes);
  if (!type) return null;
  if (type === "image/png" && !bytes.subarray(-pngEnd.length).equals(pngEnd)) return null;
  if (type === "image/webp" && bytes.readUInt32LE(4) + 8 > bytes.length) return null;

  const sharp: PhotoDecoder = requireFromNext("sharp");
  try {
    // Metadata can be readable even when pixel data is truncated.
    await sharp(bytes, { animated: true, failOn: "warning" }).stats();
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
