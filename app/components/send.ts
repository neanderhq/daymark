/** One way to talk to the app's own API: the answer, or an error whose words can be shown. */
export class SendError extends Error {
  constructor(message: string, readonly field?: string) { super(message); }
}

export async function send<T = unknown>(url: string, method: string, body?: unknown, failed = "This could not be saved. Try again."): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  } catch {
    throw new SendError("There is no connection right now. Check it and try again.");
  }
  const result = await response.json().catch(() => ({})) as { error?: string; field?: string };
  if (!response.ok) throw new SendError(result.error || failed, result.field);
  return result as T;
}

export const words = (error: unknown) => error instanceof Error ? error.message : "This did not work. Try again.";
