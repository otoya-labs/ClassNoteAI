//! Keeps private Canvas feed links out of the database.
//!
//! Anyone holding a Canvas calendar or announcements link can read that feed,
//! so the links live in the OS credential store (`secrets.rs`). The database
//! row only records that a link is stored. Loading a course or the settings
//! puts the link back, saving takes it out again, so the renderer works with
//! the same objects as before.
//!
//! The marker matters when the credential store cannot be read (locked, or
//! the user has not answered its prompt). The object then reaches the
//! renderer with the marker and without the link, and saving it back leaves
//! the stored link alone. Only an object with neither means "the user removed
//! the link".

use serde_json::{Map, Value};

use crate::storage::{Course, Database};

/// The `native.` part of the credential vault.
pub trait LinkStore {
    fn get(&self, name: &str) -> Result<Option<String>, String>;
    fn put(&self, name: &str, value: &str) -> Result<(), String>;
    fn remove(&self, name: &str) -> Result<(), String>;
}

const SETTINGS_KEY: &str = "app_settings";

/// Where a link sits inside a stored JSON object.
struct Slot {
    name: String,
    parent: &'static str,
    link: &'static str,
    marker: &'static str,
}

fn course_slot(course_id: &str) -> Slot {
    Slot {
        name: format!("native.canvas-announcements.{course_id}"),
        parent: "",
        link: "canvas_announcements_rss",
        marker: "_classnote_canvas_rss_stored",
    }
}

fn calendar_slot(user_id: &str) -> Slot {
    Slot {
        name: format!("native.canvas-calendar.{user_id}"),
        parent: "/integrations/canvas",
        link: "calendar_rss",
        marker: "calendar_rss_stored",
    }
}

#[derive(Default, PartialEq)]
struct Found {
    link: Option<String>,
    marked: bool,
}

impl Slot {
    fn object<'a>(&self, json: &'a mut Value) -> Option<&'a mut Map<String, Value>> {
        json.pointer_mut(self.parent)?.as_object_mut()
    }

    /// Remove link and marker, and say what was there.
    fn take(&self, json: &mut Value) -> Found {
        let Some(object) = self.object(json) else {
            return Found::default();
        };
        let link = object
            .remove(self.link)
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty());
        let marked = object.remove(self.marker) == Some(Value::Bool(true));
        Found { link, marked }
    }

    fn set_link(&self, json: &mut Value, link: String) {
        if let Some(object) = self.object(json) {
            object.insert(self.link.into(), Value::String(link));
        }
    }

    fn set_marker(&self, json: &mut Value) {
        if let Some(object) = self.object(json) {
            object.insert(self.marker.into(), Value::Bool(true));
        }
    }

    /// Prepare `json` for the database, which now holds `current`. Returns
    /// whether the stored link is to be forgotten once the row is written.
    fn seal(&self, store: &impl LinkStore, json: &mut Value, mut current: Value) -> Result<bool, String> {
        let new = self.take(json);
        let current = self.take(&mut current);
        let Some(link) = new.link else {
            if new.marked {
                self.set_marker(json);
                return Ok(false);
            }
            return Ok(current != Found::default());
        };
        match store.put(&self.name, &link) {
            Ok(()) => self.set_marker(json),
            // An older version left the link in the row and it may be the only
            // copy: keep it there until the credential store works.
            Err(_) if current.link.as_ref() == Some(&link) => self.set_link(json, link),
            Err(e) => {
                eprintln!("[canvas_links] credential store refused a link: {e}");
                return Err("系統鑰匙圈目前不能使用，所以 Canvas 連結和這次的變更都沒有儲存。請解鎖後再試一次。".into());
            }
        }
        Ok(false)
    }

    /// Put the link back into an object read from the database.
    fn open(&self, store: &impl LinkStore, json: &mut Value) {
        let mut probe = json.clone();
        let found = self.take(&mut probe);
        if found.link.is_some() || !found.marked {
            return;
        }
        match store.get(&self.name) {
            Ok(Some(link)) => {
                self.take(json);
                self.set_link(json, link);
            }
            Ok(None) => {}
            Err(e) => eprintln!("[canvas_links] could not read a stored link: {e}"),
        }
    }

    fn forget(&self, store: &impl LinkStore) {
        if let Err(e) = store.remove(&self.name) {
            eprintln!("[canvas_links] could not remove a stored link: {e}");
        }
    }
}

