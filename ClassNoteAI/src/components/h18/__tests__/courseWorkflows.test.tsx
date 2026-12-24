import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fetch as http } from '@tauri-apps/plugin-http';
import { extractSyllabus } from '../../../services/llm';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { readFile } from '@tauri-apps/plugin-fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { setMockInvokeResult } from '../../../test/setup';
import { authService } from '../../../services/authService';
import { confirmService } from '../../../services/confirmService';
import { toastService } from '../../../services/toastService';
import { storageService } from '../../../services/storageService';
import { globalSearchService } from '../../../services/globalSearchService';
import type { Course, Lecture } from '../../../types';
import AddCourseDialog from '../AddCourseDialog';
import CourseEditPage from '../CourseEditPage';
import CourseDetailPage from '../CourseDetailPage';
import CourseUrlAgentPanel from '../CourseUrlAgentPanel';
import SearchOverlay from '../SearchOverlay';
import NotesLibrary from '../NotesLibrary';
import { saveUserNotes } from '../userNotesStore';
import { deriveWeekEvents } from '../weekParse';

vi.mock('../../../services/llm', () => ({ extractSyllabus: vi.fn() }));

const stamps = { created_at: '2026-12-14T18:00:00Z', updated_at: '2026-12-14T18:00:00Z' };
const course: Course = {
    ...stamps, id: 'net', user_id: 'student', title: '計算機網路', is_deleted: false,
};
const lecture: Lecture = {
    ...stamps, id: 'lesson', course_id: course.id, title: '路由協定',
    date: '2026-12-14', is_deleted: false, duration: 900, status: 'completed',
};

beforeEach(async () => {
    await authService.setCurrentUser('student');
    setMockInvokeResult('list_courses', [course]);
    setMockInvokeResult('list_lectures', [lecture]);
    setMockInvokeResult('get_course', course);
});

it('submits a Canvas-prefilled course with edited title, keywords and syllabus text', async () => {
    const submit = vi.fn();
    render(<AddCourseDialog isOpen onSubmit={submit} onClose={vi.fn()}
        prefill={{ title: 'CS 101', canvasCourseId: '123' }} />);
    fireEvent.change(screen.getByDisplayValue('CS 101'), { target: { value: '  網路  ' } });
    fireEvent.change(screen.getByPlaceholderText(/把課綱貼在這裡/), { target: { value: '週一 10:00' } });
    const keyword = screen.getByPlaceholderText(/加關鍵字/);
    fireEvent.change(keyword, { target: { value: 'BGP' } });
    fireEvent.keyDown(keyword, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: /建立/ }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('網路', 'BGP', undefined, '週一 10:00', '123', undefined));
});

it('requires a selected PDF in file mode and submits its bytes', async () => {
    const submit = vi.fn();
    const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]);
    vi.mocked(open).mockResolvedValueOnce('D:/fixtures/course.pdf');
    vi.mocked(readFile).mockResolvedValueOnce(bytes);
    render(<AddCourseDialog isOpen onSubmit={submit} onClose={vi.fn()} prefill={{ title: '網路' }} />);
    fireEvent.click(screen.getByText('上傳檔案'));
    const create = screen.getByRole('button', { name: /建立/ });
    expect(create).toBeDisabled();
    fireEvent.click(screen.getByText('點擊選擇檔案'));
    await screen.findByText(/course.pdf/);
    fireEvent.click(create);
    await waitFor(() => expect(submit).toHaveBeenCalledWith('網路', '', bytes.buffer, undefined, undefined, undefined));
});

const courseHtml = () => new Response(
    '<html><head><title>Networks</title></head><body>' +
    '<p>Networks, routing and transport. Instructor: Example. Mondays at 10 am.</p>'.repeat(5) +
    '</body></html>', { headers: { 'Content-Type': 'text/html' } },
);

