import { lazy, Suspense, useEffect, useState } from 'react';
import { mkdir, readFile, writeFile } from '@tauri-apps/plugin-fs';
import { appDataDir, join } from '@tauri-apps/api/path';
import { authService } from '../../services/authService';
import { selectPDFFile } from '../../services/fileService';
import { ragService } from '../../services/ragService';
import { recordingSessionService } from '../../services/recordingSessionService';
import { storageService } from '../../services/storageService';
import { toastService } from '../../services/toastService';
import type { Lecture } from '../../types';
import s from './H18RecordingPage.module.css';

const PDFViewer = lazy(() => import('../PDFViewer'));

// The picker grants temporary read access. Store the selected bytes under
// a fresh application-owned path so replacement never overwrites a source.
async function storePdf(file: { path: string; data: ArrayBuffer }) {
    const name = file.path.split(/[\\/]/).pop()?.replace(/\.pdf$/i, '') || 'slides';
    const folder = await join(await appDataDir(), 'lecture-pdfs', crypto.randomUUID());
    await mkdir(folder, { recursive: true });
    const path = await join(folder, name + '.pdf');
    await writeFile(path, new Uint8Array(file.data), { createNew: true });
    return path;
}

/** Keep selected bytes for this lecture only. A picker can stay open while
 * the active recording changes, so re-read the row just before saving. */
export function useLecturePdf(
    courseId: string,
    lectureId: string,
    mode: 'recording' | 'review',
    onLinked: (lecture: Lecture) => void,
) {
    const [importing, setImporting] = useState(false);
    const [pickedFile, setPickedFile] = useState<{ lectureId: string; path: string; data: ArrayBuffer }>();
    const pickPdf = async () => {
        if (importing) return;
        const owner = authService.getUserIdSegment();
        setImporting(true);
        try {
            const picked = await selectPDFFile();
            if (!picked || owner !== authService.getUserIdSegment()) return;
            const path = await storePdf(picked);
            const latest = await storageService.getLecture(lectureId);
            const active = recordingSessionService.getState();
            const invalidStatus = mode === 'review'
                ? latest?.status !== 'completed'
                : active.lectureId === lectureId && (active.status === 'stopping' || active.status === 'stopped');
            if (owner !== authService.getUserIdSegment() || !latest || latest.course_id !== courseId
                || latest.is_deleted || invalidStatus) {
                toastService.info('課堂狀態已變更，未連結教材');
                return;
            }
            const updated = { ...latest, pdf_path: path, updated_at: new Date().toISOString() };
            await storageService.saveLecture(updated);
            if (owner !== authService.getUserIdSegment()) return;
            void ragService.indexAttachedPdf(lectureId, path, picked.data).then(result => {
                if (!result.success && owner === authService.getUserIdSegment()) {
                    toastService.warning('PDF 已連結，但 AI 助教無法搜尋教材', '請確認 PDF 包含可選取的文字，並檢查本機嵌入模型。');
                }
            });
            setPickedFile({ ...picked, path, lectureId });
            onLinked(updated);
            toastService.success('已匯入 PDF', '已將教材副本儲存在這部電腦。');
        } catch (err) {
            toastService.error('匯入失敗', (err as Error)?.message || '無法讀取教材');
        } finally {
            setImporting(false);
        }
    };
    return { importing, pickPdf, pickedFile: pickedFile?.lectureId === lectureId ? pickedFile : undefined };
}

export function LecturePdf({ lectureId, path, data }: { lectureId: string; path: string; data?: ArrayBuffer }) {
    const [restored, setRestored] = useState<ArrayBuffer | null>();
    useEffect(() => {
        if (data) return;
        const owner = authService.getUserIdSegment();
        let cancelled = false;
        // A file picker grant can expire after restart. Do not try to
        // open arbitrary URLs from stored lecture metadata.
        void readFile(path).then(bytes => {
            if (cancelled || owner !== authService.getUserIdSegment()) return;
            // Backfill older lecture links that predate attachment indexing.
            void ragService.indexAttachedPdf(lectureId, path, bytes.buffer, true);
            setRestored(bytes.buffer);
        }).catch(() => {
            if (!cancelled) setRestored(null);
        });
        return () => { cancelled = true; };
    }, [lectureId, path, data]);
    const bytes = data ?? restored;
    if (bytes === null) return <div className={s.slideEmpty}>無法讀取原始檔案，請點「更換教材」重新選擇 PDF。</div>;
    const loading = <div className={s.slideEmpty}>正在開啟 PDF…</div>;
    return bytes ? <Suspense fallback={loading}><PDFViewer pdfData={bytes} /></Suspense> : loading;
}
