export const publicJsonLimits = {
  // Allow 20 booking answers of up to 2,000 characters, including JSON escapes.
  booking: 256 * 1024,
  // A vote contains up to 40 option IDs plus the voter's name, email and code.
  vote: 8 * 1024,
  voteCodeRequest: 1024,
  cancellation: 4 * 1024,
  reschedule: 1024,
};

function payloadTooLarge(): Response {
  return Response.json({ error: "Request body is too large." }, { status: 413 });
}

export async function readPublicJsonBody(request: Request, limit: number): Promise<Record<string, unknown> | Response | null> {
  const length = request.headers.get("content-length");
  if (length !== null && /^\d+$/.test(length) && Number(length) > limit) {
    void request.body?.cancel().catch(() => {});
    return payloadTooLarge();
  }
  if (!request.body || request.bodyUsed || request.body.locked) return null;

  const reader = request.body.getReader();
  try {
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        // Returning the response must not wait on the request stream's cleanup.
        void reader.cancel().catch(() => {});
        return payloadTooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }

    const body = JSON.parse(text + decoder.decode());
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
