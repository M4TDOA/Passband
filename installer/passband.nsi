Unicode true
!include MUI2.nsh
!define VER "2.4.0"
!define UN "Software\Microsoft\Windows\CurrentVersion\Uninstall\Passband"
Name "Passband"
BrandingText "Passband by M4TDOA"
OutFile "..\dist\Passband-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\Passband"
RequestExecutionLevel user
SetCompressor /SOLID lzma
!define MUI_ICON "..\icons\icon.ico"
!define MUI_UNICON "..\icons\icon.ico"
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Passband is installed"
!define MUI_FINISHPAGE_RUN "$INSTDIR\Passband.exe"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Section
  ; Close a running copy first. Closing also returns it to safe levels.
  FindWindow $0 "" "Passband"
  StrCmp $0 0 +3
    SendMessage $0 16 0 0 /TIMEOUT=3000
    Sleep 1500
  ; With passthrough on, closing only hides it in the tray. By now it is at safe levels.
  nsExec::Exec 'taskkill /F /IM Passband.exe'
  Pop $0
  Sleep 300
  SetOutPath $INSTDIR
  File "..\dist\Passband\Passband.exe"
  File "..\dist\Passband\WebView2Loader.dll"
  File "..\dist\Passband\PassbandVst.exe"
  File "..\dist\Passband\Licenses.txt"
  File "..\dist\Passband\GPL-2.0.txt"
  ; Only in the offline setup. Without it, Passband downloads the official file and checks it.
  File /nonfatal "..\dist\Passband\EqualizerAPO-x64-1.4.2.exe"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Passband.lnk" "$INSTDIR\Passband.exe"
  WriteRegStr HKCU "${UN}" "DisplayName" "Passband"
  WriteRegStr HKCU "${UN}" "Publisher" "M4TDOA"
  WriteRegStr HKCU "${UN}" "DisplayVersion" "${VER}"
  WriteRegStr HKCU "${UN}" "DisplayIcon" "$INSTDIR\Passband.exe"
  WriteRegStr HKCU "${UN}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UN}" "NoModify" 1
  WriteRegDWORD HKCU "${UN}" "NoRepair" 1
  ; Last, because the engine may ask for a restart.
  SetDetailsView show
  DetailPrint "Installing the audio engine (Equalizer APO). This may take a minute."
  DetailPrint "Approve the Windows prompt, then select your devices in the Device Selector window."
  ExecWait '"$INSTDIR\Passband.exe" --install-engine' $1
  StrCmp $1 0 engineok
  StrCpy $2 "The audio engine could not be installed."
  StrCmp $1 1 0 +2
    StrCpy $2 "The audio engine could not be downloaded."
  StrCmp $1 2 0 +2
    StrCpy $2 "The audio engine file failed verification and was not run."
  StrCmp $1 3 0 +2
    StrCpy $2 "Administrator permission was declined. The audio engine was not installed."
  StrCmp $1 5 0 +2
    StrCpy $2 "This computer has an ARM processor and requires the ARM64 version of Equalizer APO."
  DetailPrint "$2"
  MessageBox MB_OK|MB_ICONEXCLAMATION "$2$\r$\n$\r$\nPassband is installed. To try again, open Passband and select Install audio engine." /SD IDOK
  Goto enginedone
  engineok:
  DetailPrint "The audio engine is installed."
  ; No longer needed. It stays only if the install failed, so the app can retry offline.
  Delete "$INSTDIR\EqualizerAPO-x64-1.4.2.exe"
  enginedone:
SectionEnd
Section Uninstall
  nsExec::Exec 'taskkill /F /IM Passband.exe'
  Pop $0
  ; Empty our file so the EQ stops. The Include line in config.txt is harmless and is left alone.
  SetRegView 64
  ReadRegStr $0 HKLM "SOFTWARE\EqualizerAPO" "ConfigPath"
  StrCmp $0 "" done
  IfFileExists "$0\passband.txt" 0 done
    FileOpen $1 "$0\passband.txt" w
    FileWrite $1 "# Passband was uninstalled$\r$\n"
    FileClose $1
    ; Windows audio may hold the mic plugin for a moment after the config is emptied.
    Sleep 1500
    RMDir /r "$0\passband"
  done:
  IfFileExists "$APPDATA\ca.m4tdoa.passband\engine-by-passband" 0 keepengine
  ReadRegStr $0 HKLM "SOFTWARE\EqualizerAPO" "InstallPath"
  StrCmp $0 "" keepengine
  MessageBox MB_YESNO|MB_ICONQUESTION "Do you also want to remove the audio engine (Equalizer APO)? Select No if another application, such as Peace, uses it." /SD IDNO IDNO keepengine
    ExecShell "runas" "$0\Uninstall.exe"
    Delete "$APPDATA\ca.m4tdoa.passband\engine-by-passband"
  keepengine:
  Delete "$INSTDIR\Passband.exe"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\PassbandVst.exe"
  Delete "$INSTDIR\Licenses.txt"
  Delete "$INSTDIR\GPL-2.0.txt"
  Delete "$INSTDIR\EqualizerAPO-x64-1.4.2.exe"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\Passband.lnk"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Passband"
  DeleteRegKey HKCU "${UN}"
SectionEnd
