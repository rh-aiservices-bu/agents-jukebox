// #388 — the Administration Usage section: the totals and rows render, the
// proxy hint appears only when an unattributed row exists, the group-by and
// date controls re-fetch, an error shows the backend sentence (no stale
// rows), and the CSV export is client-side.

import { adminUsagePath, defaultUsageRange, type UsageRow } from '@agents-jukebox/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NotificationProvider } from '../contexts/NotificationContext';
import { stubApi } from '../test/api';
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
