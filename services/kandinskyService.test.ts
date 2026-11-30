import { afterEach, describe, expect, it, vi } from 'vitest';
import { upscaleWithKandinsky } from './kandinskyService';

vi.mock('./bankService', () => ({ getBankToken: () => 'token' }));

describe('Kandinsky služba', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('při výpadku sítě pokračuje v čekání na stejnou úlohu a neodesílá ji znovu', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'job-1' })))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(new Response('x', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(upscaleWithKandinsky('data:image/png;base64,AA==', 2, 2, async () => {})).rejects.toThrow('HTTP 500');
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/submit'))).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