pub fn save_course(store: &impl LinkStore, db: &Database, course: &mut Course) -> Result<(), String> {
    let failed = |e: rusqlite::Error| format!("保存科目失敗: {e}");
    let slot = course_slot(&course.id);
    let current = db.course_syllabus(&course.id).map_err(failed)?.unwrap_or_default();
    let mut syllabus = course.syllabus_info.take().unwrap_or_default();
    let forget = slot.seal(store, &mut syllabus, current)?;
    course.syllabus_info = (!syllabus.is_null()).then_some(syllabus);
    db.save_course(course).map_err(failed)?;
    if forget {
        slot.forget(store);
    }
    Ok(())
}

pub fn open_course(store: &impl LinkStore, mut course: Course) -> Course {
    if let Some(syllabus) = course.syllabus_info.as_mut() {
        course_slot(&course.id).open(store, syllabus);
    }
    course
}

/// Run `delete`, then forget the links of courses that are gone.
pub fn delete_courses<T>(
    store: &impl LinkStore,
    db: &Database,
    delete: impl FnOnce(&Database) -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    let marker = course_slot("").marker;
    let before = db.courses_with_marked_link(marker)?;
    let result = delete(db)?;
    let after = db.courses_with_marked_link(marker)?;
    for id in before.iter().filter(|id| !after.contains(id)) {
        course_slot(id).forget(store);
    }
    Ok(result)
}

pub fn save_setting(store: &impl LinkStore, db: &Database, key: &str, value: &str, user_id: &str) -> Result<(), String> {
    let failed = |e: rusqlite::Error| format!("保存設置失敗: {e}");
    let parsed = (key == SETTINGS_KEY)
        .then(|| serde_json::from_str::<Value>(value).ok())
        .flatten();
    let Some(mut settings) = parsed else {
        return db.save_setting(key, value, user_id).map_err(failed);
    };
    let slot = calendar_slot(user_id);
    let current = db
        .get_setting(key, user_id)
        .map_err(failed)?
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let forget = slot.seal(store, &mut settings, current)?;
    db.save_setting(key, &settings.to_string(), user_id).map_err(failed)?;
    if forget {
        slot.forget(store);
    }
    Ok(())
}

pub fn open_setting(store: &impl LinkStore, key: &str, value: String, user_id: &str) -> String {
    if key != SETTINGS_KEY {
        return value;
    }
    match serde_json::from_str::<Value>(&value) {
        Ok(mut settings) => {
            calendar_slot(user_id).open(store, &mut settings);
            settings.to_string()
        }
        Err(_) => value,
    }
}

