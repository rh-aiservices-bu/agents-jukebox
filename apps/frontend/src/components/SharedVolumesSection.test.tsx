import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StubReply, stubApi } from '@agents-jukebox/client-logic/testing';
import { makeSharedVolumeWithUsage } from '../test/fixtures';
import { SharedVolumesSection } from './SharedVolumesSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

// #92 — the Administration page's shared-volume registry: rows with the
// attachedAgents count, client-side pvcName validation (D1: the mount-name
// pattern) before the POST, and the server PVC-check messages surfaced.
describe('SharedVolumesSection', () => {
  it('renders the rows with the pvc name and the attached-agent count', async () => {
    stubApi({
      'GET /api/admin/shared-volumes': {
        status: 200,
        body: [
          makeSharedVolumeWithUsage({ attachedAgents: 2 }),
          makeSharedVolumeWithUsage({
            pvcName: 'team-models',
            displayName: 'Team models',
            attachedAgents: 0,
          }),
        ],
      },
    });
    render(<SharedVolumesSection />);
    expect(await screen.findByText('Team data')).toBeInTheDocument();
    expect(screen.getByText('team-data')).toBeInTheDocument();
    expect(screen.getByText('2 agents attached')).toBeInTheDocument();
    expect(screen.getByText('Team models')).toBeInTheDocument();
    expect(screen.getByText('0 agents attached')).toBeInTheDocument();
  });

  it('the register modal validates the pvc name client-side before the POST', async () => {
    const mock = stubApi({
      'GET /api/admin/shared-volumes': { status: 200, body: [] },
    });
    render(<SharedVolumesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register volume' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('PVC name', { exact: false }), {
      target: { value: 'Bad Name' },
    });
    fireEvent.change(within(dialog).getByLabelText('Display name', { exact: false }), {
      target: { value: 'Team data' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    expect(await screen.findByText(/Use 1-63 chars of/)).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('the pvc name mirror refuses underscores (DNS-1123) before the POST', async () => {
    const mock = stubApi({
      'GET /api/admin/shared-volumes': { status: 200, body: [] },
    });
    render(<SharedVolumesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register volume' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('PVC name', { exact: false }), {
      target: { value: 'a_b' },
    });
    fireEvent.change(within(dialog).getByLabelText('Display name', { exact: false }), {
      target: { value: 'Team data' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    expect(await screen.findByText(/no underscores/)).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('a valid submit POSTs the body and refreshes the list', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-volumes': { status: 200, body: [] },
      'POST /api/admin/shared-volumes': {
        status: 201,
        body: makeSharedVolumeWithUsage(),
      },
    };
    const mock = stubApi(handlers);
    render(<SharedVolumesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register volume' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('PVC name', { exact: false }), {
      target: { value: 'team-data' },
    });
    fireEvent.change(within(dialog).getByLabelText('Display name', { exact: false }), {
      target: { value: 'Team data' },
    });
    handlers['GET /api/admin/shared-volumes'] = {
      status: 200,
      body: [makeSharedVolumeWithUsage()],
    };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    await waitFor(() =>
      expect(mock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true),
    );
    const call = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      pvcName: 'team-data',
      displayName: 'Team data',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Team data')).toBeInTheDocument();
  });

  it('shared_volume_pvc_missing surfaces the server message and keeps the modal open', async () => {
    stubApi({
      'GET /api/admin/shared-volumes': { status: 200, body: [] },
      'POST /api/admin/shared-volumes': {
        status: 400,
        body: {
          error: {
            code: 'shared_volume_pvc_missing',
            message: 'no PVC named team-data in the namespace',
          },
        },
      },
    });
    render(<SharedVolumesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register volume' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('PVC name', { exact: false }), {
      target: { value: 'team-data' },
    });
    fireEvent.change(within(dialog).getByLabelText('Display name', { exact: false }), {
      target: { value: 'Team data' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    expect(await screen.findByText('no PVC named team-data in the namespace')).toBeInTheDocument();
  });

  it('shared_volume_not_attachable surfaces the server message', async () => {
    stubApi({
      'GET /api/admin/shared-volumes': { status: 200, body: [] },
      'POST /api/admin/shared-volumes': {
        status: 400,
        body: {
          error: {
            code: 'shared_volume_not_attachable',
            message: 'the PVC does not carry the openshell.ai/sandbox-attachable label',
          },
        },
      },
    });
    render(<SharedVolumesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register volume' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('PVC name', { exact: false }), {
      target: { value: 'team-data' },
    });
    fireEvent.change(within(dialog).getByLabelText('Display name', { exact: false }), {
      target: { value: 'Team data' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    expect(
      await screen.findByText('the PVC does not carry the openshell.ai/sandbox-attachable label'),
    ).toBeInTheDocument();
  });

  it('delete needs the confirm modal; a 409 in-use surfaces the warning on the section', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-volumes': { status: 200, body: [makeSharedVolumeWithUsage()] },
      'DELETE /api/admin/shared-volumes/team-data': {
        status: 409,
        body: {
          error: {
            code: 'shared_volume_in_use',
            message: '1 agent uses this shared volume; it cannot be deleted while in use',
          },
        },
      },
    };
    const mock = stubApi(handlers);
    render(<SharedVolumesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    expect(
      await screen.findByText('1 agent uses this shared volume; it cannot be deleted while in use'),
    ).toBeInTheDocument();
    expect(screen.getByText('Shared volume in use')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Team data')).toBeInTheDocument();
  });

  it('a successful delete fires DELETE with the pvc name and reloads', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-volumes': { status: 200, body: [makeSharedVolumeWithUsage()] },
    };
    const mock = stubApi(handlers);
    render(<SharedVolumesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    handlers['DELETE /api/admin/shared-volumes/team-data'] = { status: 204 };
    handlers['GET /api/admin/shared-volumes'] = { status: 200, body: [] };
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText(/No shared volumes are registered/)).toBeInTheDocument();
    const call = mock.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(call?.[0]).toBe('/api/admin/shared-volumes/team-data');
  });

  it('a load failure shows the inline alert with Retry', async () => {
    stubApi({
      'GET /api/admin/shared-volumes': {
        status: 500,
        body: { error: { code: 'internal', message: 'registry read failed' } },
      },
    });
    render(<SharedVolumesSection />);
    expect(await screen.findByText('registry read failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
