/**
 * Remove an image's background (logos, event images). Runs in a worker; see
 * backgroundRemoval.worker.ts for why. Rejects on any failure, so callers keep
 * their own fallback to the original file.
 */
export function removeImageBackground(image: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./backgroundRemoval.worker.ts", import.meta.url), { type: "module" });
    const done = () => worker.terminate();
    worker.onmessage = (event: MessageEvent<{ ok: boolean; blob?: Blob; error?: string }>) => {
      done();
      if (event.data.ok && event.data.blob) resolve(event.data.blob);
      else reject(new Error(event.data.error ?? "Background removal failed"));
    };
    worker.onerror = (event) => { done(); reject(new Error(event.message || "Background removal failed")); };
    worker.postMessage(image);
  });
}
