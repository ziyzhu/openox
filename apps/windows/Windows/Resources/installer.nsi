Unicode true
ManifestDPIAware true
SetCompressor /SOLID lzma
SetCompressorDictSize 32
RequestExecutionLevel user

!ifndef NAME
  !define NAME "OpenOx"
!endif
!ifndef DATA
  !define DATA "Ox"
!endif
!ifndef PROTOCOL
  !define PROTOCOL "openox-windows"
!endif
!define EXECUTABLE "OpenOx.exe"
!define UNINSTALLER "Uninstall OpenOx.exe"
!define REGISTRATION "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NAME}"

!ifndef DOCUMENT
  !define DOCUMENT "OpenOx.Document"
!endif
!define STAGING "$INSTDIR\.update"
!define PREVIOUS "$INSTDIR\.previous"

!include "LogicLib.nsh"
!include "WinMessages.nsh"
!include "WinVer.nsh"

Name "${NAME}"
Caption "${NAME} Setup"
UninstallCaption "Uninstall ${NAME}"
BrandingText " "
SubCaption 3 " "
SubCaption 4 " "
UninstallSubCaption 1 " "
UninstallSubCaption 2 " "
XPStyle on
Icon "${SOURCE}\resources\app\desktop.ico"
UninstallIcon "${SOURCE}\resources\app\desktop.ico"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
InstallDirRegKey HKCU "${REGISTRATION}" "InstallLocation"
ShowInstDetails nevershow
ShowUninstDetails nevershow
AutoCloseWindow true

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "OpenOx"
VIAddVersionKey "CompanyName" "OpenOx"
VIAddVersionKey "FileDescription" "OpenOx Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "OpenOx contributors. Apache License 2.0."

Page instfiles "" ShowProgress
UninstPage instfiles "" un.ShowProgress
LoadLanguageFile "${NSISDIR}\Contrib\Language files\English.nlf"

!define SURFACE "F4F4EF"
!define INK "1B1E1B"
!define MUTED "686E69"
!define ACCENT 0x00A5FF

!macro SCALE OUT VALUE
  IntOp ${OUT} ${VALUE} * $9
  IntOp ${OUT} ${OUT} / 96
!macroend

!macro PLACE HANDLE X Y W H
  !insertmacro SCALE $1 ${X}
  !insertmacro SCALE $2 ${Y}
  !insertmacro SCALE $3 ${W}
  !insertmacro SCALE $4 ${H}
  System::Call 'user32::SetWindowPos(p ${HANDLE}, p 0, i r1, i r2, i r3, i r4, i 0x54)'
!macroend

!macro LABEL PARENT TEXT X Y W H SIZE WEIGHT COLOR
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "${TEXT}", i 0x50000080, i 0, i 0, i 0, i 0, p ${PARENT}, p 0, p 0, p 0) p .r5'
  CreateFont $6 "Segoe UI" ${SIZE} ${WEIGHT}
  SendMessage $5 ${WM_SETFONT} $6 1
  SetCtlColors $5 ${COLOR} ${SURFACE}
  !insertmacro PLACE $5 ${X} ${Y} ${W} ${H}
!macroend

