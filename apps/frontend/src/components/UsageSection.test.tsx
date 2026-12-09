// #388 — the Administration Usage section: the totals and rows render, the
// proxy hint appears only when an unattributed row exists, the group-by and
// date controls re-fetch, an error shows the backend sentence (no stale
// rows), and the CSV export is client-side.

import { adminUsagePath, defaultUsageRange, type UsageRow } from '@agents-jukebox/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NotificationProvider } from '../contexts/NotificationContext';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import { authenticatedApi, ME_ADMIN, makeUsageResponse, makeUsageRow } from '../test/fixtures';
import { UsageSection, usageCsv } from './UsageSection';

const RANGE = defaultUsageRange();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderSection() {
  render(
    <NotificationProvider>
      <UsageSection />
    </NotificationProvider>,
  );
}

describe('UsageSection (#388)', () => {
  it('renders the totals, the rows and the unattributed proxy hint', async () => {
    const rows: UsageRow[] = [
      makeUsageRow(),
      makeUsageRow({
        key: '',
        model: 'proxy-model',
        source: 'maas-proxy',
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      }),
    ];
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'day' })}`]: {
          status: 200,
          body: makeUsageResponse({ rows }),
        },
      }),
    );
    renderSection();
    expect(await screen.findByText('agent-1')).toBeInTheDocument();
    expect(screen.getByText('MaaS proxy (unattributed)')).toBeInTheDocument();
    expect(screen.getByText(/Input 110/)).toBeInTheDocument();
    expect(screen.getByText(/Total 165/)).toBeInTheDocument();
    expect(screen.getByText(/Turns 2/)).toBeInTheDocument();
  });

  it('changing the grouping re-fetches with the selected groupBy', async () => {
    const mock = stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'day' })}`]: {
          status: 200,
          body: makeUsageResponse(),
        },
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'user' })}`]: {
          status: 200,
          body: makeUsageResponse({ groupBy: 'user' }),
        },
      }),
    );
    renderSection();
    await screen.findByText('agent-1');
    fireEvent.change(screen.getByLabelText('Group usage by'), { target: { value: 'user' } });
    await vi.waitFor(() =>
      expect(mock).toHaveBeenCalledWith(
        adminUsagePath({ ...RANGE, groupBy: 'user' }),
        expect.anything(),
      ),
    );
  });

  it('changing the from date re-fetches with the new range', async () => {
    const nextRange = { ...RANGE, from: '2026-02-20' };
    const mock = stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'day' })}`]: {
          status: 200,
          body: makeUsageResponse(),
        },
        [`GET ${adminUsagePath({ ...nextRange, groupBy: 'day' })}`]: {
          status: 200,
          body: makeUsageResponse({ from: nextRange.from }),
        },
      }),
    );
    renderSection();
    await screen.findByText('agent-1');
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: nextRange.from } });
    await vi.waitFor(() =>
      expect(mock).toHaveBeenCalledWith(
        adminUsagePath({ ...nextRange, groupBy: 'day' }),
        expect.anything(),
      ),
    );
  });

  it('an error renders the backend sentence and no stale rows', async () => {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'day' })}`]: {
          status: 400,
          body: {
            error: {
              code: 'invalid_date_range',
              message: 'from and to must be YYYY-MM-DD dates with from <= to',
            },
          },
        },
      }),
    );
    renderSection();
    expect(await screen.findByText(/from and to must be YYYY-MM-DD dates/)).toBeInTheDocument();
    expect(screen.queryByText('agent-1')).not.toBeInTheDocument();
    expect(screen.queryByText('No usage in this range.')).not.toBeInTheDocument();
  });

  it('an empty range says so and hides the proxy hint', async () => {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'day' })}`]: {
          status: 200,
          body: makeUsageResponse({ rows: [] }),
        },
      }),
    );
    renderSection();
    expect(await screen.findByText('No usage in this range.')).toBeInTheDocument();
    expect(screen.queryByText('MaaS proxy (unattributed)')).not.toBeInTheDocument();
  });

  it('renders one proportional, a11y-hidden bar per row beside the accessible list', async () => {
    const rows: UsageRow[] = [
      makeUsageRow({ key: 'agent-a', model: undefined, totalTokens: 1_000 }),
      makeUsageRow({ key: 'agent-b', model: undefined, totalTokens: 250 }),
    ];
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'day' })}`]: {
          status: 200,
          body: makeUsageResponse({ rows }),
        },
      }),
    );
    renderSection();
    const csv = await screen.findByRole('button', { name: 'Download CSV' });
    await vi.waitFor(() => expect(csv).toBeEnabled());

    const chart = screen.getByTestId('usage-chart');
    expect(chart).toHaveAttribute('aria-hidden', 'true');
    const bars = within(chart).getAllByTestId('usage-chart-bar');
    expect(bars.map((bar) => (bar as HTMLElement).style.width)).toEqual(['100%', '25%']);
    expect(within(chart).getByText('agent-a')).toBeInTheDocument();
    expect(within(chart).getByText('1,000')).toBeInTheDocument();
    expect(within(chart).getByText('250')).toBeInTheDocument();
    // The list below is the accessible rendering of the same two rows.
    expect(screen.getByRole('list', { name: 'Usage' })).toBeInTheDocument();
    expect(screen.getAllByText('agent-a')).toHaveLength(2);
  });

  it('clears the previous rows and disables CSV while a filter change is in flight', async () => {
    const nextRange = { ...RANGE, from: '2026-02-20' };
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    const mock = vi.fn(async (input: unknown) => {
      const path = String(input);
      if (path === adminUsagePath({ ...RANGE, groupBy: 'day' })) {
        return reply(makeUsageResponse());
      }
      if (path === adminUsagePath({ ...nextRange, groupBy: 'day' })) {
        await gate;
        return reply(makeUsageResponse({ from: nextRange.from }));
      }
      throw new Error(`unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', mock);

    renderSection();
    await screen.findByText('agent-1');
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeEnabled();

    fireEvent.change(screen.getByLabelText('From date'), { target: { value: nextRange.from } });

    // The new range's request is in flight: the previous rows are gone, the
    // spinner replaces them and CSV cannot export the old range.
    expect(await screen.findByLabelText('Loading usage')).toBeInTheDocument();
    expect(screen.queryByText('agent-1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeDisabled();

    release?.();
    expect(await screen.findByText('agent-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeEnabled();
  });

  it('neutralizes spreadsheet formula prefixes in the exported cells', () => {
    const csv = usageCsv([
      makeUsageRow({ key: '=cmd', model: undefined }),
      makeUsageRow({ key: '+cmd' }),
      makeUsageRow({ key: '-cmd' }),
      makeUsageRow({ key: '@cmd' }),
      makeUsageRow({ key: '\tcmd' }),
      makeUsageRow({ key: '\rcmd' }),
    ]);
    expect(csv).toContain("2026-03-05,'=cmd,");
    expect(csv).toContain("2026-03-05,'+cmd,model-a");
    expect(csv).toContain("2026-03-05,'-cmd,model-a");
    expect(csv).toContain("2026-03-05,'@cmd,model-a");
    expect(csv).toContain("2026-03-05,'\tcmd,model-a");
    // A leading CR is neutralized too, and the cell is still RFC-4180-quoted.
    expect(csv).toContain('2026-03-05,"\'\rcmd",model-a');
  });

  it('builds the CSV with quoted cells and downloads it client-side', async () => {
    expect(
      usageCsv([makeUsageRow({ key: 'a,b"c', model: undefined, day: undefined }), makeUsageRow()]),
    ).toBe(
      'day,key,model,source,inputTokens,outputTokens,totalTokens,turns\n' +
        ',"a,b""c",,session,10,5,15,1\n' +
        '2026-03-05,agent-1,model-a,session,10,5,15,1\n',
    );

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:usage');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET ${adminUsagePath({ ...RANGE, groupBy: 'day' })}`]: {
          status: 200,
          body: makeUsageResponse(),
        },
      }),
    );
    renderSection();
    const button = await screen.findByRole('button', { name: 'Download CSV' });
    fireEvent.click(button);
    expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    expect(click).toHaveBeenCalledTimes(1);
  });
});
