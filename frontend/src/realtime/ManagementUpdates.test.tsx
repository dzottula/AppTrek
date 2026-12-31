import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EventStreamProvider, useManagementUpdates, useSecretaryUpdates } from './EventStreamProvider';

class TestStream extends EventTarget {
  static streams: TestStream[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();

  constructor() {
    super();
    TestStream.streams.push(this);
  }

  update(projectId: string) {
    this.dispatchEvent(new MessageEvent('management.channel_changed', {
      data: JSON.stringify({ id: 1, type: 'management.channel_changed', project_id: projectId }),
    }));
  }

  secretaryUpdate(projectId: string) {
    this.dispatchEvent(new MessageEvent('secretary.channel_changed', {
      data: JSON.stringify({ id: 2, type: 'secretary.channel_changed', project_id: projectId }),
    }));
  }
}

afterEach(() => {
  cleanup();
  TestStream.streams = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('refreshes management through REST hints after reconnect and filters project changes', () => {
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', TestStream);
  const oldRefresh = vi.fn();
  const nextRefresh = vi.fn();

  function Consumer({ projectId, refresh }: { projectId: string; refresh: () => void }) {
    useManagementUpdates(projectId, refresh);
    return null;
  }

  const page = render(<EventStreamProvider><Consumer projectId="old" refresh={oldRefresh} /></EventStreamProvider>);
  const first = TestStream.streams[0];
  act(() => first.onopen?.());
  expect(oldRefresh).toHaveBeenCalledTimes(1);
  act(() => first.update('new'));
  expect(oldRefresh).toHaveBeenCalledTimes(1);
  act(() => first.update('old'));
  expect(oldRefresh).toHaveBeenCalledTimes(2);
  act(() => first.onerror?.());
  expect(first.close).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(1000));
  const recovered = TestStream.streams[1];
  act(() => recovered.onopen?.());
  expect(oldRefresh).toHaveBeenCalledTimes(3);

  page.rerender(<EventStreamProvider><Consumer projectId="new" refresh={nextRefresh} /></EventStreamProvider>);
  expect(nextRefresh).toHaveBeenCalledTimes(1);
  act(() => recovered.update('old'));
  expect(nextRefresh).toHaveBeenCalledTimes(1);
  act(() => recovered.update('new'));
  expect(nextRefresh).toHaveBeenCalledTimes(2);
  expect(oldRefresh).toHaveBeenCalledTimes(3);
});

it('refreshes the secretary channel on secretary.channel_changed and filters other projects', () => {
  vi.stubGlobal('EventSource', TestStream);
  const refresh = vi.fn();

  function Consumer({ projectId, onRefresh }: { projectId: string; onRefresh: () => void }) {
    useSecretaryUpdates(projectId, onRefresh);
    return null;
  }

  render(<EventStreamProvider><Consumer projectId="p1" onRefresh={refresh} /></EventStreamProvider>);
  const stream = TestStream.streams[0];
  act(() => stream.onopen?.());
  // Reconnect (online) refreshes protected REST state once.
  expect(refresh).toHaveBeenCalledTimes(1);

  act(() => stream.update('p1'));
  expect(refresh).toHaveBeenCalledTimes(1);
  act(() => stream.secretaryUpdate('p2'));
  expect(refresh).toHaveBeenCalledTimes(1);
  act(() => stream.secretaryUpdate('p1'));
  expect(refresh).toHaveBeenCalledTimes(2);
});