!macro PROGRESS_PAGE PREFIX HEADING NOTE
Function ${PREFIX}ShowProgress
  System::Call 'user32::GetDpiForWindow(p $HWNDPARENT) i .r9'
  FindWindow $8 "#32770" "" $HWNDPARENT
  StrCpy $0 0
  ${DoWhile} $0 < 1300
    GetDlgItem $1 $HWNDPARENT $0
    ShowWindow $1 ${SW_HIDE}
    GetDlgItem $1 $8 $0
    ${If} $0 <> 1004
      ShowWindow $1 ${SW_HIDE}
    ${EndIf}
    IntOp $0 $0 + 1
  ${Loop}
  ShowWindow $8 ${SW_SHOW}
  SetCtlColors $HWNDPARENT "" ${SURFACE}
  SetCtlColors $8 "" ${SURFACE}
  !insertmacro SCALE $1 400
  !insertmacro SCALE $2 148
  System::Call '*(i 0, i 0, i r1, i r2) p .r7'
  System::Call 'user32::GetWindowLongW(p $HWNDPARENT, i -16) i .r3'
  System::Call 'user32::AdjustWindowRectExForDpi(p r7, i r3, i 0, i 1, i r9)'
  System::Call '*$7(i .r1, i .r2, i .r3, i .r4)'
  System::Free $7
  IntOp $3 $3 - $1
  IntOp $4 $4 - $2
  System::Call 'user32::GetSystemMetrics(i 0) i .r1'
  System::Call 'user32::GetSystemMetrics(i 1) i .r2'
  IntOp $1 $1 - $3
  IntOp $1 $1 / 2
  IntOp $2 $2 - $4
  IntOp $2 $2 / 2
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r1, i r2, i r3, i r4, i 0x14)'
  !insertmacro PLACE $8 0 0 400 148
  InitPluginsDir
  File "/oname=$PLUGINSDIR\app.ico" "${SOURCE}\resources\app\desktop.ico"
  !insertmacro SCALE $1 48
  System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\app.ico", i 1, i r1, i r1, i 0x10) p .r7'
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i 0x50000043, i 0, i 0, i 0, i 0, p r8, p 0, p 0, p 0) p .r5'
  SetCtlColors $5 "" ${SURFACE}
  !insertmacro PLACE $5 28 28 48 48
  SendMessage $5 0x0170 $7 0
  !insertmacro LABEL $8 "${HEADING}" 92 28 280 28 13 600 ${INK}
  !insertmacro LABEL $8 "${NOTE}" 92 56 280 22 9 400 ${MUTED}
  GetDlgItem $5 $8 1004
  System::Call 'uxtheme::SetWindowTheme(p r5, w "", w "")'
  System::Call 'user32::SetWindowLongW(p r5, i -20, i 0)'
  System::Call 'user32::SetWindowLongW(p r5, i -16, i 0x50000001)'
  SendMessage $5 0x0409 0 ${ACCENT}
  SendMessage $5 0x2001 0 0xD8DEDE
  !insertmacro PLACE $5 28 104 344 6
  SetDetailsPrint none
FunctionEnd
!macroend
!insertmacro PROGRESS_PAGE "" "Installing OpenOx" "OpenOx opens when this finishes."
!insertmacro PROGRESS_PAGE "un." "Removing OpenOx" "Your conversations, files and settings stay on this PC."

!macro CLOSE_APP PREFIX
Function ${PREFIX}FindApp
  System::Call 'user32::FindWindowExW(p -3, p 0, w "Chrome_MessageWindow", w "$APPDATA\${DATA}") p .r0'
FunctionEnd

Function ${PREFIX}CloseApp
  Call ${PREFIX}FindApp
  ${If} $0 P= 0
    Return
  ${EndIf}
  MessageBox MB_OKCANCEL|MB_ICONINFORMATION "OpenOx is open and needs to close before Setup can continue." /SD IDOK IDOK close
  SetErrorLevel 1
  Quit
  close:
  System::Call 'user32::GetWindowThreadProcessId(p r0, *i .r1)'
  ${If} ${FileExists} "$INSTDIR\${EXECUTABLE}"
    ExecWait '"$INSTDIR\${EXECUTABLE}" --quit'
    ${ForEach} $2 1 40 + 1
      Call ${PREFIX}FindApp
      ${If} $0 P= 0
        ${ExitFor}
      ${EndIf}
      Sleep 200
    ${Next}
  ${EndIf}
  Call ${PREFIX}FindApp
  ${If} $0 P<> 0
    System::Call 'kernel32::OpenProcess(i 0x100001, i 0, i r1) p .r3'
    System::Call 'kernel32::TerminateProcess(p r3, i 0)'
    System::Call 'kernel32::WaitForSingleObject(p r3, i 5000)'
    System::Call 'kernel32::CloseHandle(p r3)'
  ${EndIf}
  Sleep 500
