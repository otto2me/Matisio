!macro NSIS_HOOK_POSTINSTALL
  CreateShortcut "$SMPROGRAMS\Matisio.lnk" "$INSTDIR\matisio.exe" "" "$INSTDIR\matisio.exe" 0
  !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\Matisio.lnk"
!macroend