it('imports public syllabus HTML, then requires a new result after switching sources', async () => {
    vi.mocked(http).mockResolvedValueOnce(courseHtml());
    vi.mocked(extractSyllabus).mockResolvedValueOnce({ topic: '網路概論' });
    const submit = vi.fn();
    render(<AddCourseDialog isOpen onSubmit={submit} onClose={vi.fn()} />);
    fireEvent.click(screen.getByText('從網址'));
    fireEvent.change(screen.getByPlaceholderText(/prof\.example\.edu/), { target: { value: 'https://example.test/net' } });
    fireEvent.click(screen.getByText('✦ 解析'));
    await screen.findByDisplayValue('網路概論');
    expect(extractSyllabus).toHaveBeenCalledWith('Networks', expect.stringContaining('routing and transport'));
    const create = screen.getByRole('button', { name: '✦ 建立' });
    fireEvent.click(create);
    await waitFor(() => expect(submit).toHaveBeenCalledWith('網路概論', '網路概論', undefined, undefined, undefined,
        expect.objectContaining({ rootUrl: 'https://example.test/net', syllabus: { topic: '網路概論' } })));
    fireEvent.click(screen.getByText('貼文字'));
    fireEvent.click(screen.getByText('從網址'));
    expect(create).toBeDisabled();
});

it('ignores AI output after cancelling a URL import', async () => {
    vi.mocked(http).mockResolvedValueOnce(courseHtml());
    let finish!: (value: { topic: string }) => void;
    vi.mocked(extractSyllabus).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const result = vi.fn();
    render(<CourseUrlAgentPanel onClear={vi.fn()} onResult={result} />);
    fireEvent.change(screen.getByPlaceholderText(/prof\.example\.edu/), { target: { value: 'https://example.test/net' } });
    fireEvent.click(screen.getByText('✦ 解析'));
    await waitFor(() => expect(extractSyllabus).toHaveBeenCalled());
    fireEvent.click(screen.getByText('取消'));
    await act(async () => { finish({ topic: 'stale' }); });
    expect(result).not.toHaveBeenCalled();
});