FunctionEnd
!macroend
!insertmacro CLOSE_APP ""
!insertmacro CLOSE_APP "un."

Function .onInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "OpenOx needs Windows 10 or later." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Function un.onInit
  MessageBox MB_OKCANCEL|MB_ICONQUESTION "Remove OpenOx from this PC? Your conversations, files and settings stay." /SD IDOK IDOK remove
  Quit
  remove:
FunctionEnd

Function .onInstSuccess
  IfSilent done
  Exec '"$INSTDIR\${EXECUTABLE}"'
  done:
FunctionEnd

!macro REGISTER_TYPE EXTENSION
  WriteRegStr HKCU "Software\Classes\${EXTENSION}\OpenWithProgids" "${DOCUMENT}" ""
  ReadRegStr $0 HKCR "${EXTENSION}" ""
  ${If} $0 == ""
    WriteRegStr HKCU "Software\Classes\${EXTENSION}" "" "${DOCUMENT}"
  ${EndIf}
!macroend

!macro UNREGISTER_TYPE EXTENSION
  DeleteRegValue HKCU "Software\Classes\${EXTENSION}\OpenWithProgids" "${DOCUMENT}"
  DeleteRegKey /ifempty HKCU "Software\Classes\${EXTENSION}\OpenWithProgids"
  ReadRegStr $0 HKCU "Software\Classes\${EXTENSION}" ""
  ${If} $0 == "${DOCUMENT}"
    DeleteRegValue HKCU "Software\Classes\${EXTENSION}" ""
  ${EndIf}
  DeleteRegKey /ifempty HKCU "Software\Classes\${EXTENSION}"
!macroend

!macro DOCUMENT_TYPES ACTION
  !insertmacro ${ACTION} ".skill"
  !insertmacro ${ACTION} ".service"
  !insertmacro ${ACTION} ".conversation"
  !insertmacro ${ACTION} ".chat"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro ITEMS ACTION
  !insertmacro ${ACTION} "resources"
  !insertmacro ${ACTION} "locales"
  !define ITEM ${ACTION}
  !include "${FILES}"
  !undef ITEM
  !insertmacro ${ACTION} "${UNINSTALLER}"
!macroend

!macro REMOVE_ITEM NAME
  RMDir /r "$INSTDIR\${NAME}"
  Delete "$INSTDIR\${NAME}"
!macroend

!macro SET_ASIDE NAME
  ${If} ${FileExists} "$INSTDIR\${NAME}"
    Rename "$INSTDIR\${NAME}" "${PREVIOUS}\${NAME}"
  ${EndIf}
!macroend

!macro MOVE_IN NAME
  Rename "${STAGING}\${NAME}" "$INSTDIR\${NAME}"
!macroend

!macro PUT_BACK NAME
  ${If} ${FileExists} "${PREVIOUS}\${NAME}"
    !insertmacro REMOVE_ITEM "${NAME}"
    Rename "${PREVIOUS}\${NAME}" "$INSTDIR\${NAME}"
  ${ElseIf} ${FileExists} "$INSTDIR\${NAME}"
    Rename "$INSTDIR\${NAME}" "${STAGING}\${NAME}"
  ${EndIf}
!macroend

!macro REMOVE_FILES
  !insertmacro ITEMS REMOVE_ITEM
  RMDir /r "${STAGING}"
  RMDir /r "${PREVIOUS}"
!macroend

!macro UNCHANGED MESSAGE
  ${If} ${FileExists} "${PREVIOUS}"
    !insertmacro ITEMS PUT_BACK
  ${EndIf}
  SetOutPath "$INSTDIR"
  RMDir /r "${STAGING}"
  RMDir "${PREVIOUS}"
  MessageBox MB_OK|MB_ICONSTOP "${MESSAGE}" /SD IDOK
  SetErrorLevel 2
  Quit
!macroend

