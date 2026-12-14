use tauri::Manager;

mod crypto_vault;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    let has_updater = serde_json::to_value(&context.config().plugins)
        .ok()
        .and_then(|v| {
            v.get("updater")
                .and_then(|u| u.get("pubkey"))
                .and_then(|p| p.as_str())
                .map(|s| !s.trim().is_empty())
        })
        .unwrap_or(false);

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_process::init());

    if has_updater {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_focus();
            }
            tauri::async_runtime::spawn(async {
                crypto_vault::prewarm_streaming_engine().await;
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                crypto_vault::prewarm_ytdlp_if_missing().await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            crypto_vault::vault_http_request,
            crypto_vault::vault_store_audio,
            crypto_vault::vault_download_and_store_audio,
            crypto_vault::vault_download_liked_audio,
            crypto_vault::vault_read_audio,
            crypto_vault::vault_list_cached_tracks,
            crypto_vault::vault_remove_audio,
            crypto_vault::vault_remove_track_audio,
            crypto_vault::vault_remove_track_artwork,
            crypto_vault::vault_remove_artist_image,
            crypto_vault::vault_remove_track_lyrics,
            crypto_vault::vault_remove_track_assets,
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
            crypto_vault::vault_fetch_home_feed,
            crypto_vault::vault_fetch_search,
            crypto_vault::vault_fetch_artist_details,
            crypto_vault::vault_open_offline_stream,
            crypto_vault::vault_prewarm_stream,
            crypto_vault::vault_resolve_stream_info,
            crypto_vault::vault_fetch_stream_blob,
            crypto_vault::vault_start_google_oauth,
            crypto_vault::vault_await_google_oauth,
            crypto_vault::vault_cancel_google_oauth,
            crypto_vault::vault_open_external_url,
        ])
        .run(context)
        .expect("error while running Luna Music");
}
