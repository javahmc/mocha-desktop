; Mocha Desktop installer robustness (v5.5, silent guard v5.5.21)
; Per-user install, no admin. If an old Mocha is running (files locked ->
; "Can't initialize plug-ins directory" / extraction failures), close her
; first instead of failing cryptically. Interactive installs ask via
; MessageBox; SILENT installs (auto-update, /S) must never block waiting
; for a click — they close her automatically (IfSilent jumps straight to
; closeHer). The app normally tears itself down before the installer
; runs, so this is only a backstop.
!macro customInit
  nsExec::ExecToStack 'tasklist /FI "IMAGENAME eq MochaDesktop.exe" /NH'
  Pop $0
  Pop $1
  StrCmp $1 "" done
  StrCpy $2 $1 4
  StrCmp $2 "INFO" done
  IfSilent closeHer
  MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "Mocha is currently running. Close her so the update can install cleanly? (Your config, models and voice stay put in AppData.)" IDOK closeHer IDCANCEL abortInstall
  closeHer:
    nsExec::Exec 'taskkill /IM MochaDesktop.exe /T /F'
    Sleep 1200
    Goto done
  abortInstall:
    Abort
  done:
!macroend
