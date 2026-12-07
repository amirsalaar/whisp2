use anyhow::Result;
use chrono::Utc;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::models::HistoryEntry;

pub async fn create_schema(pool: &SqlitePool) -> Result<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS history (
            id          TEXT PRIMARY KEY,
            text        TEXT NOT NULL,
            source_app  TEXT,
            provider    TEXT NOT NULL,
            word_count  INTEGER NOT NULL DEFAULT 0,
            char_count  INTEGER NOT NULL DEFAULT 0,
            created_at  TEXT NOT NULL
        )
        "#,
    )
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn insert(
    pool: &SqlitePool,
    text: &str,
    source_app: Option<&str>,
    provider: &str,
) -> Result<HistoryEntry> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    let word_count = text.split_whitespace().count() as i64;
    let char_count = text.chars().count() as i64;
    let created_at = now.to_rfc3339();

    sqlx::query(
        r#"
        INSERT INTO history (id, text, source_app, provider, word_count, char_count, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        "#,
    )
    .bind(&id)
    .bind(text)
    .bind(source_app)
    .bind(provider)
    .bind(word_count)
    .bind(char_count)
    .bind(&created_at)
    .execute(pool)
    .await?;

    Ok(HistoryEntry {
        id,
        text: text.to_string(),
        source_app: source_app.map(String::from),
        provider: provider.to_string(),
        word_count,
        char_count,
        created_at: now,
    })
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('%');
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out.push('%');
    out
}

fn map_history_rows(rows: Vec<HistoryRow>) -> Result<Vec<HistoryEntry>> {
    rows.into_iter()
        .map(|r| {
            let created_at = chrono::DateTime::parse_from_rfc3339(&r.created_at)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());
            Ok(HistoryEntry {
                id: r.id,
                text: r.text,
                source_app: r.source_app,
                provider: r.provider,
                word_count: r.word_count,
                char_count: r.char_count,
                created_at,
            })
        })
        .collect()
}

pub async fn list(pool: &SqlitePool, limit: i64) -> Result<Vec<HistoryEntry>> {
    // Use runtime query_as (not the macro) to avoid DATABASE_URL at compile time.
    let rows: Vec<HistoryRow> = sqlx::query_as(
        r#"
        SELECT id, text, source_app, provider, word_count, char_count, created_at
        FROM history
        ORDER BY created_at DESC
        LIMIT ?
        "#,
    )
    .bind(limit)
    .fetch_all(pool)
    .await?;

    map_history_rows(rows)
}

