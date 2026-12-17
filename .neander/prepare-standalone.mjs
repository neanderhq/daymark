import { cp } from "node:fs/promises";
await cp("public", ".next/standalone/public", { recursive: true });
await cp(".next/static", ".next/standalone/.next/static", { recursive: true });
await cp(".neander/profile-photo-png.mjs", ".next/standalone/.neander/profile-photo-png.mjs");
await cp(".neander/profile-photo-native.mjs", ".next/standalone/.neander/profile-photo-native.mjs");
