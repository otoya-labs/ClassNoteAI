import { expect, it, vi } from 'vitest';
import { openDetachedAiTutor } from '../aiTutorWindow';

const { lookup, create, once } = vi.hoisted(() => ({
    lookup: vi.fn(), create: vi.fn(), once: vi.fn(),
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
    WebviewWindow: class {
        static getByLabel = lookup;
        once = once;
        constructor(label: string, options: object) { create(label, options); }
    },
}));

it('creates a separate tutor webview with the lecture and theme when requested directly', async () => {
    lookup.mockResolvedValueOnce(null);
    await openDetachedAiTutor('demo-101', 'dark');
    expect(lookup).toHaveBeenCalledWith('aiTutor-demo-101');
    expect(create).toHaveBeenCalledWith('aiTutor-demo-101', expect.objectContaining({
        url: '/?aiTutorWindow=1&lectureId=demo-101&theme=dark', title: 'AI 助教', resizable: true,
    }));
    expect(once).toHaveBeenCalledWith('tauri://error', expect.any(Function));
});

it('focuses the existing window for the same lecture instead of opening duplicates', async () => {
    const setFocus = vi.fn().mockResolvedValue(undefined);
    lookup.mockResolvedValueOnce({ setFocus });
    await openDetachedAiTutor('demo-202');
    expect(lookup).toHaveBeenCalledWith('aiTutor-demo-202');
    expect(setFocus).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
});