pub async fn list_page(
    pool: &SqlitePool,
    limit: i64,
    offset: i64,
    query: Option<&str>,
) -> Result<(Vec<HistoryEntry>, i64)> {
    let limit = limit.clamp(1, 500);
    let offset = offset.max(0);
    let trimmed = query.map(str::trim).filter(|q| !q.is_empty());

    if let Some(q) = trimmed {
        let pattern = escape_like_pattern(q);
        let (total,): (i64,) = sqlx::query_as(
            r#"
            SELECT COUNT(*)
            FROM history
            WHERE text LIKE ? ESCAPE '\' OR COALESCE(source_app, '') LIKE ? ESCAPE '\'
            "#,
        )
        .bind(&pattern)
        .bind(&pattern)
        .fetch_one(pool)
        .await?;

        let rows: Vec<HistoryRow> = sqlx::query_as(
            r#"
            SELECT id, text, source_app, provider, word_count, char_count, created_at
            FROM history
            WHERE text LIKE ? ESCAPE '\' OR COALESCE(source_app, '') LIKE ? ESCAPE '\'
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
            "#,
        )
        .bind(&pattern)
        .bind(&pattern)
        .bind(limit)
        .bind(offset)
        .fetch_all(pool)
        .await?;

        Ok((map_history_rows(rows)?, total))
    } else {
        let (total,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM history")
            .fetch_one(pool)
            .await?;

        let rows: Vec<HistoryRow> = sqlx::query_as(
            r#"
            SELECT id, text, source_app, provider, word_count, char_count, created_at
            FROM history
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
            "#,
        )
        .bind(limit)
        .bind(offset)
        .fetch_all(pool)
        .await?;

        Ok((map_history_rows(rows)?, total))
    }
}

#[derive(sqlx::FromRow)]
struct HistoryRow {
    id: String,
    text: String,
    source_app: Option<String>,
    provider: String,
    word_count: i64,
    char_count: i64,
    created_at: String,
}

pub async fn delete(pool: &SqlitePool, id: &str) -> Result<()> {
    sqlx::query("DELETE FROM history WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn delete_all(pool: &SqlitePool) -> Result<()> {
    sqlx::query("DELETE FROM history").execute(pool).await?;
    // Reclaim and zero out freelist pages so deleted transcript bytes do not
    // linger in raw history.db files after a wipe.
    sqlx::query("VACUUM").execute(pool).await?;
    Ok(())
}

/// Deletes oldest entries so at most `max` rows remain.
pub async fn prune(pool: &SqlitePool, max: usize) -> Result<()> {
    sqlx::query(
        "DELETE FROM history WHERE id NOT IN (
             SELECT id FROM history ORDER BY created_at DESC LIMIT ?
         )",
    )
    .bind(max as i64)
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .connect("sqlite::memory:")
            .await
            .unwrap();
        create_schema(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn test_insert_and_list() {
        let pool = test_pool().await;
        insert(&pool, "hello world", None, "whisper").await.unwrap();
        let entries = list(&pool, 10).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].text, "hello world");
    }

    #[tokio::test]
    async fn test_delete_entry() {
        let pool = test_pool().await;
        let entry = insert(&pool, "to delete", None, "whisper").await.unwrap();
        delete(&pool, &entry.id).await.unwrap();
        let entries = list(&pool, 10).await.unwrap();
        assert_eq!(entries.len(), 0);
    }

    #[tokio::test]
    async fn test_delete_all() {
        let pool = test_pool().await;
        insert(&pool, "one", None, "whisper").await.unwrap();
        insert(&pool, "two", None, "whisper").await.unwrap();
        insert(&pool, "three", None, "whisper").await.unwrap();
        delete_all(&pool).await.unwrap();
        let entries = list(&pool, 10).await.unwrap();
        assert_eq!(entries.len(), 0);
    }

    #[tokio::test]
    async fn test_prune_keeps_newest() {
        let pool = test_pool().await;
        for i in 0..5 {
            insert(&pool, &format!("entry {i}"), None, "whisper").await.unwrap();
        }
        prune(&pool, 3).await.unwrap();
        let entries = list(&pool, 10).await.unwrap();
        assert_eq!(entries.len(), 3);
    }

    #[tokio::test]
    async fn test_insert_returns_entry() {
        let pool = test_pool().await;
        let entry = insert(&pool, "check me", Some("Safari"), "whisper").await.unwrap();
        assert_eq!(entry.text, "check me");
        assert!(!entry.id.is_empty());
        assert_eq!(entry.source_app.as_deref(), Some("Safari"));
    }

    #[tokio::test]
    async fn test_list_page_paginates_and_searches() {
        let pool = test_pool().await;
        for i in 0..7 {
            let app = if i % 2 == 0 { Some("Slack") } else { Some("Notes") };
            insert(&pool, &format!("dictation item {i}"), app, "whisper")
                .await
                .unwrap();
        }
        insert(&pool, "100% literal match", Some("Mail"), "whisper")
            .await
            .unwrap();

        let (page1, total) = list_page(&pool, 3, 0, None).await.unwrap();
        assert_eq!(total, 8);
        assert_eq!(page1.len(), 3);

        let (page3, total3) = list_page(&pool, 3, 6, None).await.unwrap();
        assert_eq!(total3, 8);
        assert_eq!(page3.len(), 2);

        let (filtered, filtered_total) = list_page(&pool, 10, 0, Some("100%")).await.unwrap();
        assert_eq!(filtered_total, 1);
        assert_eq!(filtered[0].text, "100% literal match");

        let (by_app, app_total) = list_page(&pool, 10, 0, Some("Slack")).await.unwrap();
        assert_eq!(app_total, 4);
        assert_eq!(by_app.len(), 4);
    }
}
