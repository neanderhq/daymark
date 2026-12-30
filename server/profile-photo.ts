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
      const args = type === "image/png"
        ? [resolve(".neander/profile-photo-png.mjs")]
        : [resolve(".neander/profile-photo-native.mjs"), type];
      const child = spawn(process.execPath, args, {
        env: { NODE_ENV: process.env.NODE_ENV ?? "production", PATH: process.env.PATH },
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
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
        if (code === 0 || code === 1) done(code === 0);
        else done(null);
      });
      child.stdin.end(bytes);
    });
  } finally {
    pendingPhotoChecks--;
    slot.resolve();
  }
}

/** The picture of an upload, checked, or the answer that says what is wrong with it. */
export async function receivePicture(request: Request, noun: "photo" | "logo"): Promise<{ bytes: Buffer; type: string } | Response> {
  const reader = request.body?.getReader();
  if (!reader) return Response.json({ error: `Choose a ${noun}.` }, { status: 400 });
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > maximumPhotoBytes) { await reader.cancel(); return Response.json({ error: `Choose a ${noun} smaller than 2 MB.` }, { status: 413 }); }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  const type = photoContentType(bytes);
  if (!type) return Response.json({ error: `Choose a PNG, JPEG or WebP ${noun}.` }, { status: 400 });
  const complete = await checkPhotoUpload(bytes, type).catch(() => null);
  if (complete === null) return Response.json({ error: `The ${noun} could not be checked. Try again shortly.` }, { status: 503 });
  if (!complete) return Response.json({ error: `Choose a complete PNG, JPEG or WebP ${noun}.` }, { status: 400 });
  return { bytes, type };
}

/** Sends a stored picture. Without `cache` it is meant for its owner only. */
export async function sendPicture(file: ReturnType<typeof storedPicture>, cache = "private, no-store"): Promise<Response> {
  try {
    const [bytes] = await file.download();
    const type = photoContentType(bytes);
    if (!type) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": type, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    return Response.json({ error: "Picture unavailable." }, { status: Number((error as { code?: number }).code) === 404 ? 404 : 503 });
  }
}

export const profilePhoto = (userId: string) => storedPicture("profile-photos", userId);
export const workspaceLogo = (workspaceId: string) => storedPicture("workspace-logos", workspaceId);

function storedPicture(folder: string, id: string) {
  if (!process.env.NEANDER_STORAGE_BUCKET) throw new Error("Picture storage is still being provisioned.");
  const key = folder + "/" + createHash("sha256").update(id).digest("hex");
  return new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT }).bucket(process.env.NEANDER_STORAGE_BUCKET).file(key);
}
