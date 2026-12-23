//! Phase 7 Sprint 0 task S0.4 — reusable in-memory SQLite test harness
//! for the `storage::database` module.
//!
//! Existing tests inside `database.rs` use `tempfile::TempDir` to spin up
//! a real on-disk DB. That works but it (a) hits the filesystem on every
//! run and (b) lives inside `database.rs` so it can't be reused from
//! sibling modules. Sprint 3 needs a fast, file-system-free harness for
//! cascade delete / restore / hard_delete TDD, so this module exposes:
//!
//! * `make_test_db()` — open an in-memory SQLite DB with the production
//!   migration applied. Same `init_tables` path as `Database::new`.
//! * `seed_minimal(&db)` — insert one course + one lecture under the
//!   auto-created `default_user`, enough for smoke tests / starting
//!   point for cascade-delete fixtures.
//!
//! Both helpers are `#[cfg(test)]` only — the `mod database_test` line
//! in `storage::mod` is itself `#[cfg(test)]` so none of this ships in
//! release binaries.
//!
//! The `#[cfg(test)]` constructor `Database::open_in_memory()` and the
//! `Database::conn()` accessor (also `#[cfg(test)]`) are the only two
//! production-file additions. Both are minimal and test-gated.

#![cfg(test)]

use super::database::Database;
use chrono::Utc;
use rusqlite::Result as SqlResult;

/// Open a fresh in-memory SQLite DB with the full production schema
/// (every `init_tables` migration step executed against an empty DB).
///
/// Returns the owned `Database` directly — there is no temp dir to
/// keep alive because nothing touches the filesystem.
pub fn make_test_db() -> Database {
    Database::open_in_memory().expect("failed to open in-memory test DB")
}

/// Insert the smallest possible fixture for higher-level tests:
///
/// * `default_user` is already created by `init_tables` (INSERT OR
///   IGNORE during migration), so we don't insert a user row here —
///   re-inserting is a no-op anyway.
/// * one course `c1` owned by `default_user`.
/// * one lecture `l1` under `c1` with status `completed`.
///
/// Idempotent: uses `INSERT OR IGNORE` so calling twice on the same
/// DB is safe (helpful when a future fixture stacks on top of this).
pub fn seed_minimal(db: &Database) {
    seed_minimal_inner(db).expect("seed_minimal failed");
}

