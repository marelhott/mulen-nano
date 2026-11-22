// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeGeneratedImageCopies } from './generatedImageDeletion';
import { isGeneratedImageDeleted, subscribeToGeneratedImageDeletion } from './generatedImageEvents';
import { saveGeneratedLibraryImage, getGeneratedLibraryImageRecord } from './singleUserMediaStore';

afterEach(() => vi.unstubAllGlobals());

describe('Jednotné smazání výsledku', () => {
  it('odstraní zvolené ID z knihovny, ostatní zachová a oznámí změnu', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
    const removed = 'delete-integration-a';
    const retained = 'delete-integration-b';
    for (const id of [removed, retained]) await saveGeneratedLibraryImage({ id, prompt: '', sourceUrl: 'generated', timestamp: 1 });
    const listener = vi.fn();
    const unsubscribe = subscribeToGeneratedImageDeletion(listener);
    try { await removeGeneratedImageCopies([removed]); } finally { unsubscribe(); }
    expect(await getGeneratedLibraryImageRecord(removed)).toBeUndefined();
    expect(await getGeneratedLibraryImageRecord(retained)).toBeDefined();
    expect(listener).toHaveBeenCalledWith(new Set([removed]));
    expect(isGeneratedImageDeleted(removed)).toBe(true);
  });
});
