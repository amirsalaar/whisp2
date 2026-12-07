use tauri::State;

use crate::history::models::HistoryEntry;
use crate::history::store;
use crate::AppState;

#[derive(serde::Serialize)]
pub struct HistoryPage {
    pub entries: Vec<HistoryEntry>,
    pub total: i64,
}

#[tauri::command]
pub async fn get_history(
    state: State<'_, AppState>,
    limit: Option<i64>,
) -> Result<Vec<HistoryEntry>, String> {
    store::list(&state.db, limit.unwrap_or(100))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_history_page(
    state: State<'_, AppState>,
    limit: Option<i64>,
    offset: Option<i64>,
    query: Option<String>,
) -> Result<HistoryPage, String> {
    let (entries, total) = store::list_page(
        &state.db,
        limit.unwrap_or(50),
        offset.unwrap_or(0),
        query.as_deref(),
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(HistoryPage { entries, total })
}

#[tauri::command]
pub async fn delete_history_entry(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    store::delete(&state.db, &id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_history(state: State<'_, AppState>) -> Result<(), String> {
    store::delete_all(&state.db)
        .await
        .map_err(|e| e.to_string())
}
