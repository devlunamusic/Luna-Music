use tauri::Manager;

mod crypto_vault;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_focus();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            crypto_vault::vault_store_audio,
            crypto_vault::vault_download_and_store_audio,
            crypto_vault::vault_download_liked_audio,
            crypto_vault::vault_read_audio,
            crypto_vault::vault_list_cached_tracks,
            crypto_vault::vault_remove_audio,
            crypto_vault::vault_cache_artwork,
            crypto_vault::vault_read_artwork,
            crypto_vault::vault_fetch_artist_image,
            crypto_vault::vault_save_lyrics,
            crypto_vault::vault_load_lyrics,
            crypto_vault::vault_save_track_meta,
            crypto_vault::vault_save_state,
            crypto_vault::vault_load_state,
            crypto_vault::vault_get_stats,
            crypto_vault::vault_purge_all,
            crypto_vault::vault_fetch_youtube_playlist,
            crypto_vault::vault_fetch_queue_suggestions,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Luna Music");
}