/// Move the links older versions wrote into the database, for every user and
/// including trashed courses. Each link is confirmed in the credential store
/// before it leaves its row; one that cannot be moved stays, keeps working
/// and is tried again next launch. Returns (moved, left behind).
pub fn move_old_links(store: &impl LinkStore, db: &Database) -> rusqlite::Result<(usize, usize)> {
    let (mut moved, mut left) = (0, 0);
    for old in db.plain_canvas_links()? {
        let slot = match &old.course_id {
            Some(id) => course_slot(id),
            None => calendar_slot(&old.user_id),
        };
        if let Err(e) = store.put(&slot.name, &old.link) {
            eprintln!("[canvas_links] a link stays in the database for now: {e}");
            left += 1;
            continue;
        }
        // Changes the row only if it still holds this very link, so an edit
        // made in the meantime is not overwritten.
        moved += db.mark_canvas_link_stored(&old)?;
    }
    Ok((moved, left))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;

    const CALENDAR: &str = "https://canvas.example.edu/feeds/calendars/user_private-calendar.ics";
    const ANNOUNCEMENTS: &str = "https://canvas.example.edu/feeds/announcements/enrollment_private-course.atom";
    const USER: &str = "u";

    #[derive(Default)]
    struct FakeKeychain {
        items: RefCell<BTreeMap<String, String>>,
        locked: Cell<bool>,
    }

    impl FakeKeychain {
        fn check(&self) -> Result<(), String> {
            if self.locked.get() { Err("locked".into()) } else { Ok(()) }
        }
    }

    impl LinkStore for FakeKeychain {
        fn get(&self, name: &str) -> Result<Option<String>, String> {
            self.check()?;
            Ok(self.items.borrow().get(name).cloned())
        }
        fn put(&self, name: &str, value: &str) -> Result<(), String> {
            self.check()?;
            self.items.borrow_mut().insert(name.into(), value.into());
            Ok(())
        }
        fn remove(&self, name: &str) -> Result<(), String> {
            self.check()?;
            self.items.borrow_mut().remove(name);
            Ok(())
        }
    }

    struct Fixture {
        dir: tempfile::TempDir,
        db: Database,
        keychain: FakeKeychain,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Database::new(&dir.path().join("links.db")).unwrap();
        Fixture { dir, db, keychain: FakeKeychain::default() }
    }

    fn settings(link: Option<&str>) -> String {
        let mut canvas = serde_json::json!({ "ignored_course_ids": ["7"] });
        if let Some(link) = link {
            canvas["calendar_rss"] = link.into();
        }
        serde_json::json!({ "theme": "dark", "integrations": { "canvas": canvas } }).to_string()
    }

    fn course(link: Option<&str>) -> Course {
        let mut syllabus = serde_json::json!({ "topic": "Networks", "schedule": ["TCP"] });
        if let Some(link) = link {
            syllabus["canvas_announcements_rss"] = link.into();
        }
        let mut course = Course::new(USER.into(), "Networks".into(), None, None, None);
        course.id = "c1".into();
        course.syllabus_info = Some(syllabus);
        course
    }

    impl Fixture {
        fn save_settings(&self, value: &str) -> Result<(), String> {
            save_setting(&self.keychain, &self.db, SETTINGS_KEY, value, USER)
        }
        fn settings(&self) -> Value {
            let raw = self.db.get_setting(SETTINGS_KEY, USER).unwrap().unwrap();
            serde_json::from_str(&open_setting(&self.keychain, SETTINGS_KEY, raw, USER)).unwrap()
        }
        fn calendar(&self) -> Option<String> {
            Some(self.settings().pointer("/integrations/canvas/calendar_rss")?.as_str()?.into())
        }
        fn save_course(&self, mut course: Course) -> Result<(), String> {
            save_course(&self.keychain, &self.db, &mut course)
        }
        fn course(&self) -> Course {
            open_course(&self.keychain, self.db.get_course("c1").unwrap().unwrap())
        }
        fn announcements(&self) -> Option<String> {
            Some(self.course().syllabus_info?.get("canvas_announcements_rss")?.as_str()?.into())
        }
        fn file_contains(&self, text: &str) -> bool {
            std::fs::read(self.dir.path().join("links.db"))
                .unwrap()
                .windows(text.len())
                .any(|w| w == text.as_bytes())
        }
        /// As an older version left it: links in the rows.
        fn with_old_rows(self) -> Self {
            self.db.save_setting(SETTINGS_KEY, &settings(Some(CALENDAR)), USER).unwrap();
            self.db.save_course(&course(Some(ANNOUNCEMENTS))).unwrap();
            assert!(self.file_contains("private-calendar") && self.file_contains("private-course"));
            self
        }
    }

    #[test]
    fn saved_links_go_to_the_keychain_and_never_reach_the_file() {
        let f = fixture();
        f.save_settings(&settings(Some(CALENDAR))).unwrap();
        f.save_course(course(Some(ANNOUNCEMENTS))).unwrap();
        assert!(!f.file_contains("private-calendar") && !f.file_contains("private-course"));
        assert_eq!(f.calendar().as_deref(), Some(CALENDAR));
        assert_eq!(f.announcements().as_deref(), Some(ANNOUNCEMENTS));
        // The renderer gets exactly what it saved.
        assert_eq!(f.settings(), serde_json::from_str::<Value>(&settings(Some(CALENDAR))).unwrap());
        assert_eq!(f.course().syllabus_info, course(Some(ANNOUNCEMENTS)).syllabus_info);
        // A backup is made from the raw rows.
        let raw: String = f.db.get_all_settings().unwrap().into_iter().map(|s| s.value).collect();
        assert!(!raw.contains("private-calendar"));
    }

    #[test]
    fn old_links_move_once_and_everything_else_stays() {
        let f = fixture().with_old_rows();
        let mut trashed = course(Some(ANNOUNCEMENTS));
        trashed.id = "trashed".into();
        trashed.is_deleted = true;
        f.db.save_course(&trashed).unwrap();

        assert_eq!(move_old_links(&f.keychain, &f.db).unwrap(), (3, 0));
        assert!(!f.file_contains("private-calendar") && !f.file_contains("private-course"));
        assert_eq!(f.settings(), serde_json::from_str::<Value>(&settings(Some(CALENDAR))).unwrap());
        assert_eq!(f.course().syllabus_info, course(Some(ANNOUNCEMENTS)).syllabus_info);
        assert_eq!(move_old_links(&f.keychain, &f.db).unwrap(), (0, 0));
    }

    #[test]
    fn a_failed_move_loses_nothing_and_is_retried() {
        let f = fixture().with_old_rows();
        f.keychain.locked.set(true);
        assert_eq!(move_old_links(&f.keychain, &f.db).unwrap(), (0, 2));
        assert_eq!(f.calendar().as_deref(), Some(CALENDAR));
        assert_eq!(f.announcements().as_deref(), Some(ANNOUNCEMENTS));
        // Saving something else meanwhile keeps the only copy.
        f.save_settings(&f.settings().to_string().replace("dark", "light")).unwrap();
        f.save_course(f.course()).unwrap();
        assert_eq!(f.settings()["theme"], "light");
        assert_eq!(f.calendar().as_deref(), Some(CALENDAR));
        assert_eq!(f.announcements().as_deref(), Some(ANNOUNCEMENTS));

        f.keychain.locked.set(false);
        assert_eq!(move_old_links(&f.keychain, &f.db).unwrap(), (2, 0));
        assert!(!f.file_contains("private-calendar") && !f.file_contains("private-course"));
        assert_eq!(f.calendar().as_deref(), Some(CALENDAR));
    }

    #[test]
    fn saving_while_the_keychain_is_locked_does_not_drop_a_stored_link() {
        let f = fixture();
        f.save_settings(&settings(Some(CALENDAR))).unwrap();
        f.save_course(course(Some(ANNOUNCEMENTS))).unwrap();

        f.keychain.locked.set(true);
        let (loaded_settings, loaded_course) = (f.settings(), f.course());
        assert_eq!((f.calendar(), f.announcements()), (None, None));
        f.keychain.locked.set(false);
        // The renderer saves what it loaded before the keychain was unlocked.
        f.save_settings(&loaded_settings.to_string()).unwrap();
        f.save_course(loaded_course).unwrap();
        assert_eq!(f.calendar().as_deref(), Some(CALENDAR));
        assert_eq!(f.announcements().as_deref(), Some(ANNOUNCEMENTS));
    }

    #[test]
    fn a_new_link_is_refused_rather_than_written_in_plain_text() {
        let f = fixture();
        f.save_settings(&settings(None)).unwrap();
        f.keychain.locked.set(true);
        assert!(f.save_settings(&settings(Some(CALENDAR))).is_err());
        assert!(f.save_course(course(Some(ANNOUNCEMENTS))).is_err());
        assert!(!f.file_contains("private-calendar") && !f.file_contains("private-course"));
        // Settings without a link do not need the keychain.
        f.save_settings(&settings(None).replace("dark", "light")).unwrap();
        assert_eq!(f.settings()["theme"], "light");
    }

    #[test]
    fn removing_a_link_or_its_course_removes_it_from_the_keychain() {
        let f = fixture();
        f.save_settings(&settings(Some(CALENDAR))).unwrap();
        f.save_course(course(Some(ANNOUNCEMENTS))).unwrap();
        f.save_settings(&settings(None)).unwrap();
        assert_eq!(f.keychain.items.borrow().len(), 1);
        delete_courses(&f.keychain, &f.db, |db| db.purge_course("c1")).unwrap();
        assert!(f.keychain.items.borrow().is_empty());
    }
}
