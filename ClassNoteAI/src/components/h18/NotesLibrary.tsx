import { useEffect, useState } from 'react';
import { storageService } from '../../services/storageService';
import type { Course, Lecture } from '../../types';
import { calendarDate } from '../../utils/calendarDate';
import { courseColor } from './courseColor';
import { loadUserNotes } from './userNotesStore';
import s from './NotesLibrary.module.css';

interface Props {
    courses: Course[];
    onBack: () => void;
    onOpenLecture: (courseId: string, lectureId: string) => void;
}

interface Entry {
    course: Course;
    lecture: Lecture;
    text: string;
}

export default function NotesLibrary({ courses, onBack, onOpenLecture }: Props) {
    const [notes, setNotes] = useState<Entry[] | null>(null);
    const [query, setQuery] = useState('');
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const active = new Map(courses.filter(c => !c.is_deleted).map(c => [c.id, c]));
        setNotes(null);
        setFailed(false);
        void storageService.listLectures().then(lectures => {
            if (cancelled) return;
            const entries: Entry[] = [];
            for (const lecture of lectures) {
                const course = active.get(lecture.course_id);
                if (lecture.is_deleted || !course) continue;
                const text = loadUserNotes(lecture.id).trim();
                if (text) entries.push({ course, lecture, text });
            }
            setNotes(entries.sort((a, b) => b.lecture.date.localeCompare(a.lecture.date)));
        }).catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, [courses]);

    const q = query.trim().toLowerCase();
    const results = notes?.filter(({ course, lecture, text }) =>
        [course.title, lecture.title, text].some(value => value.toLowerCase().includes(q)),
    );
    return (
        <section className={s.page}>
            <button className={s.back} onClick={onBack}>← 首頁</button>
            <h1>知識庫</h1>
            <div className={s.toolbar}>
                <input type="search" aria-label="搜尋課堂筆記" placeholder="搜尋課程、課堂或筆記內容"
                    value={query} onChange={e => setQuery(e.target.value)} />
                {results && <span>{results.length} 則筆記</span>}
            </div>
            {failed ? <p role="alert">無法讀取課堂資料，請稍後再試。</p>
                : !notes ? <p>讀取筆記中…</p>
                : !notes.length ? <p>上課或回顧時，在「筆記」分頁輸入的內容會顯示在這裡。</p>
                : !results?.length ? <p>找不到相符的筆記。</p> : null}
            {results?.map(({ course, lecture, text }) => (
                <button className={s.row} key={lecture.id}
                    onClick={() => onOpenLecture(course.id, lecture.id)}>
                    <span><i style={{ background: courseColor(course.id) }} />
                        {course.title} · {calendarDate(lecture.date).toLocaleDateString()}</span>
                    <strong>{lecture.title}</strong>
                    <span>{text}</span>
                </button>
            ))}
        </section>
    );
}