it('edits the course, validates dates and saves both boundary meetings in the local timezone', async () => {
    const back = vi.fn();
    const { container } = render(<CourseEditPage courseId={course.id} onBack={back} />);
    const time = await screen.findByPlaceholderText(/週一、週三 14:00/);
    fireEvent.change(time, { target: { value: '週一、週三 14:00-15:50' } });
    const [start, end] = container.querySelectorAll('input[type=date]');
    fireEvent.change(start, { target: { value: '2026-12-14' } });
    fireEvent.change(end, { target: { value: '2026-12-13' } });
    const save = screen.getByRole('button', { name: '✓ 儲存' });
    fireEvent.click(save);
    expect(screen.getByText(/結束日期不可早於開始日期/)).toBeInTheDocument();
    expect(back).not.toHaveBeenCalled();
    fireEvent.change(end, { target: { value: '2026-12-16' } });
    fireEvent.click(screen.getByRole('button', { name: /依日期自動產生/ }));
    fireEvent.change(screen.getByPlaceholderText(/canvas\.example\.edu/), { target: { value: 'https://example.test/course.atom' } });
    fireEvent.click(save);
    await waitFor(() => expect(back).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith('save_course', {
        userId: 'student', course: expect.objectContaining({
            id: 'net', syllabus_info: expect.objectContaining({
                schedule: ['(12/14)', '(12/16)'], canvas_announcements_rss: 'https://example.test/course.atom',
            }),
        }),
    });
});

it('validates generated dates, previews the change and never drops a syllabus topic', async () => {
    const schedule = ['(09/01) SQL', 'JOIN'];
    setMockInvokeResult('get_course', { ...course, syllabus_info: {
        start_date: '2026-12-01', end_date: '2026-12-15', time: '14:00-15:50', schedule,
    } });
    const { container } = render(<CourseEditPage courseId={course.id} onBack={vi.fn()} />);
    const generate = await screen.findByRole('button', { name: /依日期自動產生/ });
    const time = screen.getByDisplayValue('14:00-15:50');
    const end = container.querySelectorAll('input[type=date]')[1];
    fireEvent.click(generate);
    expect(screen.getByRole('status')).toHaveTextContent('請在上課時間填寫星期');
    fireEvent.change(time, { target: { value: '週二 14:00-15:50' } });
    fireEvent.change(end, { target: { value: '2026-11-30' } });
    fireEvent.click(generate);
    expect(screen.getByRole('status')).toHaveTextContent('結束日期不可早於開始日期');
    fireEvent.change(end, { target: { value: '2026-12-02' } });
    fireEvent.click(generate);
    expect(screen.getByRole('status')).toHaveTextContent('日期只夠排 1 堂');
    expect(screen.getByDisplayValue('JOIN')).toBeInTheDocument();
    fireEvent.change(end, { target: { value: '2026-12-15' } });
    fireEvent.click(generate);
    expect(confirmService.current()?.message).toContain('(12/01) SQL\n(12/08) JOIN');
    await act(async () => { confirmService.dismiss(); });
    expect(screen.getByDisplayValue('(09/01) SQL')).toBeInTheDocument();
    fireEvent.click(generate);
    await act(async () => { confirmService.accept(); });
    expect(screen.getByDisplayValue('(12/01) SQL')).toBeInTheDocument();
    expect(screen.getByDisplayValue('(12/08) JOIN')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('已排入 3 堂課');
});

it('preserves changes before and during AI updates and focuses the first missing field', async () => {
    const stored = { ...course, syllabus_info: { location: 'R1', time: '週二 10:00-11:00' } };
    setMockInvokeResult('get_course', stored);
    const back = vi.fn();
    render(<CourseEditPage courseId={course.id} onBack={back} />);
    fireEvent.change(await screen.findByDisplayValue('R1'), { target: { value: 'R2' } });
    const refresh = async (status: string, extra = {}) => {
        setMockInvokeResult('get_course', {
            ...stored, syllabus_info: { ...stored.syllabus_info, _classnote_status: status, ...extra },
        });
        await act(async () => { window.dispatchEvent(new CustomEvent('classnote-course-updated',
            { detail: { courseId: course.id } })); });
    };
    const regen = vi.spyOn(storageService, 'retryCourseSyllabusGeneration').mockResolvedValueOnce();
    fireEvent.click(screen.getByRole('button', { name: /重新生成/ }));
    expect(regen).toHaveBeenCalledWith(course.id);
    regen.mockRestore();
    await refresh('generating');
    expect(screen.getByDisplayValue('R2')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('R2'), { target: { value: 'R3' } });
    await refresh('ready', { overview: '資料結構', location: 'R4' });
    expect(screen.getByDisplayValue('R3')).toBeInTheDocument();
    expect(screen.getByDisplayValue('資料結構')).toBeInTheDocument();
    fireEvent.click(screen.getByText('好，我來填'));
    const topic = screen.getByRole('textbox', { name: '課程主題' });
    expect(topic).toHaveFocus();
    fireEvent.change(topic, { target: { value: '二元樹' } });
    fireEvent.click(screen.getByRole('button', { name: '✓ 儲存' }));
    await waitFor(() => expect(back).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith('save_course', expect.objectContaining({
        course: expect.objectContaining({
            syllabus_info: expect.objectContaining({ topic: '二元樹', location: 'R3', overview: '資料結構' }),
        }),
    }));
});

it('reports a failed attempt to create a missed lecture without opening an empty review', async () => {
    setMockInvokeResult('get_course', {
        ...course, syllabus_info: { start_date: '2001-01-01', schedule: ['(01/01) SQL'] },
    });
    setMockInvokeResult('list_lectures_by_course', []);
    const select = vi.fn();
    const save = vi.spyOn(storageService, 'saveLecture').mockRejectedValueOnce(new Error('disk full'));
    const notify = vi.spyOn(toastService, 'error');
    render(<CourseDetailPage courseId={course.id} onBack={vi.fn()} onCreateLecture={vi.fn()}
        onSelectLecture={select} onEditCourse={vi.fn()} />);
    fireEvent.click(await screen.findByTitle('建立課堂紀錄，連結 PDF 或補寫筆記'));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('無法建立過去的課堂', expect.stringContaining('重試')));
    expect(select).not.toHaveBeenCalled();
    save.mockRestore();
    notify.mockRestore();
});

it('uses newly pasted text without reusing an older locked description or PDF', async () => {
    setMockInvokeResult('get_course', {
        ...course, syllabus_info: { _classnote_raw_description: 'old text', _classnote_source: 'pdf+description' },
    });
    setMockInvokeResult('get_app_data_dir', '/fixtures');
    vi.mocked(extractSyllabus).mockResolvedValueOnce({ topic: '新課綱' });
    render(<CourseEditPage courseId={course.id} onBack={vi.fn()} />);
    const input = await screen.findByPlaceholderText(/貼新的課綱/);
    fireEvent.change(input, { target: { value: '新學期課程單元' } });
    fireEvent.click(screen.getByText('✦ 套用新文字'));
    await waitFor(() => expect(extractSyllabus).toHaveBeenCalledWith('計算機網路', '新學期課程單元', expect.anything()));
    expect(invoke).not.toHaveBeenCalledWith('read_binary_file', expect.anything());
});

it('refreshes the open course when background syllabus generation finishes, without a second save', async () => {
    setMockInvokeResult('get_course', { ...course, syllabus_info: { _classnote_status: 'generating' } });
    setMockInvokeResult('list_lectures_by_course', []);
    render(<CourseDetailPage courseId={course.id} onBack={vi.fn()} onCreateLecture={vi.fn()}
        onSelectLecture={vi.fn()} onEditCourse={vi.fn()} />);
    await screen.findByText('完整課綱 · 整理中…');
    expect(screen.queryByText('時間未設定')).toBeNull();
    const finished = {
        ...course, syllabus_info: {
            time: 'Mon 10:00-11:00', schedule: ['Primary keys', 'Foreign keys', 'Chapter 4/5'],
        },
    };
    setMockInvokeResult('get_course', finished);
    await act(async () => { await storageService.saveCourse({ ...finished, id: 'other' }); });
    expect(screen.getByText('完整課綱 · 整理中…')).toBeInTheDocument();
    await act(async () => { await storageService.saveCourse(finished); });
    await screen.findByText('完整課綱 · 3 項');
    expect(screen.getByText('Mon 10:00-11:00')).toBeInTheDocument();
    expect(screen.getByText('Primary keys')).toBeInTheDocument();
    expect(screen.getByText('Foreign keys')).toBeInTheDocument();
    expect(screen.getAllByText('日期未定')).toHaveLength(3);
    expect(screen.queryByText(/已過未錄/)).toBeNull();
});

it('routes the course calendar and RSS settings to their respective editors', async () => {
    setMockInvokeResult('list_lectures_by_course', [lecture]);
    const edit = vi.fn();
    const navigate = vi.fn();
    window.addEventListener('classnote-h18-nav-request', navigate, { once: true });
    render(<CourseDetailPage courseId={course.id} onBack={vi.fn()} onCreateLecture={vi.fn()}
        onSelectLecture={vi.fn()} onEditCourse={edit} />);
    fireEvent.click(await screen.findByRole('button', { name: /行事曆 \(全域\)/ }));
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
        detail: { target: { kind: 'profile', tab: 'integrations' } },
    }));
    fireEvent.click(screen.getByRole('button', { name: /課程公告 RSS/ }));
    expect(edit).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/lectures|per-course/)).toBeNull();
});

