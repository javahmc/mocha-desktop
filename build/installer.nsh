; Mocha Desktop installer robustness (v5.5)
; Per-user install, no admin. If an old Mocha is running (files locked ->
; "Can't initialize plug-ins directory" / extraction failures), prompt to
; close her first instead of failing cryptically.
!macro customInit
  nsExec::ExecToStack 'tasklist /FI "IMAGENAME eq MochaDesktop.exe" /NH'
  Pop $0
  Pop $1
  StrCmp $1 "" done
  StrCpy $2 $1 4
  StrCmp $2 "INFO" done
  MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "Mocha is currently running. Close her so the update can install cleanly? (Your config, models and voice stay put in AppData.)" IDOK closeHer IDCANCEL abortInstall
  closeHer:
    nsExec::Exec 'taskkill /IM MochaDesktop.exe /T /F'
    Sleep 1200
    Goto done
  abortInstall:
    Abort
  done:
!macroend
