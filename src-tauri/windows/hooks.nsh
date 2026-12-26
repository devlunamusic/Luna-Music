!macro NSIS_HOOK_POSTUNINSTALL
  MessageBox MB_YESNO|MB_ICONQUESTION "Do you also want to delete your Luna Music local data (liked songs, playlists, search history, listening stats, AutoMix transitions, and cached downloads)?$\r$\n$\r$\nChoose No to keep your data for future installs." /SD IDNO IDYES delete_user_data IDNO keep_user_data

  delete_user_data:
    RMDir /r "$LOCALAPPDATA\Luna Music\LunaMusic"
    RMDir /r "$LOCALAPPDATA\LunaMusic"
    RMDir "$LOCALAPPDATA\Luna Music"
    RMDir /r "$LOCALAPPDATA\com.lunamusic.desktop"
    RMDir /r "$APPDATA\com.lunamusic.desktop"

  keep_user_data:
    RMDir "$INSTDIR"
!macroend
