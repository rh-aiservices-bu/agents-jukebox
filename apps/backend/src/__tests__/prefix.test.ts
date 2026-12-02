// #113 — the `/apps` path vocabulary: the three-signal request check
// (raw, percent-decoded, matched route pattern) and the raw target split
// (the upstream remainder keeps its percent-escapes and its query).
import { describe, expect, it } from 'vitest';

import { APPS_PREFIX, appPath, isAppPath, isAppRequest, upstreamTarget } from '../apps/prefix.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';

describe('apps prefix', () => {
  it('appPath is the trailing-slash href', () => {
    expect(APPS_PREFIX).toBe('/apps');
    expect(appPath(AGENT_ID)).toBe(`/apps/${AGENT_ID}/`);
  });

  it('isAppPath is a raw prefix check', () => {
    expect(isAppPath('/apps')).toBe(true);
    expect(isAppPath('/apps/x')).toBe(true);
    expect(isAppPath('/appsx')).toBe(false);
    expect(isAppPath('/api/agents')).toBe(false);
  });

  it('isAppRequest recognises the encoded raw form and the matched route', () => {
    expect(isAppRequest({ url: `/apps/${AGENT_ID}/x` })).toBe(true);
    expect(isAppRequest({ url: `/%61pps/${AGENT_ID}/x` })).toBe(true);
    // The router matched an app route even though the raw/decoded paths do
    // not look like one (absolute-form request targets).
    expect(
      isAppRequest({ url: `http://console/api/x`, routeOptions: { url: '/apps/:agentId/*' } }),
    ).toBe(true);
    expect(isAppRequest({ url: '/api/agents' })).toBe(false);
  });

  it('upstreamTarget strips the raw prefix and keeps escapes + query', () => {
    expect(upstreamTarget(`/apps/${AGENT_ID}/a/b?x=1&y=%20`)).toEqual({
      rawId: AGENT_ID,
      agentId: AGENT_ID,
      upstreamPath: '/a/b?x=1&y=%20',
    });
    // The encoded id decodes for lookup, stays raw for the prefix.
    expect(upstreamTarget('/apps/%61%30x/x%2Fy')).toEqual({
      rawId: '%61%30x',
      agentId: 'a0x',
      upstreamPath: '/x%2Fy',
    });
    // A bare `/apps/<id>/` forwards `/`.
    expect(upstreamTarget(`/apps/${AGENT_ID}/`)?.upstreamPath).toBe('/');
    // The redirect route's target: no remainder, query preserved.
    expect(upstreamTarget(`/apps/${AGENT_ID}?x=1`)).toEqual({
      rawId: AGENT_ID,
      agentId: AGENT_ID,
      upstreamPath: '/?x=1',
    });
  });

  it('upstreamTarget rejects a non-app target and an undecodable id', () => {
    expect(upstreamTarget('/api/agents')).toBeUndefined();
    expect(upstreamTarget('/apps/')).toBeUndefined();
    expect(upstreamTarget('/apps/%E0%A4%A/x')).toBeUndefined();
  });
});
