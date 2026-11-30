import { getBankToken } from './bankService';

/** Služba na Modalu (modal_services/kandinsky_sr.py). Přístup chrání token Databanky. */
export const KANDINSKY_URL = 'https://mailhospodarsky--mulen-kandinsky-sr-api.us-east.modal.run';
const POLL_MS = 3000;
const TIMEOUT_MS = 15 * 60_000;

export type KandinskyScale = 1 | 2 | 4;

async function failure(response: Response): Promise<Error> {
  const detail = await response.json().then((data) => data?.detail).catch(() => '');
  if (response.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('mulen:open-media', { detail: 'library' }));
  }
  return new Error(typeof detail === 'string' && detail ? detail : `Kandinsky: HTTP ${response.status}`);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Kandinsky: výsledek nejde přečíst.'));
    reader.readAsDataURL(blob);
  });
}

export async function upscaleWithKandinsky(
  imageDataUrl: string,
  scale: KandinskyScale,
  creativity: number,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string> {
  const token = getBankToken();
  if (!token) {
    window.dispatchEvent(new CustomEvent('mulen:open-media', { detail: 'library' }));
    throw new Error('Nejdřív se přihlas PINem ke knihovně.');
  }
  const headers = { Authorization: `Bearer ${token}` };
  const submitted = await fetch(`${KANDINSKY_URL}/submit`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: imageDataUrl, scale, creativity }),
  });
  if (!submitted.ok) throw await failure(submitted);
  const { id } = await submitted.json();

  const started = Date.now();
  while (Date.now() - started < TIMEOUT_MS) {
    await wait(POLL_MS);
    let response: Response;
    try {
      response = await fetch(`${KANDINSKY_URL}/result/${encodeURIComponent(id)}`, { headers });
    } catch {
      continue; // výpadek sítě nesmí zahodit už běžící (placenou) úlohu
    }
    if (response.status === 202) continue;
    if (!response.ok) throw await failure(response);
    return blobToDataUrl(await response.blob());
  }
  throw new Error('Kandinsky: čekání na výsledek vypršelo.');
}
