import { expect, test } from 'vitest';
import { imageModelById, migrateImageModel } from '../constants/imageModels';

test('uložený FLUX 3 přejde na FLUX 3.1', () => {
  const next = migrateImageModel('black-forest-labs/flux-3-image');
  expect(imageModelById(next)?.title).toBe('FLUX 3.1');
  expect(migrateImageModel('google/gemini-3-pro-image')).toBe('google/gemini-3-pro-image');
});
