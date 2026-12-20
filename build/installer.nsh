!macro customInstall
  DetailPrint "Ledax Client: downloading and installing Java 21..."
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\java-install.ps1"'
  Pop $0
  StrCmp $0 "0" ledax_java_ok ledax_java_failed
  ledax_java_failed:
    DetailPrint "Java 21 could not be installed during setup. The launcher can retry it from Settings."
    MessageBox MB_ICONEXCLAMATION|MB_OK "Не удалось автоматически установить Java 21. Установка Ledax Client продолжится. Открой настройки лаунчера и нажми «Скачать Java 21». Проверь подключение к интернету."
    Goto ledax_java_done
  ledax_java_ok:
    DetailPrint "Java 21 installed successfully."
  ledax_java_done:
!macroend
