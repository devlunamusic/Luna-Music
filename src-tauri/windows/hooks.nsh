!macro NSIS_HOOK_POSTUNINSTALL
  ; Never delete cached music, artwork, lyrics, or user state during an update or passive upgrade
  ${If} $UpdateMode != 1
  ${AndIf} $PassiveMode != 1
    RMDir /r "$LOCALAPPDATA\Luna Music\LunaMusic"
    RMDir /r "$LOCALAPPDATA\LunaMusic"
    RMDir "$LOCALAPPDATA\Luna Music"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
