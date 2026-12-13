!macro NSIS_HOOK_POSTUNINSTALL
  RMDir /r "$LOCALAPPDATA\Luna Music\LunaMusic"
  RMDir /r "$LOCALAPPDATA\LunaMusic"
  RMDir "$LOCALAPPDATA\Luna Music"
  RMDir "$INSTDIR"
!macroend
