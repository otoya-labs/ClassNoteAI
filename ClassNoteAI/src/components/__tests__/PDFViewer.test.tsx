/**
 * PDFViewer smoke tests.
 *
 * Coverage targets (from regression-test-checklist.md, Phase 1
 * §PDFViewer):
 *   - Mounts cleanly without pdfData / filePath (empty state, no
 *     pdfjs init, no crash)
 *   - The forwarded ref handle exposes scrollToPage + getCurrentPage
 *
 * Use two landscape slides to exercise page tracking and sizing.
 * PDF.js rendering and browser layout are mocked in jsdom.
 *
 * The auto-follow regression #69 (subtitle page_number drives
 * setCurrentPage) is covered separately by the LectureView integration
 * test (Round 2B), which is where the wiring actually lives.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRef } from 'react';
import { act, render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';

vi.mock('pdfjs-dist', () => ({
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: vi.fn(() => ({
        promise: Promise.resolve({
            numPages: 2,
            getPage: async () => ({
                getViewport: ({ scale }: { scale: number }) => ({
                    width: 768 * scale,
                    height: 576 * scale,
                }),
                render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
            }),
        }),
    })),
}));

let report: (entries: { target: HTMLCanvasElement; intersectionRatio: number; isIntersecting: boolean }[]) => void;
const observed = new Set<Element>();
beforeEach(() => {
    observed.clear();
    vi.stubGlobal('IntersectionObserver', class {
        constructor(callback: typeof report) { report = callback; }
        observe(target: Element) { observed.add(target); }
        disconnect() { observed.clear(); }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(768);
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

import PDFViewer, { PDFViewerHandle } from '../PDFViewer';

describe('PDFViewer (smoke)', () => {
    it('keeps the most visible page across partial visibility updates', async () => {
        const onPageChange = vi.fn();
        const ref = createRef<PDFViewerHandle>();
        const { container } = render(
            <PDFViewer ref={ref} pdfData={new ArrayBuffer(8)} onPageChange={onPageChange} />,
        );
        await screen.findByText('第 1 頁 / 共 2 頁');
        const [first, second] = Array.from(container.querySelectorAll('canvas'));
        // React can paint the page count before its passive effect subscribes.
        await waitFor(() => {
            expect(observed.has(first)).toBe(true);
            expect(observed.has(second)).toBe(true);
        });
        act(() => report([
            { target: first, intersectionRatio: 1, isIntersecting: true },
            { target: second, intersectionRatio: 0.16, isIntersecting: true },
        ]));
        act(() => report([{ target: second, intersectionRatio: 0.4, isIntersecting: true }]));
        expect(ref.current?.getCurrentPage()).toBe(1);
        expect(onPageChange).toHaveBeenCalledExactlyOnceWith(1);
        act(() => report([{ target: first, intersectionRatio: 0.2, isIntersecting: true }]));
        expect(screen.getByText('第 2 頁 / 共 2 頁')).toBeInTheDocument();
        expect(onPageChange).toHaveBeenLastCalledWith(2);
        act(() => report([{ target: second, intersectionRatio: 0, isIntersecting: false }]));
        expect(ref.current?.getCurrentPage()).toBe(1);
    });

    it('can zoom past the viewport and return to fit width', async () => {
        const { container } = render(<PDFViewer pdfData={new ArrayBuffer(8)} />);
        await screen.findByText('第 1 頁 / 共 2 頁');
        const canvas = container.querySelector('canvas')!;
        await waitFor(() => expect(canvas.width).toBe(768));
        fireEvent.click(screen.getByTitle('放大 (Ctrl++)'));
        await waitFor(() => expect(canvas.width).toBe(960));
        expect(canvas.style.maxWidth).toBe('none');
        expect(screen.getByText('125%')).toBeInTheDocument();
        fireEvent.click(screen.getByTitle('適應寬度 (Ctrl+0)'));
        await waitFor(() => expect(canvas.width).toBe(768));
    });

    it('mounts cleanly with no PDF source provided', () => {
        const { container } = render(<PDFViewer />);
        // Empty state — no canvas, no error spam. Just confirms the
        // component rendered without throwing under jsdom.
        expect(container).toBeTruthy();
    });

    it('exposes scrollToPage + getCurrentPage on the forwarded ref', () => {
        const ref = createRef<PDFViewerHandle>();
        render(<PDFViewer ref={ref} />);
        expect(typeof ref.current?.scrollToPage).toBe('function');
        expect(typeof ref.current?.getCurrentPage).toBe('function');
        // Initial page = 1 by component default.
        expect(ref.current?.getCurrentPage()).toBe(1);
    });

    it('scrollToPage on a non-rendered page is a no-op (does not crash)', () => {
        const onPageChange = vi.fn();
        const ref = createRef<PDFViewerHandle>();
        render(<PDFViewer ref={ref} onPageChange={onPageChange} />);
        // No canvases registered → handle should silently do nothing.
        expect(() => ref.current?.scrollToPage(99)).not.toThrow();
        // Without a rendered canvas the page state stays at the default
        // — assert onPageChange was NOT invoked because the implementation
        // gates on canvas existence.
        expect(onPageChange).not.toHaveBeenCalled();
    });
});
