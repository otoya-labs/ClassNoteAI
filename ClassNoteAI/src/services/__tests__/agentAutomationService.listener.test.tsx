import { render, waitFor } from '@testing-library/react';
import { listen } from '@tauri-apps/api/event';
import { StrictMode } from 'react';
import { expect, it, vi } from 'vitest';
import { useAgentAutomationBridge } from '../agentAutomationService';

it('keeps exactly one action listener under StrictMode, so one command is one click', async () => {
    const live = new Set<unknown>();
    vi.mocked(listen).mockImplementation((async (_event: string, handler: unknown) => {
        live.add(handler);
        return () => { live.delete(handler); };
    }) as unknown as typeof listen);
    const Bridge = () => { useAgentAutomationBridge(); return null; };
    const view = render(<StrictMode><Bridge /></StrictMode>);
    await waitFor(() => expect(live.size).toBe(1));
    view.unmount();
    expect(live.size).toBe(0);
});
