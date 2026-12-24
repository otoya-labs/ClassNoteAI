pub mod database;
pub mod models;

#[cfg(test)]
mod database_test;

pub use database::{drain_migration_notices, Database, EmbeddingRow, PlainCanvasLink};
pub use models::{Course, Lecture, Note, Setting, Subtitle};

use rusqlite::Result as SqlResult;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use tauri::Manager;
use tokio::sync::watch;

/// 數據庫路徑管理器
/// 由於 rusqlite::Connection 不支持 Send + Sync，我們存儲路徑並在需要時創建連接
#[derive(Clone)]
pub struct DatabaseManager {
    db_path: Arc<PathBuf>,
}

impl DatabaseManager {
    /// 初始化數據庫管理器
    pub fn new(app: &tauri::AppHandle) -> SqlResult<Self> {
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| rusqlite::Error::InvalidPath(PathBuf::from(e.to_string())))?;

        // 確保目錄存在
        std::fs::create_dir_all(&app_data_dir)
            .map_err(|e| rusqlite::Error::InvalidPath(PathBuf::from(e.to_string())))?;

        let db_path = app_data_dir.join("classnoteai.db");

        // 初始化數據庫表結構
        let db = Database::open_at_startup(&db_path)?;
        drop(db); // 關閉連接

        Ok(Self {
            db_path: Arc::new(db_path),
        })
    }

    /// 獲取數據庫連接
    /// 注意：每次調用都會創建新連接，這對 SQLite 來說是可以接受的
    pub fn get_db(&self) -> SqlResult<Database> {
        Database::new(&self.db_path)
    }
}

/// `None` until the database has been opened, then the outcome.
type DbState = watch::Sender<Option<Result<DatabaseManager, String>>>;

static DB: LazyLock<DbState> = LazyLock::new(|| watch::Sender::new(None));

/// 初始化數據庫管理器
pub async fn init_db(app: &tauri::AppHandle) -> SqlResult<()> {
    let opened = DatabaseManager::new(app);
    DB.send_replace(Some(match &opened {
        Ok(manager) => Ok(manager.clone()),
        Err(e) => Err(e.to_string()),
    }));
    opened.map(|_| ())
}

/// 獲取數據庫管理器
///
/// Waits while the database is still being opened: the first launch after an
/// upgrade rebuilds the file, which can take seconds, and the window is
/// already up by then. An error here would leave the home page empty.
pub async fn get_db_manager() -> SqlResult<DatabaseManager> {
    opened(&DB).await
}

async fn opened(state: &DbState) -> SqlResult<DatabaseManager> {
    let failed = |e: String| rusqlite::Error::InvalidPath(PathBuf::from(e));
    let mut changes = state.subscribe();
    let outcome = changes
        .wait_for(Option::is_some)
        .await
        .map_err(|e| failed(e.to_string()))?;
    match outcome.as_ref() {
        Some(Ok(manager)) => Ok(manager.clone()),
        Some(Err(e)) => Err(failed(e.clone())),
        None => Err(failed("數據庫未初始化".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn early_requests_wait_for_the_database_instead_of_failing() {
        let temp = tempfile::TempDir::new().unwrap();
        let db_path = Arc::new(temp.path().join("slow.db"));
        let state: DbState = watch::Sender::new(None);

        let early = opened(&state);
        tokio::pin!(early);
        let waited = tokio::time::timeout(Duration::from_millis(50), &mut early).await;
        assert!(waited.is_err(), "answered before the database was ready");

        state.send_replace(Some(Ok(DatabaseManager { db_path })));
        let manager = early.await.unwrap();
        assert!(manager.get_db().unwrap().list_courses("u").unwrap().is_empty());
        assert!(opened(&state).await.is_ok());
    }

    #[tokio::test]
    async fn a_database_that_cannot_be_opened_is_an_error_and_not_a_wait() {
        let state: DbState = watch::Sender::new(Some(Err("disk error".into())));
        let result = tokio::time::timeout(Duration::from_secs(1), opened(&state)).await;
        assert!(result.expect("must not wait").is_err());
    }
}
