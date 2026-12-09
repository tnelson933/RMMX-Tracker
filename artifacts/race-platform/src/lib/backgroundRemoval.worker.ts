// Runs the logo background remover off the page. Its image library compiles code
// with eval, which the website's Content-Security-Policy forbids; the server gives
// this worker file (and only it) a policy that allows it. See artifacts/api-server/src/app.ts.
import { removeBackground } from "@imgly/background-removal";

self.onmessage = async (event: MessageEvent<Blob>) => {
  try {
    const result = await removeBackground(event.data);
    self.postMessage({ ok: true, blob: result });
  } catch (error) {
    self.postMessage({ ok: false, error: String(error) });
  }
};