it('opens failed and unfinished saves from the course list without reporting them as completed', async () => {
    setMockInvokeResult('list_lectures_by_course', [
        { ...lecture, status: 'failed' },
        { ...lecture, id: 'another', title: '位址分配', status: 'stopping' },
    ]);
    const select = vi.fn();
    render(<CourseDetailPage courseId={course.id} onBack={vi.fn()} onCreateLecture={vi.fn()}
        onSelectLecture={select} onEditCourse={vi.fn()} />);
    expect(await screen.findByText('待確認儲存 · 2')).toBeInTheDocument();
    expect(screen.getByText(/0 已完成/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /路由協定.*儲存失敗/ }));
    fireEvent.click(screen.getByRole('button', { name: /位址分配.*尚未完成/ }));
    expect(select.mock.calls).toEqual([['lesson'], ['another']]);
});

it('shows only the meetings that fall inside a partial semester week', () => {
    const events = deriveWeekEvents([{
        ...course, syllabus_info: {
            time: 'Mon Wed Fri 09:00-10:30', start_date: '2026-12-16', end_date: '2026-12-16',
        },
    }], { weekStart: new Date(2026, 11, 14), weekEnd: new Date(2026, 11, 20, 23, 59) });
    expect(events).toEqual([expect.objectContaining({ weekday: 3, startHour: 9, durationH: 1.5 })]);
});