fn seed_minimal_inner(db: &Database) -> SqlResult<()> {
    let conn = db.conn();
    let now = Utc::now().to_rfc3339();

    // Spec calls this a "default user" with display_name='Test User',
    // but the actual `local_users` schema is (username, created_at,
    // sync_status) — there is no display_name column. The migration
    // already inserted ('default_user', _, 'synced'); we keep that
    // and rely on it being present rather than fight the schema.
    // INSERT OR IGNORE is defensive in case a future migration
    // changes that default.
    conn.execute(
        "INSERT OR IGNORE INTO local_users (username, created_at, sync_status) \
         VALUES ('default_user', ?1, 'synced')",
        rusqlite::params![now],
    )?;

    // courses columns (post-migration):
    //   id, title, description, keywords, syllabus_info, user_id,
    //   is_deleted, canvas_course_id, created_at, updated_at
    // The `name` field referenced in the S0.4 spec is `title` in the
    // actual schema — we use `title='Test Course'`.
    conn.execute(
        "INSERT OR IGNORE INTO courses \
         (id, title, description, keywords, user_id, is_deleted, created_at, updated_at) \
         VALUES ('c1', 'Test Course', NULL, NULL, 'default_user', 0, ?1, ?1)",
        rusqlite::params![now],
    )?;

    // lectures columns: id, course_id, title, date, duration,
    //   pdf_path, audio_path, video_path, status, created_at,
    //   updated_at, is_deleted. Same `name`→`title` mapping.
    conn.execute(
        "INSERT OR IGNORE INTO lectures \
         (id, course_id, title, date, duration, pdf_path, audio_path, video_path, \
          status, created_at, updated_at, is_deleted) \
         VALUES ('l1', 'c1', 'Test Lec', ?1, 0, NULL, NULL, NULL, 'completed', ?1, ?1, 0)",
        rusqlite::params![now],
    )?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn make_test_db_can_open_in_memory() {
        // Compilation + a non-panicking call is the contract here.
        // If init_tables ever regresses against a virgin DB this test
        // catches it before any other suite even runs.
        let _db = make_test_db();
    }

    #[test]
    fn seed_minimal_inserts_one_lecture() {
        let db = make_test_db();
        seed_minimal(&db);

        let count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM lectures", [], |row| row.get(0))
            .expect("COUNT(*) FROM lectures should succeed");
        assert_eq!(
            count, 1,
            "seed_minimal should leave exactly one lecture row"
        );

        // Sanity-check the joined shape so future cascade-delete tests
        // can rely on the FK chain being intact.
        let course_id: String = db
            .conn()
            .query_row(
                "SELECT course_id FROM lectures WHERE id = 'l1'",
                [],
                |row| row.get(0),
            )
            .expect("lecture l1 should exist");
        assert_eq!(course_id, "c1");
    }

    /// Re-seeding the same DB shouldn't blow up — the cascade-delete
    /// suite will sometimes restore data and re-seed in the same test.
    #[test]
    fn seed_minimal_is_idempotent() {
        let db = make_test_db();
        seed_minimal(&db);
        seed_minimal(&db);
        let count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM lectures", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    // ============================================================
    // Phase 7 S3.f-RS — cascade delete + restore + hard delete +
    // schema migration. The new column set (cascade_deleted_with,
    // deleted_at, started_at_ms, summary_status, …) plus the trash-bin
    // semantics live here. Tests exercise the public `Database` methods
    // so they cover the same code path the Tauri commands invoke.
    // ============================================================

    /// Helper: insert a second lecture under the existing seed course.
    /// Useful for fixtures where we need to distinguish individually-
    /// trashed lectures from cascade-trashed ones.
    fn insert_lecture(db: &Database, lecture_id: &str, course_id: &str) {
        let now = Utc::now().to_rfc3339();
        db.conn()
            .execute(
                "INSERT INTO lectures (id, course_id, title, date, duration, pdf_path, audio_path, \
                 video_path, status, created_at, updated_at, is_deleted) \
                 VALUES (?1, ?2, ?3, ?1, 0, NULL, NULL, NULL, 'completed', ?1, ?1, 0)",
                rusqlite::params![lecture_id, course_id, "Extra Lec"],
            )
            .expect("insert_lecture failed");
        // Set timestamps explicitly via UPDATE because we re-used ?1 as
        // a sentinel — repair the date/created/updated to match `now`.
        db.conn()
            .execute(
                "UPDATE lectures SET date = ?2, created_at = ?2, updated_at = ?2 WHERE id = ?1",
                rusqlite::params![lecture_id, now],
            )
            .unwrap();
    }

    fn lecture_is_deleted(db: &Database, id: &str) -> i64 {
        db.conn()
            .query_row(
                "SELECT is_deleted FROM lectures WHERE id = ?1",
                rusqlite::params![id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
    }

    fn lecture_cascade_marker(db: &Database, id: &str) -> Option<String> {
        db.conn()
            .query_row(
                "SELECT cascade_deleted_with FROM lectures WHERE id = ?1",
                rusqlite::params![id],
                |r| r.get::<_, Option<String>>(0),
            )
            .unwrap()
    }

    /// S3.f-RS-2 schema-migration smoke test: every Phase 7 column
    /// should exist on the empty in-memory DB after `init_tables`. If
    /// `run_v8_migration` regresses (forgets a column, or guards
    /// incorrectly so the ALTER never runs) this test detects it
    /// before any cascade-delete logic is exercised.
    #[test]
    fn migration_v8_adds_phase7_columns() {
        let db = make_test_db();

        // lectures
        let lec_cols: Vec<String> = db
            .conn()
            .prepare("PRAGMA table_info(lectures)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        for col in [
            "started_at_ms",
            "summary_status",
            "summary_provider",
            "import_source",
            "cascade_deleted_with",
            "deleted_at",
        ] {
            assert!(
                lec_cols.iter().any(|c| c == col),
                "lectures missing column {col}"
            );
        }

        // notes
        let note_cols: Vec<String> = db
            .conn()
            .prepare("PRAGMA table_info(notes)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        for col in ["summary", "status", "provider"] {
            assert!(
                note_cols.iter().any(|c| c == col),
                "notes missing column {col}"
            );
        }

        // settings
        let set_cols: Vec<String> = db
            .conn()
            .prepare("PRAGMA table_info(settings)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        assert!(
            set_cols.iter().any(|c| c == "user_id"),
            "settings missing user_id"
        );

        // courses (Phase 7 added deleted_at for the trash-bin sweep)
        let course_cols: Vec<String> = db
            .conn()
            .prepare("PRAGMA table_info(courses)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        assert!(
            course_cols.iter().any(|c| c == "deleted_at"),
            "courses missing deleted_at"
        );
    }

    /// Idempotency: running `init_tables` twice (which is what every
    /// new `Connection::open` does in production) must not blow up on
    /// duplicate ALTER TABLE.
    #[test]
    fn migration_v8_is_idempotent() {
        let db = make_test_db();
        // The init_tables runs are guarded; explicit re-call to stress
        // the column-exists detection.
        db.init_tables().expect("first re-init");
        db.init_tables().expect("second re-init");
    }

    /// S3.f-RS-3 cascade delete: deleting a course with two lectures
    /// soft-deletes both lectures, stamps cascade_deleted_with, and
    /// stamps deleted_at on every row. Exercises the transaction
    /// boundary in `delete_course`.
    #[test]
    fn delete_course_cascades_lectures() {
        let db = make_test_db();
        seed_minimal(&db);
        insert_lecture(&db, "l2", "c1");

        db.delete_course("c1").expect("delete_course");

        // Both lectures soft-deleted.
        assert_eq!(lecture_is_deleted(&db, "l1"), 1);
        assert_eq!(lecture_is_deleted(&db, "l2"), 1);

        // Both lectures marked with the cascade source.
        assert_eq!(lecture_cascade_marker(&db, "l1").as_deref(), Some("c1"));
        assert_eq!(lecture_cascade_marker(&db, "l2").as_deref(), Some("c1"));

        // Course itself is soft-deleted with deleted_at populated.
        let (course_deleted, course_deleted_at): (i64, Option<i64>) = db
            .conn()
            .query_row(
                "SELECT is_deleted, deleted_at FROM courses WHERE id = 'c1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(course_deleted, 1);
        assert!(course_deleted_at.is_some(), "course.deleted_at should be set");
    }

    /// Cascade should NOT touch lectures that were already individually
    /// trashed BEFORE the course delete — that's the whole point of the
    /// `cascade_deleted_with` marker. Without this guard, a later
    /// `restore_course` would silently revive a lecture the user had
    /// already discarded.
    #[test]
    fn delete_course_skips_already_deleted_lectures() {
        let db = make_test_db();
        seed_minimal(&db);
        insert_lecture(&db, "l2", "c1");

        // Individually delete l1 first (no cascade marker).
        db.delete_lecture("l1").unwrap();
        assert_eq!(lecture_cascade_marker(&db, "l1"), None);

        // Now cascade-delete the course.
        db.delete_course("c1").unwrap();

        // l1 stays without the cascade marker (its trashing pre-dated
        // the course delete).
        assert_eq!(lecture_cascade_marker(&db, "l1"), None);
        // l2 picked up the cascade marker.
        assert_eq!(lecture_cascade_marker(&db, "l2").as_deref(), Some("c1"));
    }

    /// S3.f-RS-3: restoring a lecture whose course is alive must
    /// succeed and clear is_deleted / deleted_at / cascade marker.
    #[test]
    fn restore_lecture_when_course_alive_succeeds() {
        let db = make_test_db();
        seed_minimal(&db);

        db.delete_lecture("l1").unwrap();
        assert_eq!(lecture_is_deleted(&db, "l1"), 1);

        db.restore_lecture("l1").expect("restore_lecture");

        assert_eq!(lecture_is_deleted(&db, "l1"), 0);
        let deleted_at: Option<i64> = db
            .conn()
            .query_row(
                "SELECT deleted_at FROM lectures WHERE id = 'l1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(deleted_at.is_none(), "deleted_at should clear on restore");
    }

    /// S3.f-RS-3: restoring a lecture whose parent course is itself
    /// trashed must error. Without this guard the restored lecture
    /// would be invisible (joined queries filter out lectures whose
    /// course is_deleted=1) and the user would get a "where did my
    /// lecture go" silent failure.
    #[test]
    fn restore_lecture_when_course_dead_returns_error() {
        let db = make_test_db();
        seed_minimal(&db);

        db.delete_course("c1").unwrap(); // cascades to l1
        let result = db.restore_lecture("l1");

        assert!(result.is_err(), "should refuse to restore orphaned lecture");
        let msg = format!("{}", result.unwrap_err());
        assert!(
            msg.contains("仍在垃圾桶") || msg.to_lowercase().contains("constraint"),
            "error should mention parent course; got: {msg}"
        );
        // l1 should still be soft-deleted.
        assert_eq!(lecture_is_deleted(&db, "l1"), 1);
    }

    /// S3.f-RS-3: `restore_course` reverse-cascade brings back ONLY
    /// lectures that were cascade-deleted with this course, not
    /// previously-individually-deleted siblings.
    #[test]
    fn restore_course_brings_back_cascaded_lectures_only() {
        let db = make_test_db();
        seed_minimal(&db);
        insert_lecture(&db, "l2", "c1");

        // Trash l1 individually first.
        db.delete_lecture("l1").unwrap();
        // Now cascade-delete the course (only l2 picks up marker).
        db.delete_course("c1").unwrap();

        let restored = db.restore_course("c1").expect("restore_course");
        // Exactly one lecture (l2) should have been resurrected.
        assert_eq!(restored, 1);

        // l2 alive, l1 still trashed.
        assert_eq!(lecture_is_deleted(&db, "l2"), 0);
        assert_eq!(lecture_is_deleted(&db, "l1"), 1);
        // Marker cleared on l2.
        assert_eq!(lecture_cascade_marker(&db, "l2"), None);
    }

    /// S3.f-RS-3 + §9.5 W3: rows older than `days` get hard-deleted;
    /// fresher rows survive. Uses raw SQL to backdate `deleted_at`
    /// because we can't time-travel the test wall clock.
    #[test]
    fn hard_delete_trashed_older_than_30_days() {
        let db = make_test_db();
        seed_minimal(&db);
        insert_lecture(&db, "l2", "c1");

        let now_ms: i64 = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let day_ms: i64 = 86_400_000;

        // l1 deleted 31 days ago — should be purged.
        db.conn()
            .execute(
                "UPDATE lectures SET is_deleted = 1, deleted_at = ?1 WHERE id = 'l1'",
                rusqlite::params![now_ms - 31 * day_ms],
            )
            .unwrap();
        // l2 deleted 5 days ago — should survive.
        db.conn()
            .execute(
                "UPDATE lectures SET is_deleted = 1, deleted_at = ?1 WHERE id = 'l2'",
                rusqlite::params![now_ms - 5 * day_ms],
            )
            .unwrap();

        let purged = db.hard_delete_trashed_older_than(30, "default_user").expect("hard_delete");

        assert_eq!(purged, vec!["l1".to_string()]);

        // l1 physically gone, l2 still there.
        let still_have_l1: bool = db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lectures WHERE id = 'l1')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!still_have_l1, "l1 should have been physically deleted");
        let still_have_l2: bool = db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lectures WHERE id = 'l2')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(still_have_l2, "l2 (5 days) should survive");
    }

    /// `hard_delete_trashed_older_than` should be safe to call on an
    /// empty trash — App.tsx invokes it on every boot, including the
    /// first launch.
    #[test]
    fn hard_delete_trashed_older_than_empty_trash_is_noop() {
        let db = make_test_db();
        seed_minimal(&db);
        let purged = db.hard_delete_trashed_older_than(30, "default_user").unwrap();
        assert!(purged.is_empty());
    }

    /// cp75.6: hard_delete must NOT touch other users' trash. User A's
    /// expired lecture survives a sweep run as user B.
    #[test]
    fn hard_delete_trashed_older_than_skips_other_user() {
        let db = make_test_db();
        let now = chrono::Utc::now().to_rfc3339();

        // Two users, each with one course + one trashed lecture > 30 days old.
        db.conn().execute(
            "INSERT INTO local_users (username, created_at, sync_status) \
             VALUES ('alice', ?1, 'synced'), ('bob', ?1, 'synced')",
            rusqlite::params![now],
        ).unwrap();
        db.conn().execute(
            "INSERT INTO courses (id, title, description, keywords, user_id, is_deleted, created_at, updated_at) \
             VALUES ('ca', 'Alice Course', NULL, NULL, 'alice', 0, ?1, ?1), \
                    ('cb', 'Bob Course', NULL, NULL, 'bob', 0, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();
        let now_ms: i64 = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        let day_ms: i64 = 86_400_000;
        db.conn().execute(
            "INSERT INTO lectures \
                (id, course_id, title, date, duration, status, is_deleted, deleted_at, created_at, updated_at) \
             VALUES ('la', 'ca', 'A lec', '2026-01-01', 0, 'completed', 1, ?1, ?2, ?2), \
                    ('lb', 'cb', 'B lec', '2026-01-01', 0, 'completed', 1, ?1, ?2, ?2)",
            rusqlite::params![now_ms - 31 * day_ms, now],
        ).unwrap();

        // Bob runs the boot sweep — Alice's expired lecture must survive.
        let purged = db.hard_delete_trashed_older_than(30, "bob").unwrap();
        assert_eq!(purged, vec!["lb".to_string()]);
        let alice_still_there: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM lectures WHERE id = 'la')", [], |r| r.get(0),
        ).unwrap();
        assert!(alice_still_there, "Alice's expired lecture must NOT be touched by Bob's sweep");
    }

    // ────────────────────────────────────────────────────────────────
    // Phase 7 cp74.1 — subtitle two-axis schema (v9) + new commands
    // ────────────────────────────────────────────────────────────────

    #[test]
    fn migration_v9_adds_subtitle_columns() {
        let db = make_test_db();
        let cols = db.column_names("subtitles").unwrap();
        assert!(cols.iter().any(|c| c == "source"), "missing source");
        assert!(cols.iter().any(|c| c == "fine_text"), "missing fine_text");
        assert!(
            cols.iter().any(|c| c == "fine_translation"),
            "missing fine_translation"
        );
        assert!(
            cols.iter().any(|c| c == "fine_confidence"),
            "missing fine_confidence"
        );
    }

    #[test]
    fn migration_v9_reverses_v8_type_live_to_rough() {
        // Simulate a v8-mislabeled row by directly inserting type='live'.
        // After init_tables runs (which calls v9), the row should flip
        // back to 'rough' with source='live'.
        let db = make_test_db();
        seed_minimal(&db);
        // Need a lecture to attach to — seed_minimal made l1.
        // Direct INSERT bypassing save_subtitle to plant the legacy state.
        let conn = db.conn();
        conn.execute(
            "INSERT INTO subtitles (id, lecture_id, timestamp, text_en, text_zh, type, confidence, created_at, source) \
             VALUES ('s-legacy', 'l1', 0.0, 'hi', NULL, 'live', NULL, '2026-04-28T00:00:00Z', 'live')",
            [],
        )
        .unwrap();

        // Re-run init_tables — v9 migration is idempotent and should
        // catch the type='live' row.
        db.init_tables().unwrap();

        let (typ, src): (String, String) = conn
            .query_row(
                "SELECT type, source FROM subtitles WHERE id = 's-legacy'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(typ, "rough");
        assert_eq!(src, "live");
    }

    fn sub_for(lecture: &str, ts: f64, text: &str) -> crate::storage::models::Subtitle {
        crate::storage::models::Subtitle::new(
            lecture.to_string(),
            ts,
            text.to_string(),
            None,
            "rough".to_string(),
            None,
        )
    }

    /// 補上譯文：已有譯文（含精修譯文）的句子不被蓋，沒有的才填。
    #[test]
    fn fill_missing_translations_never_overwrites_an_existing_translation() {
        let db = make_test_db();
        seed_minimal(&db);
        let empty = sub_for("l1", 0.0, "no translation yet");
        let mut manual = sub_for("l1", 5.0, "typed by the user meanwhile");
        manual.text_zh = Some("手動譯文".to_string());
        let mut refined = sub_for("l1", 9.0, "has a refined translation");
        refined.fine_translation = Some("精修譯文".to_string());
        let mut blank = sub_for("l1", 12.0, "whitespace only");
        blank.text_zh = Some("   ".to_string());
        db.save_subtitles(&[empty.clone(), manual.clone(), refined.clone(), blank.clone()])
            .unwrap();

        let filled = db
            .fill_missing_subtitle_translations(
                "l1",
                &[
                    (empty.id.clone(), "機器譯文一".to_string()),
                    (manual.id.clone(), "機器譯文二".to_string()),
                    (refined.id.clone(), "機器譯文三".to_string()),
                    (blank.id.clone(), "機器譯文四".to_string()),
                    ("no-such-id".to_string(), "機器譯文五".to_string()),
                    (empty.id.clone(), "  ".to_string()),
                ],
            )
            .unwrap();

        assert_eq!(filled, 2, "只有兩句原本沒有譯文");
        let got = db.get_subtitles("l1").unwrap();
        let zh: Vec<Option<&str>> = got.iter().map(|s| s.text_zh.as_deref()).collect();
        assert_eq!(
            zh,
            vec![Some("機器譯文一"), Some("手動譯文"), None, Some("機器譯文四")]
        );
        assert_eq!(got[2].fine_translation.as_deref(), Some("精修譯文"));
    }

    /// 補上譯文只動譯文欄位：這段期間其他欄位被改過也不會被舊資料蓋回去。
    #[test]
    fn fill_missing_translations_touches_only_the_translation_column() {
        let db = make_test_db();
        seed_minimal(&db);
        let mut sub = sub_for("l1", 3.5, "original text");
        sub.confidence = Some(0.42);
        db.save_subtitles(&[sub.clone()]).unwrap();
        // 補譯文進行期間，使用者改了原文並做了精修（但還沒有譯文）。
        db.conn()
            .execute(
                "UPDATE subtitles SET text_en = 'edited by the user', fine_text = 'refined text', \
                 speaker_role = 'teacher', source = 'edited' WHERE id = ?1",
                [&sub.id],
            )
            .unwrap();

        let filled = db
            .fill_missing_subtitle_translations("l1", &[(sub.id.clone(), "譯文".to_string())])
            .unwrap();

        assert_eq!(filled, 1);
        let got = db.get_subtitles("l1").unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].text_zh.as_deref(), Some("譯文"));
        assert_eq!(got[0].text_en, "edited by the user");
        assert_eq!(got[0].fine_text.as_deref(), Some("refined text"));
        assert_eq!(got[0].speaker_role.as_deref(), Some("teacher"));
        assert_eq!(got[0].source, "edited");
        assert_eq!(got[0].timestamp, 3.5);
        assert_eq!(got[0].confidence, Some(0.42));
        assert_eq!(got[0].created_at, sub.created_at);
    }

    /// 別堂課的句子編號不會被動到。
    #[test]
    fn fill_missing_translations_is_scoped_to_the_lecture() {
        let db = make_test_db();
        seed_minimal(&db);
        let sub = sub_for("l1", 0.0, "belongs to l1");
        db.save_subtitles(&[sub.clone()]).unwrap();

        let filled = db
            .fill_missing_subtitle_translations("other-lecture", &[(sub.id.clone(), "譯文".to_string())])
            .unwrap();

        assert_eq!(filled, 0);
        assert_eq!(db.get_subtitles("l1").unwrap()[0].text_zh, None);
    }

    /// 從錄音重新產生字幕：整堂換掉，別堂課不受影響。
    #[test]
    fn replace_lecture_subtitles_swaps_the_whole_lecture() {
        let db = make_test_db();
        seed_minimal(&db);
        db.save_subtitles(&[sub_for("l1", 0.0, "old one"), sub_for("l1", 5.0, "old two")])
            .unwrap();

        let n = db
            .replace_lecture_subtitles(
                "l1",
                &[
                    sub_for("l1", 0.0, "new one"),
                    sub_for("l1", 4.0, "new two"),
                    sub_for("l1", 9.0, "new three"),
                ],
            )
            .unwrap();

        assert_eq!(n, 3);
        let got = db.get_subtitles("l1").unwrap();
        let texts: Vec<&str> = got.iter().map(|s| s.text_en.as_str()).collect();
        assert_eq!(texts, vec!["new one", "new two", "new three"]);
    }

    /// 存新字幕存到一半失敗：舊字幕必須原封不動（刪除那一步要被還原）。
    #[test]
    fn replace_lecture_subtitles_keeps_old_rows_when_saving_fails_midway() {
        let db = make_test_db();
        seed_minimal(&db);
        db.save_subtitles(&[sub_for("l1", 0.0, "old one"), sub_for("l1", 5.0, "old two")])
            .unwrap();
        // 模擬磁碟寫到一半出錯：第二筆新字幕寫入時讓資料庫報錯。
        db.conn()
            .execute_batch(
                "CREATE TRIGGER boom BEFORE INSERT ON subtitles \
                 WHEN NEW.text_en = 'BOOM' \
                 BEGIN SELECT RAISE(ABORT, 'simulated disk failure'); END;",
            )
            .unwrap();

        let result = db.replace_lecture_subtitles(
            "l1",
            &[sub_for("l1", 0.0, "new one"), sub_for("l1", 4.0, "BOOM")],
        );

        assert!(result.is_err(), "存檔失敗要回報錯誤");
        let got = db.get_subtitles("l1").unwrap();
        let texts: Vec<&str> = got.iter().map(|s| s.text_en.as_str()).collect();
        assert_eq!(texts, vec!["old one", "old two"], "舊字幕不能少也不能混進新的");
    }

    /// 空清單與混到別堂課的資料都拒絕，而且不動原本的字幕。
    #[test]
    fn replace_lecture_subtitles_refuses_empty_or_foreign_rows() {
        let db = make_test_db();
        seed_minimal(&db);
        db.save_subtitles(&[sub_for("l1", 0.0, "old one")]).unwrap();

        assert!(db.replace_lecture_subtitles("l1", &[]).is_err());
        assert!(db
            .replace_lecture_subtitles("l1", &[sub_for("other-lecture", 0.0, "x")])
            .is_err());

        let got = db.get_subtitles("l1").unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].text_en, "old one");
    }

    #[test]
    fn save_and_get_subtitle_round_trips_new_fields() {
        let db = make_test_db();
        seed_minimal(&db);

        let mut sub = crate::storage::models::Subtitle::new(
            "l1".to_string(),
            12.345,
            "hello world".to_string(),
            Some("你好".to_string()),
            "rough".to_string(),
            Some(0.91),
        );
        sub.source = "live".to_string();
        sub.fine_text = Some("hello, world!".to_string());
        sub.fine_translation = Some("你好，世界！".to_string());
        sub.fine_confidence = Some(0.99);

        db.save_subtitle(&sub).unwrap();

        let got = db.get_subtitles("l1").unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].source, "live");
        assert_eq!(got[0].fine_text.as_deref(), Some("hello, world!"));
        assert_eq!(got[0].fine_translation.as_deref(), Some("你好，世界！"));
        assert_eq!(got[0].fine_confidence, Some(0.99));
    }

    #[test]
    fn save_subtitle_legacy_caller_defaults_source_to_live() {
        // Subtitle::new() defaults source='live', fine_*=None — verify
        // that path persists to DB without complaint.
        let db = make_test_db();
        seed_minimal(&db);
        let sub = crate::storage::models::Subtitle::new(
            "l1".to_string(),
            0.0,
            "rough only".to_string(),
            None,
            "rough".to_string(),
            None,
        );
        db.save_subtitle(&sub).unwrap();
        let got = db.get_subtitles("l1").unwrap();
        assert_eq!(got[0].source, "live");
        assert!(got[0].fine_text.is_none());
    }

    #[test]
    fn hard_delete_lectures_by_ids_purges_only_trashed() {
        // Seed: l1 (live), l2 (trashed). Caller asks to purge both.
        let db = make_test_db();
        seed_minimal(&db);
        let conn = db.conn();
        conn.execute(
            "INSERT INTO lectures \
                (id, course_id, title, date, status, duration, is_deleted, deleted_at, created_at, updated_at) \
             VALUES ('l2', 'c1', 'trashed lec', '2026-04-28', 'completed', 0, 1, \
                strftime('%s', 'now')*1000, strftime('%s', 'now'), strftime('%s', 'now'))",
            [],
        )
        .unwrap();

        let purged = db
            .hard_delete_lectures_by_ids(&["l1".to_string(), "l2".to_string()])
            .unwrap();
        // Only l2 was trashed; l1 (live) is silently skipped.
        assert_eq!(purged, vec!["l2".to_string()]);

        // Confirm l1 still exists, l2 is gone.
        let l1_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lectures WHERE id = 'l1')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let l2_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lectures WHERE id = 'l2')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(l1_exists);
        assert!(!l2_exists);
    }

    #[test]
    fn hard_delete_lectures_by_ids_empty_input_is_noop() {
        let db = make_test_db();
        seed_minimal(&db);
        let purged = db.hard_delete_lectures_by_ids(&[]).unwrap();
        assert!(purged.is_empty());
    }

    // ────────────────────────────────────────────────────────────────
    // cp75.20 — Soft-delete read-side `is_deleted = 0` filters
    //
    // Five P0 read endpoints in `storage::database` previously returned
    // soft-deleted rows because their SELECT lacked `WHERE is_deleted = 0`
    // (or a JOIN equivalent). That meant deep-link / direct-id lookups
    // could see trash and downstream code (e.g. summary, restore) acted
    // on it as if alive. These tests pin the filters in place so a
    // future regression flips a row back into "leaked" state.
    //
    // DO NOT touch (regression-guarded by tail tests in this block):
    //   - list_deleted_courses / list_deleted_lectures (trash UI; MUST
    //     keep returning soft-deleted rows)
    // ────────────────────────────────────────────────────────────────

    /// Fixture: one alive course + one soft-deleted course, each with
    /// one alive lecture and one soft-deleted lecture, each lecture
    /// with a note (alive lecture's note alive; deleted lecture's note
    /// flagged is_deleted=1), plus four chat sessions covering the
    /// alive/deleted × user_id matrix.
    fn fixture_softdelete() -> Database {
        let db = make_test_db();
        let now_text = Utc::now().to_rfc3339();
        let now_ms: i64 = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let conn = db.conn();

        // Two courses: alive + soft-deleted (both belong to default_user).
        conn.execute(
            "INSERT INTO courses \
                (id, title, description, keywords, user_id, is_deleted, deleted_at, created_at, updated_at) \
             VALUES \
                ('course-alive',   'Alive Course',   NULL, NULL, 'default_user', 0, NULL, ?1, ?1), \
                ('course-deleted', 'Deleted Course', NULL, NULL, 'default_user', 1, ?2,   ?1, ?1)",
            rusqlite::params![now_text, now_ms],
        )
        .unwrap();

        // Four lectures: alive course has lec-alive (alive) + lec-deleted-under-alive (trashed);
        // deleted course has lec-orphan-alive (NOT trashed at lecture level — exercises
        // find_lecture_owner's "course might be deleted via cascade" comment) and
        // lec-deleted-under-deleted.
        conn.execute(
            "INSERT INTO lectures \
                (id, course_id, title, date, duration, status, is_deleted, deleted_at, created_at, updated_at) \
             VALUES \
                ('lec-alive',                 'course-alive',   'Alive Lec',                 ?1, 0, 'completed', 0, NULL, ?1, ?1), \
                ('lec-deleted-under-alive',   'course-alive',   'Deleted Lec under Alive',   ?1, 0, 'completed', 1, ?2,   ?1, ?1), \
                ('lec-orphan-alive',          'course-deleted', 'Alive Lec under Deleted',   ?1, 0, 'completed', 0, NULL, ?1, ?1), \
                ('lec-deleted-under-deleted', 'course-deleted', 'Deleted Lec under Deleted', ?1, 0, 'completed', 1, ?2,   ?1, ?1)",
            rusqlite::params![now_text, now_ms],
        )
        .unwrap();

        // Notes (PK = lecture_id). The schema has its own is_deleted column.
        // Each lecture gets a note whose is_deleted matches the lecture's
        // is_deleted — so cp75.20 can assert that get_note() filters by
        // note.is_deleted (we'll only set lec-alive's note alive; the
        // others are trash-flagged at the note row level).
        conn.execute(
            "INSERT INTO notes (lecture_id, title, content, generated_at, is_deleted) VALUES \
                ('lec-alive',                 'Alive Note',                 '{}', ?1, 0), \
                ('lec-deleted-under-alive',   'Trashed Note A',             '{}', ?1, 1), \
                ('lec-orphan-alive',          'Note under Deleted Course',  '{}', ?1, 0), \
                ('lec-deleted-under-deleted', 'Trashed Note B',             '{}', ?1, 1)",
            rusqlite::params![now_text],
        )
        .unwrap();

        // Chat sessions: two alive + two soft-deleted under default_user.
        // (cp75.20 only filters get_all_chat_sessions; we don't need a
        // second user here — cp75.6's user_id scoping is already covered
        // elsewhere.)
        conn.execute(
            "INSERT INTO chat_sessions \
                (id, lecture_id, user_id, title, summary, created_at, updated_at, is_deleted) \
             VALUES \
                ('sess-alive-1',   'lec-alive', 'default_user', 'Alive 1',   NULL, ?1, ?1, 0), \
                ('sess-alive-2',   NULL,        'default_user', 'Alive 2',   NULL, ?1, ?1, 0), \
                ('sess-deleted-1', 'lec-alive', 'default_user', 'Trashed 1', NULL, ?1, ?1, 1), \
                ('sess-deleted-2', NULL,        'default_user', 'Trashed 2', NULL, ?1, ?1, 1)",
            rusqlite::params![now_text],
        )
        .unwrap();

        db
    }

    /// 1.1 — `get_course` must filter `is_deleted = 0`.
    #[test]
    fn cp75_20_get_course_returns_none_for_deleted_course() {
        let db = fixture_softdelete();
        let alive = db.get_course("course-alive").unwrap();
        assert!(alive.is_some(), "alive course should be returned");
        let deleted = db.get_course("course-deleted").unwrap();
        assert!(
            deleted.is_none(),
            "soft-deleted course must NOT be returned by get_course \
             (deep-link / direct-id calls would otherwise see trash)"
        );
    }

    /// 1.2 — `get_lecture` must filter `is_deleted = 0`.
    #[test]
    fn cp75_20_get_lecture_returns_none_for_deleted_lecture() {
        let db = fixture_softdelete();
        let alive = db.get_lecture("lec-alive").unwrap();
        assert!(alive.is_some(), "alive lecture should be returned");
        let deleted = db.get_lecture("lec-deleted-under-alive").unwrap();
        assert!(
            deleted.is_none(),
            "soft-deleted lecture must NOT be returned by get_lecture"
        );
    }

    /// 1.3 — `get_note` must filter on the `notes.is_deleted` column.
    /// (The notes table has its own is_deleted; we filter on the row's
    /// own flag rather than the parent lecture, because save_note
    /// already mirrors the lecture trash state into note.is_deleted.)
    #[test]
    fn cp75_20_get_note_returns_none_for_deleted_note() {
        let db = fixture_softdelete();

        // Alive lecture → note should round-trip.
        let alive_note = db.get_note("lec-alive").unwrap();
        assert!(alive_note.is_some(), "alive note should be returned");

        // Note row flagged is_deleted=1 must be hidden.
        let trashed_note_under_alive_lecture =
            db.get_note("lec-deleted-under-alive").unwrap();
        assert!(
            trashed_note_under_alive_lecture.is_none(),
            "note row with is_deleted=1 must NOT be returned by get_note"
        );

        let trashed_note_under_deleted_lecture =
            db.get_note("lec-deleted-under-deleted").unwrap();
        assert!(
            trashed_note_under_deleted_lecture.is_none(),
            "note row with is_deleted=1 must NOT be returned by get_note"
        );
    }

    /// 1.4 — `get_all_chat_sessions` must exclude soft-deleted sessions.
    #[test]
    fn cp75_20_get_all_chat_sessions_excludes_soft_deleted() {
        let db = fixture_softdelete();
        let sessions = db.get_all_chat_sessions("default_user").unwrap();

        let ids: Vec<String> = sessions.iter().map(|t| t.0.clone()).collect();
        assert!(
            ids.contains(&"sess-alive-1".to_string()),
            "alive session sess-alive-1 should be present, got: {ids:?}"
        );
        assert!(
            ids.contains(&"sess-alive-2".to_string()),
            "alive session sess-alive-2 should be present, got: {ids:?}"
        );
        assert!(
            !ids.contains(&"sess-deleted-1".to_string()),
            "soft-deleted session sess-deleted-1 must NOT be returned, got: {ids:?}"
        );
        assert!(
            !ids.contains(&"sess-deleted-2".to_string()),
            "soft-deleted session sess-deleted-2 must NOT be returned, got: {ids:?}"
        );
    }

    /// 1.5 — `find_lecture_owner` must filter `l.is_deleted = 0`.
    /// A soft-deleted lecture should not be looked up via the
    /// ownership helper (the trash flow uses dedicated paths).
    #[test]
    fn cp75_20_find_lecture_owner_returns_none_for_deleted_lecture() {
        let db = fixture_softdelete();

        // Alive lecture: still resolves to its owner.
        let alive_owner = db.find_lecture_owner("lec-alive");
        assert_eq!(alive_owner.as_deref(), Some("default_user"));

        // Soft-deleted lecture: filter must hide it.
        let deleted_owner = db.find_lecture_owner("lec-deleted-under-alive");
        assert!(
            deleted_owner.is_none(),
            "soft-deleted lecture should not be findable via find_lecture_owner"
        );

        // Course-cascade case: an alive lecture row whose parent course
        // is soft-deleted must STILL resolve (we filter on l.is_deleted
        // only — see cp75.20 spec note).
        let orphan_owner = db.find_lecture_owner("lec-orphan-alive");
        assert_eq!(
            orphan_owner.as_deref(),
            Some("default_user"),
            "lecture row alive but parent course trashed should still resolve owner"
        );
    }

    // ── Regression: the trash UI's reverse path MUST still see deleted rows ──

    #[test]
    fn cp75_20_list_deleted_courses_still_returns_deleted_courses() {
        let db = fixture_softdelete();
        let trash = db.list_deleted_courses("default_user").unwrap();
        assert!(
            trash.iter().any(|c| c.id == "course-deleted"),
            "list_deleted_courses must still surface soft-deleted course"
        );
        assert!(
            !trash.iter().any(|c| c.id == "course-alive"),
            "alive course must not appear in trash list"
        );
    }

    #[test]
    fn cp75_20_list_deleted_lectures_still_returns_deleted_lectures() {
        let db = fixture_softdelete();
        let trash = db.list_deleted_lectures("default_user").unwrap();
        let ids: Vec<&str> = trash.iter().map(|l| l.id.as_str()).collect();
        assert!(
            ids.contains(&"lec-deleted-under-alive"),
            "deleted lecture under alive course must still surface, got {ids:?}"
        );
        // The list_deleted_lectures function does not filter by
        // c.is_deleted, so trashed lectures under trashed courses are
        // expected to surface as well — guard that too.
        assert!(
            ids.contains(&"lec-deleted-under-deleted"),
            "deleted lecture under deleted course must still surface, got {ids:?}"
        );
        assert!(
            !ids.contains(&"lec-alive"),
            "alive lecture must not appear in trash list"
        );
    }

    // ── cp75.20.1 — trash-aware ownership lookup ────────────────────────
    //
    // The cp75.20 gate on `find_lecture_owner` (`AND l.is_deleted = 0`)
    // broke restore_lecture / purge_lecture / hard_delete_lectures_by_ids,
    // which legitimately need to verify ownership of *trashed* rows.
    // cp75.20.1 introduces `find_lecture_owner_including_trashed` for
    // those paths while leaving the gated default in place for every
    // other destructive command.

    /// 1.1 — trash-aware lookup MUST resolve owner for both alive and
    /// soft-deleted lectures (and still None for missing rows).
    #[test]
    fn find_lecture_owner_including_trashed_returns_owner_for_deleted_lecture() {
        let db = fixture_softdelete();
        // Alive lecture: same as the gated function — returns owner.
        let alive_owner = db.find_lecture_owner_including_trashed("lec-alive");
        assert_eq!(alive_owner, Some("default_user".to_string()));
        // Soft-deleted lecture: should ALSO return owner (vs the gated
        // version which returns None).
        let deleted_owner =
            db.find_lecture_owner_including_trashed("lec-deleted-under-alive");
        assert_eq!(
            deleted_owner,
            Some("default_user".to_string()),
            "trash-aware ownership lookup must return owner of soft-deleted rows"
        );
        // Non-existent lecture: still None.
        let missing = db.find_lecture_owner_including_trashed("does-not-exist");
        assert_eq!(missing, None);
    }

    /// 1.2 — Regression: the gated `find_lecture_owner` (cp75.20) MUST
    /// still refuse trashed lectures after cp75.20.1 lands.
    #[test]
    fn find_lecture_owner_still_filters_is_deleted_after_cp75_20_1() {
        let db = fixture_softdelete();
        assert_eq!(db.find_lecture_owner("lec-deleted-under-alive"), None);
        assert_eq!(
            db.find_lecture_owner("lec-alive"),
            Some("default_user".to_string())
        );
    }

    // ── cp75.33 — Mirror of cp75.20 / cp75.20.1 for COURSE ownership ────
    //
    // `find_course_owner` (the alive-only default) lacked the
    // `AND is_deleted = 0` filter — every non-trash callsite that funnels
    // through `verify_course_ownership` would happily accept a soft-
    // deleted course as if it were alive (cross-user edit on trashed row,
    // delete_course-cascade re-runs on already-trashed course, etc.).
    //
    // Trash-bin commands (restore_course, purge_course) legitimately need
    // to operate on soft-deleted course rows, so we add the trash-aware
    // sibling `find_course_owner_including_trashed` for them — same shape
    // as cp75.20.1 did for lectures.

    /// 2.1 — alive-only `find_course_owner` MUST hide soft-deleted rows.
    #[test]
    fn cp75_33_find_course_owner_returns_none_for_deleted_course() {
        let db = fixture_softdelete();
        let alive_owner = db.find_course_owner("course-alive");
        assert_eq!(alive_owner.as_deref(), Some("default_user"));
        let deleted_owner = db.find_course_owner("course-deleted");
        assert!(
            deleted_owner.is_none(),
            "soft-deleted course must not be findable via the alive-only find_course_owner"
        );
    }

    /// 2.2 — trash-aware `find_course_owner_including_trashed` MUST
    /// resolve the owner for both alive and soft-deleted course rows.
    #[test]
    fn cp75_33_find_course_owner_including_trashed_returns_owner_for_deleted_course() {
        let db = fixture_softdelete();
        let alive_owner = db.find_course_owner_including_trashed("course-alive");
        assert_eq!(alive_owner, Some("default_user".to_string()));
        let deleted_owner =
            db.find_course_owner_including_trashed("course-deleted");
        assert_eq!(
            deleted_owner,
            Some("default_user".to_string()),
            "trash-aware lookup must return owner of soft-deleted course"
        );
        let missing = db.find_course_owner_including_trashed("does-not-exist");
        assert_eq!(missing, None);
    }

    // ── cp75.36b — semantic_search_lecture parent-lecture is_deleted gate ──
    //
    // The last finding from the cp75.20 cleanup plan: the
    // `semantic_search_lecture` Tauri command bypasses the cp75.20
    // soft-delete gate because it goes straight to
    // `get_embeddings_by_lecture`, which is intentionally permissive
    // (RAG indexing during recovery / restore needs to see the rows).
    // The fix lives at the command boundary in `lib.rs`: re-check
    // `get_lecture(lecture_id)` (alive-only since cp75.20) and bail with
    // an empty result when the parent is in trash.
    //
    // These tests pin the two halves of that invariant at the DB layer
    // so a future refactor that flips either side gets caught:
    //   1. `get_embeddings_by_lecture` MUST stay permissive (it is the
    //      surface that leaks if the lib.rs guard is removed — locking
    //      it here makes the leak visible to tests).
    //   2. `get_lecture` MUST stay alive-only (it is the predicate the
    //      lib.rs guard depends on; cp75.20 already covers this but we
    //      re-pin it in this namespace so the cp75.36b story is
    //      self-contained).

    /// Helper: seed an embedding row for the given lecture id. Reuses
    /// the cp75.20 `fixture_softdelete` lectures — both alive and
    /// deleted ids exist there, so we can prove the leak with a single
    /// fixture.
    fn seed_cp75_36b_embedding(db: &Database, id: &str, lecture_id: &str) {
        let now = Utc::now().to_rfc3339();
        // Minimal embedding: a single f32 chunk, source_type "ocr".
        db.save_embedding(
            id,
            lecture_id,
            "chunk text for cp75.36b",
            &[0.1f32, 0.2, 0.3],
            "ocr",
            0,
            None,
            &now,
        )
        .expect("save_embedding seed failed");
    }

    /// 36b.1 — Embeddings for a soft-deleted lecture are STILL readable
    /// via the raw DB API. This is by design (RAG indexing needs it),
    /// and pinning it here makes the leak surface explicit so the
    /// command-boundary fix can't be silently undone by deciding "we
    /// should filter at the SQL level after all".
    #[test]
    fn cp75_36b_get_embeddings_by_lecture_remains_permissive_for_deleted() {
        let db = fixture_softdelete();
        seed_cp75_36b_embedding(&db, "emb-deleted-1", "lec-deleted-under-alive");
        let rows = db
            .get_embeddings_by_lecture("lec-deleted-under-alive")
            .unwrap();
        assert_eq!(
            rows.len(),
            1,
            "get_embeddings_by_lecture must stay permissive — RAG \
             indexing during recovery / restore depends on it. The \
             trash gate lives at the semantic_search_lecture command \
             boundary, not here."
        );
        assert_eq!(rows[0].lecture_id, "lec-deleted-under-alive");
    }

    /// 36b.2 — `get_lecture` returns None for the same trashed id. This
    /// is the predicate the lib.rs guard inverts: when get_lecture is
    /// None, semantic_search_lecture must return an empty result.
    /// Together with 36b.1 this proves the guard is BOTH necessary
    /// (because embeddings still exist) AND sufficient (because the
    /// guard's predicate fires).
    #[test]
    fn cp75_36b_get_lecture_blocks_trashed_for_semantic_search_guard() {
        let db = fixture_softdelete();
        seed_cp75_36b_embedding(&db, "emb-deleted-2", "lec-deleted-under-alive");

        // The lib.rs guard checks `db.get_lecture(&lecture_id).is_none()`
        // and short-circuits with Ok(Vec::new()). Pin that predicate.
        assert!(
            db.get_lecture("lec-deleted-under-alive").unwrap().is_none(),
            "soft-deleted lecture must be invisible to get_lecture so \
             the semantic_search_lecture command-boundary guard \
             returns an empty result"
        );

        // Sanity: alive lecture in the same fixture still resolves, so
        // the guard does NOT degrade alive-lecture search.
        assert!(
            db.get_lecture("lec-alive").unwrap().is_some(),
            "alive lecture must still be reachable — guard must not \
             over-filter and break the happy path"
        );
    }

    /// 36b.3 — Sanity: an alive lecture's embeddings round-trip
    /// normally (regression guard for the happy path).
    #[test]
    fn cp75_36b_semantic_search_works_for_alive_lecture() {
        let db = fixture_softdelete();
        seed_cp75_36b_embedding(&db, "emb-alive-1", "lec-alive");
        let rows = db.get_embeddings_by_lecture("lec-alive").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].lecture_id, "lec-alive");
        assert!(db.get_lecture("lec-alive").unwrap().is_some());
    }

    // ── cp75.21 — Cross-user write protection ───────────────────────────
    //
    // P0 ownership gaps closed in cp75.21:
    //   • delete_course (non-cascade) — already covered by cascade
    //     variant's verify, but the non-cascade entry point was unguarded
    //   • save_chat_message — no ownership check; anyone with a session_id
    //     could inject messages
    //   • save_subtitle / delete_subtitle — no ownership check
    //
    // The DB-level helpers tested here are the SQL primitives the
    // Tauri-layer verify_*_ownership functions delegate to.

    /// Fixture for cp75.21: two users, each owning one chat session +
    /// one lecture with one subtitle.
    fn fixture_cp75_21() -> Database {
        let db = make_test_db();
        let now = Utc::now().to_rfc3339();
        let conn = db.conn();

        // Two users: 'dana' and 'other'. (default_user is auto-created by
        // init_tables; we don't touch it here to keep the fixture
        // surface tight.)
        conn.execute(
            "INSERT OR IGNORE INTO local_users (username, created_at, sync_status) \
             VALUES ('dana', ?1, 'synced'), ('other', ?1, 'synced')",
            rusqlite::params![now],
        )
        .unwrap();

        // One course per user.
        conn.execute(
            "INSERT INTO courses \
                (id, title, description, keywords, user_id, is_deleted, created_at, updated_at) \
             VALUES \
                ('course-dana',    'Dana Course',    NULL, NULL, 'dana',    0, ?1, ?1), \
                ('course-other', 'Other Course', NULL, NULL, 'other', 0, ?1, ?1)",
            rusqlite::params![now],
        )
        .unwrap();

        // One lecture per user (alive).
        conn.execute(
            "INSERT INTO lectures \
                (id, course_id, title, date, duration, status, is_deleted, created_at, updated_at) \
             VALUES \
                ('lec-dana',    'course-dana',    'Dana Lec',    ?1, 0, 'completed', 0, ?1, ?1), \
                ('lec-other', 'course-other', 'Other Lec', ?1, 0, 'completed', 0, ?1, ?1)",
            rusqlite::params![now],
        )
        .unwrap();

        // One subtitle per lecture.
        conn.execute(
            "INSERT INTO subtitles \
                (id, lecture_id, timestamp, text_en, text_zh, type, confidence, created_at, source, fine_text) \
             VALUES \
                ('sub-dana',    'lec-dana',    0.0, 'dana en',    NULL, 'rough', NULL, ?1, 'live', NULL), \
                ('sub-other', 'lec-other', 0.0, 'other en', NULL, 'rough', NULL, ?1, 'live', NULL)",
            rusqlite::params![now],
        )
        .unwrap();

        // One chat session per user (dana's session attached to dana's lecture,
        // other's session is global). Aliveness doesn't matter for the
        // ownership lookup — we want it to succeed regardless of trash.
        conn.execute(
            "INSERT INTO chat_sessions \
                (id, lecture_id, user_id, title, summary, created_at, updated_at, is_deleted) \
             VALUES \
                ('sess-dana',    'lec-dana', 'dana',    'Dana Sess',    NULL, ?1, ?1, 0), \
                ('sess-other', NULL,     'other', 'Other Sess', NULL, ?1, ?1, 0)",
            rusqlite::params![now],
        )
        .unwrap();

        db
    }

    /// cp75.21 · 2.2 — `find_chat_session_owner` resolves the right
    /// user_id for each session, and returns None for missing rows.
    #[test]
    fn cp75_21_find_chat_session_owner_returns_owner() {
        let db = fixture_cp75_21();

        assert_eq!(
            db.find_chat_session_owner("sess-dana"),
            Some("dana".to_string()),
            "sess-dana should resolve to 'dana'"
        );
        assert_eq!(
            db.find_chat_session_owner("sess-other"),
            Some("other".to_string()),
            "sess-other should resolve to 'other'"
        );
        assert_eq!(
            db.find_chat_session_owner("does-not-exist"),
            None,
            "missing session_id must return None"
        );
    }

    // ════════════════════════════════════════════════════════════════
    // cp75.27 — App boot ordering + restore_course completeness (P1-G)
    //
    // restore_course's reverse-cascade only revives lectures whose
    // `cascade_deleted_with` matches the course id. Lectures the user
    // individually trashed BEFORE the course delete (cascade marker is
    // NULL even though is_deleted = 1) stay in the bin. Pre-cp75.27 the
    // UI surfaced a "課程已還原" success toast and hid the silently-
    // remaining lectures. Frontend now needs a way to count the
    // remaining trash for the course → this helper.
    // ════════════════════════════════════════════════════════════════

    /// cp75.27 P1-G — `restore_course` does NOT resurrect lectures that
    /// were independently trashed before the course was deleted. (This
    /// is the same invariant as `restore_course_brings_back_cascaded_lectures_only`
    /// but kept here under the cp75.27 namespace for grep-ability and so
    /// future regression hunters can find it under the cp number that
    /// surfaced the UX bug.)
    #[test]
    fn cp75_27_restore_course_does_not_resurrect_independently_deleted_lectures() {
        let db = make_test_db();
        seed_minimal(&db);
        insert_lecture(&db, "l2", "c1");

        // l1 trashed independently — cascade marker stays NULL.
        db.delete_lecture("l1").unwrap();
        assert_eq!(lecture_cascade_marker(&db, "l1"), None);
        // l2 picks up the cascade marker via the course-level delete.
        db.delete_course("c1").unwrap();
        assert_eq!(lecture_cascade_marker(&db, "l2").as_deref(), Some("c1"));

        let restored = db
            .restore_course("c1")
            .expect("restore_course should succeed");

        // Only l2 was resurrected.
        assert_eq!(restored, 1, "only l2 (cascaded) should be restored");
        assert_eq!(lecture_is_deleted(&db, "l2"), 0);
        // l1 is STILL in the trash — that's the whole point.
        assert_eq!(
            lecture_is_deleted(&db, "l1"),
            1,
            "independently-trashed lecture must NOT be resurrected by restore_course",
        );
    }

    /// cp75.27 P1-G — `find_trashed_lectures_in_course` returns the
    /// lectures that stay in the bin after `restore_course` runs. This
    /// is what powers the "still N lectures in trash" warning toast.
    #[test]
    fn cp75_27_query_remaining_trashed_lectures_in_course() {
        let db = make_test_db();
        seed_minimal(&db);
        insert_lecture(&db, "l2", "c1");

        db.delete_lecture("l1").unwrap();
        db.delete_course("c1").unwrap();
        db.restore_course("c1").unwrap();

        let remaining = db
            .find_trashed_lectures_in_course("c1")
            .expect("find_trashed_lectures_in_course should succeed");

        assert_eq!(
            remaining.len(),
            1,
            "exactly one lecture should still be in trash (l1)",
        );
        assert_eq!(remaining[0].id, "l1");
        assert!(
            remaining[0].is_deleted,
            "returned lecture must have is_deleted = true",
        );
    }

    /// cp75.27 P1-G — when EVERY lecture in the course was cascade-trashed
    /// (the "clean" restore case), `find_trashed_lectures_in_course`
    /// returns an empty Vec so the UI knows to fire the success toast
    /// (not the warning toast).
    #[test]
    fn cp75_27_no_remaining_trash_when_all_cascaded() {
        let db = make_test_db();
        seed_minimal(&db);
        insert_lecture(&db, "l2", "c1");

        // Both lectures alive → cascade-delete → restore. Nothing
        // should stay in trash.
        db.delete_course("c1").unwrap();
        db.restore_course("c1").unwrap();

        let remaining = db
            .find_trashed_lectures_in_course("c1")
            .expect("find_trashed_lectures_in_course should succeed");

        assert!(
            remaining.is_empty(),
            "no lectures should remain in trash when all were cascade-restored; got {:?}",
            remaining.iter().map(|l| &l.id).collect::<Vec<_>>(),
        );
    }

    /// cp75.21 · 2.3 — `find_subtitle_lecture` resolves the parent
    /// lecture_id off a subtitle row, so the verify helper can chain
    /// into `verify_lecture_ownership`. Missing → None.
    #[test]
    fn cp75_21_find_subtitle_lecture_returns_lecture_id() {
        let db = fixture_cp75_21();

        assert_eq!(
            db.find_subtitle_lecture("sub-dana"),
            Some("lec-dana".to_string()),
            "sub-dana should resolve to lec-dana"
        );
        assert_eq!(
            db.find_subtitle_lecture("sub-other"),
            Some("lec-other".to_string()),
            "sub-other should resolve to lec-other"
        );
        assert_eq!(
            db.find_subtitle_lecture("missing-sub"),
            None,
            "missing subtitle id must return None"
        );
    }

    // ── cp75.37 · regression: list_lectures / list_courses still surface
    // ── the alive rows after the cp75.20 `is_deleted = 0` filter landed.
    //
    // cp75.20 added `AND is_deleted = 0` to a number of read paths so
    // soft-deleted rows stop bleeding into the live UI. Existing tests
    // verify the EXCLUSION direction (deleted rows are hidden). They
    // don't verify the INCLUSION direction — i.e. that a regression
    // isn't accidentally about to also exclude the alive rows. These
    // two tests close that gap. Both use the existing
    // `fixture_softdelete()` helper which seeds a mix of alive and
    // soft-deleted courses + lectures.

    /// cp75.37 · 5.1 — `list_lectures` MUST still return every alive
    /// lecture whose parent course is also alive. Pre-cp75.20 this was
    /// the default behaviour; post-cp75.20 we want a regression guard
    /// so a future filter tweak can't quietly hide the live rows too.
    #[test]
    fn cp75_37_list_lectures_returns_alive_lectures_unchanged_post_cp75_20() {
        let db = fixture_softdelete();
        let lectures = db
            .list_lectures("default_user")
            .expect("list_lectures must not fail");
        let ids: Vec<&str> = lectures.iter().map(|l| l.id.as_str()).collect();

        // The fixture seeds:
        //   lec-alive                 — course alive,   lec alive   ✓ visible
        //   lec-deleted-under-alive   — course alive,   lec deleted ✗
        //   lec-orphan-alive          — course deleted, lec alive   ✗ (cascade)
        //   lec-deleted-under-deleted — both deleted               ✗
        //
        // list_lectures filters BOTH `l.is_deleted = 0` and
        // `c.is_deleted = 0`, so only `lec-alive` is expected.
        assert!(
            ids.contains(&"lec-alive"),
            "alive lecture under alive course MUST appear in list_lectures, got {ids:?}"
        );
        assert!(
            !ids.contains(&"lec-deleted-under-alive"),
            "soft-deleted lecture must not appear, got {ids:?}"
        );
        assert!(
            !ids.contains(&"lec-orphan-alive"),
            "alive lecture under deleted course must not appear (course cascade), got {ids:?}"
        );
        assert!(
            !ids.contains(&"lec-deleted-under-deleted"),
            "deleted lecture under deleted course must not appear, got {ids:?}"
        );
    }

    /// cp75.37 · 5.1 — same regression shape for `list_courses`. The
    /// fixture seeds one alive + one soft-deleted course; the alive
    /// one MUST still come back.
    #[test]
    fn cp75_37_list_courses_returns_alive_courses_post_cp75_20() {
        let db = fixture_softdelete();
        let courses = db
            .list_courses("default_user")
            .expect("list_courses must not fail");
        let ids: Vec<&str> = courses.iter().map(|c| c.id.as_str()).collect();

        assert!(
            ids.contains(&"course-alive"),
            "alive course MUST appear in list_courses, got {ids:?}"
        );
        assert!(
            !ids.contains(&"course-deleted"),
            "soft-deleted course must not appear, got {ids:?}"
        );
    }
}
