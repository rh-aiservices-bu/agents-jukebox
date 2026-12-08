import { describe, expect, it } from 'vitest';
import { agentTabPath, parseAgentTab } from './agentTabs';

describe('agentTabs', () => {
  it('parseAgentTab accepts only the five literals', () => {
    for (const tab of ['terminal', 'chat', 'sharing', 'configuration', 'policy'] as const) {
      expect(parseAgentTab(tab)).toBe(tab);
    }
    for (const value of ['Sharing', 'settings', '', 'constructor']) {
      expect(parseAgentTab(value), value).toBeUndefined();
    }
    expect(parseAgentTab(null)).toBeUndefined();
    expect(parseAgentTab(undefined)).toBeUndefined();
  });

  it('agentTabPath encodes the id and preserves the tab', () => {
    expect(agentTabPath('agent/1', 'sharing')).toBe('/agents/agent%2F1?tab=sharing');
    expect(agentTabPath('abc', 'configuration')).toBe('/agents/abc?tab=configuration');
  });
});
