; Version 0.2 installed FFmpeg in `binaries`. The installer no longer contains these files, so the
; uninstaller does not know them. They stay behind after an update from 0.2, until Cutdown has
; downloaded its own copy of FFmpeg.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    Delete "$INSTDIR\binaries\ffmpeg.exe"
    Delete "$INSTDIR\binaries\ffprobe.exe"
    ; Only removes empty folders.
    RMDir "$INSTDIR\binaries"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
