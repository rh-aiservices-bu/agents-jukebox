import { AGENT_PRESENCE_STATES, type AgentPresenceKind } from '@agents-jukebox/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { isPresenceUnseen } from '../lib/presenceSeen';
import { makePresence } from '../test/fixtures';
import {
  AGENT_PRESENCE_PRESENTATION,
  AgentPresenceLabel,
  PRESENCE_KIND_TEXT,
} from './AgentPresenceLabel';

describe('AgentPresenceLabel', () => {
  it.each(AGENT_PRESENCE_STATES)('renders the expected text for %s', (state) => {
    render(<AgentPresenceLabel presence={makePresence({ state })} />);
    expect(screen.getByText(AGENT_PRESENCE_PRESENTATION[state].text)).toBeInTheDocument();
  });

  it.each(AGENT_PRESENCE_STATES)('maps %s to the expected PF color class', (state) => {
    render(<AgentPresenceLabel presence={makePresence({ state })} />);
    const { color, text } = AGENT_PRESENCE_PRESENTATION[state];
    const label = screen.getByText(text);
    // PF6's grey is the Label's unmodified default — no `pf-m-grey` class
    // exists to assert against (quality review L9, `AgentStatusLabel`).
    if (color !== 'grey') {
      expect(label.closest('.pf-v6-c-label')).toHaveClass(`pf-m-${color}`);
    }
  });

  it('has exactly the five AGENT_PRESENCE_STATES keys', () => {
    expect(Object.keys(AGENT_PRESENCE_PRESENTATION).sort()).toEqual(
      [...AGENT_PRESENCE_STATES].sort(),
    );
  });

  it.each([undefined, null])('renders neutral "—" for %s presence (Unknown)', (presence) => {
    render(<AgentPresenceLabel presence={presence} />);
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.getByLabelText('No live presence')).toBeInTheDocument();
    // No Label chrome at all for the unknown state.
    expect(document.querySelector('.pf-v6-c-label')).toBeNull();
  });

  it('stale presence keeps the state text but drops the color class', () => {
    render(
      <AgentPresenceLabel
        presence={makePresence({ state: 'blocked', stale: true, kind: undefined, msg: undefined })}
      />,
    );
    const label = screen.getByText('Needs you');
    expect(label).toBeInTheDocument();
    expect(label.closest('.pf-v6-c-label')).not.toHaveClass('pf-m-orange');
    expect(screen.getByLabelText('Needs you (stale)')).toBeInTheDocument();
  });

  it('the working icon is a static aria-hidden glyph, not a live Spinner', () => {
    render(<AgentPresenceLabel presence={makePresence({ state: 'working' })} />);
    const label = screen.getByText('Working').closest('.pf-v6-c-label') as HTMLElement;
    const svg = label.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    // No `progressbar` role inside a label (screen-reader rule).
    expect(label.querySelector('[role="progressbar"]')).toBeNull();
  });

  // #203 spec — "blocked with kind/msg shows them": the card chip carries
  // the kind in the title (tooltip) + accessible name; `msg` stays the
  // page banner's and toast's job.
  it.each([undefined, ...(Object.keys(PRESENCE_KIND_TEXT) as AgentPresenceKind[])])(
    'blocked with kind %s carries it in the title and accessible name',
    (kind) => {
      render(
        <AgentPresenceLabel
          presence={makePresence({ state: 'blocked', kind, msg: 'Allow /usr/bin/curl?' })}
        />,
      );
      const text = screen.getByText('Needs you').closest('.pf-v6-c-label') as HTMLElement;
      if (kind === undefined) {
        // Plain blocked chip: no title, no aria override (the content IS
        // the accessible name).
        expect(text).not.toHaveAttribute('title');
        expect(text).not.toHaveAttribute('aria-label');
      } else {
        const expected = `Needs you: ${PRESENCE_KIND_TEXT[kind]}`;
        expect(text).toHaveAttribute('title', expected);
        expect(screen.getByLabelText(expected)).toBeInTheDocument();
      }
      expect(screen.getByText('Needs you')).toBeInTheDocument();
    },
  );

  // #203 spec — "done-unseen vs done-seen markers": unseen Done renders
  // success WITH the marker + accessible name; seen Done renders success
  // without either. Non-done states are never unseen.
  it('done unseen vs seen: only unseen Done carries the marker and aria name', () => {
    const done = makePresence({ state: 'done', kind: undefined, msg: undefined });
    // Unseen (report newer than the last view).
    render(<AgentPresenceLabel presence={done} unseen />);
    expect(screen.getByLabelText('Done, unseen')).toBeInTheDocument();
    expect(screen.getByText('•')).toBeInTheDocument();
    expect(screen.getByText('Done').closest('.pf-v6-c-label')).toHaveClass('pf-m-green');
    // Seen: same presence, no marker; the accessible name is the content
    // itself (no aria-label attribute to strip).
    render(<AgentPresenceLabel presence={done} />);
    const seenLabel = screen.getAllByText('Done').at(-1)?.closest('.pf-v6-c-label') as
      | HTMLElement
      | undefined;
    expect(seenLabel).toBeDefined();
    expect(seenLabel).not.toHaveAttribute('aria-label');
    // Non-done states ignore `unseen`: no marker, no aria override.
    render(<AgentPresenceLabel presence={makePresence({ state: 'idle' })} unseen />);
    const idleLabel = screen.getByText('Idle').closest('.pf-v6-c-label') as HTMLElement;
    expect(idleLabel).not.toHaveAttribute('aria-label');
    expect(idleLabel).not.toHaveAttribute('title');
  });

  // #204 spec — the pulse: a long `working` turn (≥ 5 min) carries PF's
  // token-driven `m-thinking` modifier; a fresh working chip and a stale
  // working chip (grey, untrusted report) stay still. One render per `it`
  // — no getAllByText(.at(-1)) selection against accumulated DOM.
  it('a long working turn pulses (m-thinking)', () => {
    render(
      <AgentPresenceLabel
        presence={makePresence({
          state: 'working',
          kind: undefined,
          msg: undefined,
          lastActivityAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        })}
      />,
    );
    expect(screen.getByText('Working').closest('.pf-v6-c-label')).toHaveClass('pf-v6-m-thinking');
  });

  it('a fresh working turn does not pulse', () => {
    render(
      <AgentPresenceLabel
        presence={makePresence({
          state: 'working',
          kind: undefined,
          msg: undefined,
          lastActivityAt: new Date(Date.now() - 30_000).toISOString(),
        })}
      />,
    );
    expect(screen.getByText('Working').closest('.pf-v6-c-label')).not.toHaveClass(
      'pf-v6-m-thinking',
    );
  });

  it('a stale working turn does not pulse', () => {
    render(
      <AgentPresenceLabel
        presence={makePresence({
          state: 'working',
          kind: undefined,
          msg: undefined,
          lastActivityAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          stale: true,
        })}
      />,
    );
    expect(screen.getByText('Working').closest('.pf-v6-c-label')).not.toHaveClass(
      'pf-v6-m-thinking',
    );
  });

  it('the unseen rule: done newer than the last view, never for other states', () => {
    const done = makePresence({ state: 'done', kind: undefined, msg: undefined });
    // lastActivityAt 2026-11-09T00:00:00Z; seen before it → unseen.
    expect(isPresenceUnseen(done, Date.parse('2026-11-08T00:00:00.000Z'))).toBe(true);
    // seen after it → not unseen.
    expect(isPresenceUnseen(done, Date.parse('2026-11-10T00:00:00.000Z'))).toBe(false);
    // non-done states are never unseen.
    expect(isPresenceUnseen(makePresence(), Date.parse('2020-01-01T00:00:00.000Z'))).toBe(false);
    // absent/null presence is never unseen (AgentCard may pass null).
    expect(isPresenceUnseen(null)).toBe(false);
    expect(isPresenceUnseen(undefined)).toBe(false);
  });
});
