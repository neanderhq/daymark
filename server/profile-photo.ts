import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Storage } from "@google-cloud/storage";

export const maximumPhotoBytes = 2 * 1024 * 1024;
const maximumPendingPhotoChecks = 3;
let pendingPhotoChecks = 0;
let photoCheckTail = Promise.resolve();

export function photoContentType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

export async function checkPhotoUpload(bytes: Buffer, type: string): Promise<boolean | null> {
  // Run one validator per app process and let two uploads wait for it.
  if (pendingPhotoChecks >= maximumPendingPhotoChecks) return null;
  pendingPhotoChecks++;
  const previous = photoCheckTail;
  const slot = Promise.withResolvers<void>();
  photoCheckTail = slot.promise;
  await previous;
  try {
    return await new Promise<boolean | null>((done) => {
      const jpeg = type === "image/jpeg";
      const command = jpeg ? "djpeg" : process.execPath;
      const args = jpeg
        ? ["-strict", "-scale", "1/8", "-maxmemory", "192m", "-outfile", "/dev/null"]
        : [resolve(type === "image/webp" ? ".neander/profile-photo-webp.mjs" : ".neander/profile-photo-png.mjs")];
      const child = spawn(command, args, {
        env: { NODE_ENV: process.env.NODE_ENV ?? "production", PATH: process.env.PATH },
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      // Stop any frame decoder started by the WebP validator as well.
      const deadline = setTimeout(() => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
        }
      }, 30_000);
      deadline.unref();
      // The validator may stop reading as soon as the image is rejected.
      child.stdin.on("error", () => {});
      child.once("error", () => done(null));
      child.once("close", (code) => {
        clearTimeout(deadline);
        if (code === 0 || code === 1 || (jpeg && code === 2)) done(code === 0);
        else done(null);
      });
      child.stdin.end(bytes);
    });
  } finally {
    pendingPhotoChecks--;
    slot.resolve();
  }
}

export function profilePhoto(userId: string) {
  if (!process.env.NEANDER_STORAGE_BUCKET) throw new Error("Profile storage is still being provisioned.");
  const key = "profile-photos/" + createHash("sha256").update(userId).digest("hex");
  return new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT }).bucket(process.env.NEANDER_STORAGE_BUCKET).file(key);
}
