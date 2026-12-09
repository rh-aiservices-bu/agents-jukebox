import { describe, expect, it } from 'vitest';
import { BASE, BASENAME, themeAssetUrl } from './paths';

describe('app paths', () => {
  it('serves the app under /next/', () => {
    expect(BASE).toBe('/next/');
    expect(BASENAME).toBe('/next');
  });

  it('prefixes static assets with the base and never an API path', () => {
    expect(themeAssetUrl('themes/index.json')).toBe('/next/themes/index.json');
    expect(themeAssetUrl('/examples/index.json')).toBe('/next/examples/index.json');
    expect(themeAssetUrl('sandbox.html')).toBe('/next/sandbox.html');
    expect(themeAssetUrl('themes/redhat.json')).not.toContain('/next/api/');
  });
});
