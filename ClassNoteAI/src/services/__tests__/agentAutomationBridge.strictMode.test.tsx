import { listen } from '@tauri-apps/api/event';
import { renderHook } from '@testing-library/react';
import { StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useAgentAutomationBridge } from '../agentAutomationService';

describe('useAgentAutomationBridge', () => {
  it('leaves only one action listener behind under StrictMode', async () => {
    let active = 0;
    vi.mocked(listen).mockImplementation(async () => {
      active++;
      return () => { active--; };
    });
    const { unmount } = renderHook(() => useAgentAutomationBridge(), { wrapper: StrictMode });
    await vi.waitFor(() => expect(active).toBe(1));
    unmount();
    expect(active).toBe(0);
  });
});