it('lists nonblank typed notes from active courses and reopens their parent lectures', async () => {
    const openLecture = vi.fn();
    setMockInvokeResult('list_lectures', [
        lecture, { ...lecture, id: 'removed', is_deleted: true }, { ...lecture, id: 'empty' },
        { ...lecture, id: 'orphan', course_id: 'trash' },
    ]);
    saveUserNotes('lesson', '交換器的轉送表');
    saveUserNotes('removed', 'deleted lecture');
    saveUserNotes('orphan', 'deleted course');
    saveUserNotes('empty', '  ');
    render(<NotesLibrary courses={[course, { ...course, id: 'trash', is_deleted: true }]}
        onBack={vi.fn()} onOpenLecture={openLecture} />);
    await screen.findByText('1 則筆記');
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: 'other' } });
    expect(screen.getByText('找不到相符的筆記。')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '轉送' } });
    fireEvent.click(screen.getByText('交換器的轉送表'));
    expect(openLecture).toHaveBeenCalledWith('net', 'lesson');
});

it('opens the matching lecture from the keyboard search overlay', async () => {
    const action = vi.fn();
    saveUserNotes('lesson', '分散式路由演算法');
    render(<SearchOverlay open onClose={vi.fn()} onAction={action} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '演算法' } });
    await screen.findByText('路由協定');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(action).toHaveBeenCalledWith({ kind: 'open-lecture', courseId: 'net', lectureId: 'lesson' });
});

it('updates global search after note edits, lecture changes, deletion and account switching', async () => {
    const search = (q: string) => globalSearchService.search(q);
    expect(await search('封包')).toHaveLength(0);
    saveUserNotes('lesson', '路由器負責封包轉送');
    expect(await search('封包')).toEqual([expect.objectContaining({ lectureId: 'lesson', sub: expect.stringContaining('12/14') })]);
    saveUserNotes('lesson', 'Route redistribution');
    expect(await search('封包')).toHaveLength(0);
    expect(await search('redistribution')).toHaveLength(1);
    await authService.setCurrentUser('other');
    expect(await search('redistribution')).toHaveLength(0);
    const renamed = { ...lecture, title: 'Spanning tree' };
    setMockInvokeResult('list_lectures', [renamed]);
    await storageService.saveLecture(renamed);
    expect(await search('spanning')).toHaveLength(1);
    setMockInvokeResult('list_lectures', []);
    await storageService.deleteLecture(lecture.id);
    expect(await search('spanning')).toHaveLength(0);
});
