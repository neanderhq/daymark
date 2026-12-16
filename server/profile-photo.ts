import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Storage } from "@google-cloud/storage";
import { completeWebp } from "./profile-photo-webp";

export const maximumPhotoBytes = 2 * 1024 * 1024;
const decoderTimeoutMs = 30_000;
// One active decoder and at most two buffered uploads waiting for it.
const maximumPendingValidations = 3;
let pendingValidations = 0;
let validationTail = Promise.resolve();

export function photoContentType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

function validateWithDecoder(command: string, args: string[], bytes: Buffer, invalidCodes: number[]) {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(command, args, {
      env: {
        NODE_ENV: process.env.NODE_ENV ?? "production",
        PATH: process.env.PATH,
      },
      stdio: ["pipe", "ignore", "ignore"],
    });
    const deadline = setTimeout(() => child.kill("SIGKILL"), decoderTimeoutMs);
    deadline.unref();
    // A decoder may reject an image before it has read all of stdin.
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(deadline);
      if (code === 0) resolve(true);
      else if (code !== null && invalidCodes.includes(code)) resolve(false);
      else reject(new Error("Profile photo decoder failed"));
    });
    child.stdin.end(bytes);
  });
}

type PhotoValidation = { status: "valid"; type: string } | { status: "invalid" } | { status: "busy" };

export async function validateProfilePhoto(bytes: Buffer): Promise<PhotoValidation> {
  const type = photoContentType(bytes);
  if (!type) return { status: "invalid" };
  if (pendingValidations >= maximumPendingValidations) return { status: "busy" };
  pendingValidations++;
  const previous = validationTail;
  const slot = Promise.withResolvers<void>();
  validationTail = slot.promise;
  await previous;
  try {
    let valid: boolean;
    switch (type) {
      case "image/png":
        valid = await validateWithDecoder(process.execPath, [resolve(".neander/profile-photo-png.mjs")], bytes, [1]);
        break;
      case "image/jpeg":
        // djpeg consumes every scan and checks the trailer. Scaling at decode
        // time keeps the discarded output small even for large source images.
        valid = await validateWithDecoder("djpeg",
          ["-strict", "-scale", "1/8", "-maxmemory", "128m", "-outfile", "/dev/null"], bytes, [1, 2]);
        break;
      default:
        try {
          valid = await completeWebp(bytes);
        } catch {
          valid = false;
        }
    }
    return valid ? { status: "valid", type } : { status: "invalid" };
  } finally {
    pendingValidations--;
    slot.resolve();
  }
}

export function profilePhoto(userId: string) {
  if (!process.env.NEANDER_STORAGE_BUCKET) throw new Error("Profile storage is still being provisioned.");
  const key = "profile-photos/" + createHash("sha256").update(userId).digest("hex");
  return new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT }).bucket(process.env.NEANDER_STORAGE_BUCKET).file(key);
}
