!include "LogicLib.nsh"

!macro NSIS_HOOK_POSTUNINSTALL
  ; Never delete cached music, artwork, lyrics, or user state during an update
  ${If} $UpdateMode != 1
    RMDir /r "$LOCALAPPDATA\Luna Music\LunaMusic"
    RMDir /r "$LOCALAPPDATA\LunaMusic"
    RMDir "$LOCALAPPDATA\Luna Music"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