Section
  Call CloseApp
  SetOutPath "$INSTDIR"
  Delete "${STAGING}"
  RMDir /r "${STAGING}"
  RMDir /r "${PREVIOUS}"
  ClearErrors
  SetOutPath "${STAGING}"
  File /nonfatal /r "${SOURCE}\*.*"
  WriteUninstaller "${STAGING}\${UNINSTALLER}"
  ${If} ${Errors}
    !insertmacro UNCHANGED "OpenOx couldn't finish installing, so nothing was changed. Free some disk space or restart your PC, then run this installer again."
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${EXECUTABLE}"
    ClearErrors
    FileOpen $0 "$INSTDIR\${EXECUTABLE}" a
    ${IfNot} ${Errors}
      FileClose $0
    ${EndIf}
  ${EndIf}
  ${IfNot} ${Errors}
    CreateDirectory "${PREVIOUS}"
    !insertmacro ITEMS SET_ASIDE
  ${EndIf}
  ${If} ${Errors}
    !insertmacro UNCHANGED "OpenOx is still in use, so nothing was changed. Restart your PC and run this installer again."
  ${EndIf}
  ClearErrors
  !insertmacro ITEMS MOVE_IN
  ${If} ${Errors}
    !insertmacro UNCHANGED "OpenOx couldn't finish installing, so nothing was changed. Restart your PC and run this installer again."
  ${EndIf}
  SetOutPath "$INSTDIR"
  RMDir /r "${STAGING}"
  RMDir /r "${PREVIOUS}"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${EXECUTABLE}"
  ReadRegStr $0 HKCU "${REGISTRATION}" "DisplayVersion"
  ${If} $0 == ""
    CreateShortcut "$DESKTOP\${NAME}.lnk" "$INSTDIR\${EXECUTABLE}"
  ${EndIf}
  WriteRegStr HKCU "${REGISTRATION}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${REGISTRATION}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${REGISTRATION}" "Publisher" "OpenOx"
  WriteRegStr HKCU "${REGISTRATION}" "DisplayIcon" "$INSTDIR\${EXECUTABLE}"
  WriteRegStr HKCU "${REGISTRATION}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REGISTRATION}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
  WriteRegStr HKCU "${REGISTRATION}" "QuietUninstallString" '"$INSTDIR\${UNINSTALLER}" /S'
  WriteRegDWORD HKCU "${REGISTRATION}" "EstimatedSize" ${SIZE}
  WriteRegDWORD HKCU "${REGISTRATION}" "NoModify" 1
  WriteRegDWORD HKCU "${REGISTRATION}" "NoRepair" 1
  WriteRegStr HKCU "Software\Classes\${DOCUMENT}" "" "OpenOx document"
  WriteRegStr HKCU "Software\Classes\${DOCUMENT}\DefaultIcon" "" "$INSTDIR\${EXECUTABLE},0"
  WriteRegStr HKCU "Software\Classes\${DOCUMENT}\shell\open\command" "" '"$INSTDIR\${EXECUTABLE}" "%1"'
  !insertmacro DOCUMENT_TYPES REGISTER_TYPE
SectionEnd

Section "Uninstall"
  Call un.CloseApp
  !insertmacro REMOVE_FILES
  SetOutPath "$TEMP"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$DESKTOP\${NAME}.lnk"
  ReadRegStr $0 HKCU "Software\Classes\${PROTOCOL}\shell\open\command" ""
  StrLen $1 '"$INSTDIR\'
  StrCpy $0 $0 $1
  ${If} $0 == '"$INSTDIR\'
    DeleteRegKey HKCU "Software\Classes\${PROTOCOL}"
  ${EndIf}
  ReadRegStr $0 HKCU "Software\Classes\${DOCUMENT}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${EXECUTABLE}" "%1"'
    !insertmacro DOCUMENT_TYPES UNREGISTER_TYPE
    DeleteRegKey HKCU "Software\Classes\${DOCUMENT}"
  ${EndIf}
  DeleteRegKey HKCU "${REGISTRATION}"
SectionEnd
