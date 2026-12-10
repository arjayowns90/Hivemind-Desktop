; Hivemind Desktop - NSIS installer hooks (wired via bundle.windows.nsis.installerHooks in tauri.conf.json).
;
; Adds a "Select Installed AI CLIs" wizard page right before the Finish page. Installed CLIs are detected with
; read-only file checks only (IfFileExists / SearchPath: zero child processes, zero console windows) and pre-checked.
; On Next the choice is written to %APPDATA%\HivemindDesktop\installer_preset.json (the app's data folder, see
; defaultDataDir() in server/state_store.mjs). The file holds CLI ids only - never paths or user names - and is applied
; once on first launch (then marked "applied": true).
;
; Pure ASCII on purpose (no charset ambiguity in makensis). Standard headers are guarded so re-including them after
; Tauri's installer.nsi (which already pulls in LogicLib via x64.nsh) never produces duplicate-include warnings.

!ifndef LOGICLIB
  !include LogicLib.nsh
!endif
!ifndef NSDIALOGS_INCLUDED
  !include nsDialogs.nsh
!endif

; ---- helpers (macro definitions only; nothing is emitted until they are inserted) ----

; OUT = 1 when FILE exists.
!macro HMD_DETECT_FILE OUT FILE
  ${If} ${FileExists} "${FILE}"
    StrCpy ${OUT} 1
  ${EndIf}
!macroend

; OUT = 1 when EXE is found on PATH (SearchPath sets the error flag when it is not).
!macro HMD_DETECT_PATH OUT EXE
  ClearErrors
  SearchPath $R9 "${EXE}"
  ${IfNot} ${Errors}
    StrCpy ${OUT} 1
  ${EndIf}
!macroend

; One checkbox; detected CLIs are pre-checked and tagged "(detected)".
!macro HMD_CHECKBOX VAR DET X Y W LABEL
  ${If} ${DET} == 1
    ${NSD_CreateCheckbox} ${X} ${Y} ${W} 12u "${LABEL} (detected)"
    Pop ${VAR}
    ${NSD_Check} ${VAR}
  ${Else}
    ${NSD_CreateCheckbox} ${X} ${Y} ${W} 12u "${LABEL}"
    Pop ${VAR}
  ${EndIf}
!macroend

; Append "ID" to the JSON array body in $HmdJson when VAR is checked (comma only between items).
!macro HMD_APPEND_CLI VAR ID
  ${NSD_GetState} ${VAR} $R0
  ${If} $R0 == ${BST_CHECKED}
    ${If} $HmdJson != ""
      StrCpy $HmdJson "$HmdJson,"
    ${EndIf}
    StrCpy $HmdJson '$HmdJson"${ID}"'
  ${EndIf}
!macroend

; $APPDATA / $LOCALAPPDATA must point at the installing user's profile, whatever the install mode.
!macro HMD_USER_CONTEXT
  !if "${INSTALLMODE}" == "perMachine"
    SetShellVarContext current
  !else if "${INSTALLMODE}" == "both"
    SetShellVarContext current
  !endif
!macroend
!macro HMD_RESTORE_CONTEXT
  !if "${INSTALLMODE}" == "perMachine"
    SetShellVarContext all
  !else if "${INSTALLMODE}" == "both"
    ${If} $MultiUser.InstallMode == "AllUsers"
      SetShellVarContext all
    ${EndIf}
  !endif
!macroend

; ---- the page itself: inserted right before the Finish page (after Tauri declares $PassiveMode / $UpdateMode) ----
!macro NSIS_HOOK_PREFINISHPAGE
  Page custom CliSelectPageCreate CliSelectPageLeave

  Var HmdDialog
  Var HmdJson
  Var HmdDetAgy
  Var HmdDetClaude
  Var HmdDetCodex
  Var HmdDetQwen
  Var HmdDetCopilot
  Var HmdDetGemini
  Var HmdDetAider
  Var HmdDetOpencode
  Var HmdDetLocal
  Var HmdCbAgy
  Var HmdCbClaude
  Var HmdCbCodex
  Var HmdCbQwen
  Var HmdCbCopilot
  Var HmdCbGemini
  Var HmdCbAider
  Var HmdCbOpencode
  Var HmdCbLocal

  Function CliSelectPageCreate
    ; Silent (/S) installs never show custom pages; passive (/P) and updater (/UPDATE) installs skip it too.
    IfSilent 0 +2
      Abort
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      Abort
    ${EndIf}
    ; v1.2.2: seamless in-place upgrades (nsis/installer.nsi, HmdPageReinstall) keep the existing preset untouched.
    !ifdef HMD_INPLACE_UPGRADE
      ${If} $HmdInPlaceUpgrade = 1
        Abort
      ${EndIf}
    !endif

    !insertmacro MUI_HEADER_TEXT "Select Installed AI CLIs" "Choose the CLIs already installed on this PC to pre-configure Hivemind Desktop."

    Push $R9
    !insertmacro HMD_USER_CONTEXT
    StrCpy $HmdDetAgy 0
    StrCpy $HmdDetClaude 0
    StrCpy $HmdDetCodex 0
    StrCpy $HmdDetQwen 0
    StrCpy $HmdDetCopilot 0
    StrCpy $HmdDetGemini 0
    StrCpy $HmdDetAider 0
    StrCpy $HmdDetOpencode 0
    StrCpy $HmdDetLocal 0

    ; Read-only detection: known install locations first, then PATH.
    !insertmacro HMD_DETECT_FILE $HmdDetAgy "$LOCALAPPDATA\agy\bin\agy.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetAgy "agy.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetClaude "$PROFILE\.local\bin\claude.exe"
    !insertmacro HMD_DETECT_FILE $HmdDetClaude "$LOCALAPPDATA\Programs\claude\claude.exe"
    !insertmacro HMD_DETECT_FILE $HmdDetClaude "$APPDATA\npm\claude.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetClaude "claude.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetClaude "claude.cmd"

    !insertmacro HMD_DETECT_FILE $HmdDetCodex "$APPDATA\npm\codex.cmd"
    !insertmacro HMD_DETECT_FILE $HmdDetCodex "$LOCALAPPDATA\Programs\codex\codex.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetCodex "codex.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetCodex "codex.cmd"

    !insertmacro HMD_DETECT_FILE $HmdDetQwen "$APPDATA\npm\qwen.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetQwen "qwen.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetQwen "qwen.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetCopilot "$APPDATA\npm\copilot.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetCopilot "copilot.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetCopilot "copilot.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetGemini "$APPDATA\npm\gemini.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetGemini "gemini.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetGemini "gemini.exe"

    !insertmacro HMD_DETECT_PATH $HmdDetAider "aider.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetOpencode "$APPDATA\npm\opencode.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetOpencode "opencode.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetOpencode "opencode.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetLocal "$LOCALAPPDATA\Programs\Ollama\ollama.exe"
    !insertmacro HMD_DETECT_FILE $HmdDetLocal "$LOCALAPPDATA\Programs\LM Studio\LM Studio.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetLocal "ollama.exe"
    !insertmacro HMD_RESTORE_CONTEXT
    Pop $R9

    nsDialogs::Create 1018
    Pop $HmdDialog
    ${If} $HmdDialog == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 12u "Detected CLIs are already checked. Tick any others you want Hivemind Desktop to use."
    Pop $R0

    ; Two columns of CLIs, then Local Models on its own full-width row.
    !insertmacro HMD_CHECKBOX $HmdCbAgy $HmdDetAgy 0 18u 146u "Antigravity CLI (agy)"
    !insertmacro HMD_CHECKBOX $HmdCbClaude $HmdDetClaude 0 33u 146u "Claude Code"
    !insertmacro HMD_CHECKBOX $HmdCbCodex $HmdDetCodex 0 48u 146u "Codex CLI"
    !insertmacro HMD_CHECKBOX $HmdCbQwen $HmdDetQwen 0 63u 146u "Qwen Code"
    !insertmacro HMD_CHECKBOX $HmdCbCopilot $HmdDetCopilot 0 78u 146u "GitHub Copilot CLI"
    !insertmacro HMD_CHECKBOX $HmdCbGemini $HmdDetGemini 150u 18u 146u "Gemini CLI"
    !insertmacro HMD_CHECKBOX $HmdCbAider $HmdDetAider 150u 33u 146u "Aider"
    !insertmacro HMD_CHECKBOX $HmdCbOpencode $HmdDetOpencode 150u 48u 146u "OpenCode"
    !insertmacro HMD_CHECKBOX $HmdCbLocal $HmdDetLocal 0 93u 100% "Local Models - Ollama / LM Studio"

    ${NSD_CreateLabel} 0 112u 100% 26u "Selected CLIs are automatically configured on first launch. Any CLI that still needs signing in will show a 1-click sign-in prompt inside Hivemind Desktop."
    Pop $R0

    nsDialogs::Show
  FunctionEnd

  Function CliSelectPageLeave
    Push $R0
    Push $R1
    Push $R2

    StrCpy $HmdJson ""
    !insertmacro HMD_APPEND_CLI $HmdCbAgy "agy"
    !insertmacro HMD_APPEND_CLI $HmdCbClaude "claude"
    !insertmacro HMD_APPEND_CLI $HmdCbCodex "codex"
    !insertmacro HMD_APPEND_CLI $HmdCbQwen "qwen"
    !insertmacro HMD_APPEND_CLI $HmdCbCopilot "copilot"
    !insertmacro HMD_APPEND_CLI $HmdCbGemini "gemini"
    !insertmacro HMD_APPEND_CLI $HmdCbAider "aider"
    !insertmacro HMD_APPEND_CLI $HmdCbOpencode "opencode"

    ${NSD_GetState} $HmdCbLocal $R0
    ${If} $R0 == ${BST_CHECKED}
      StrCpy $R1 "true"
    ${Else}
      StrCpy $R1 "false"
    ${EndIf}

    ; Pure-ASCII JSON (valid UTF-8). A failed write is skipped silently: the app then just starts with its defaults.
    !insertmacro HMD_USER_CONTEXT
    CreateDirectory "$APPDATA\HivemindDesktop"
    ClearErrors
    FileOpen $R2 "$APPDATA\HivemindDesktop\installer_preset.json" w
    ${IfNot} ${Errors}
      FileWrite $R2 '{"version":1,"applied":false,"selectedClis":[$HmdJson],"localModels":$R1}$\r$\n'
      FileClose $R2
    ${EndIf}
    !insertmacro HMD_RESTORE_CONTEXT

    Pop $R2
    Pop $R1
    Pop $R0
  FunctionEnd
!macroend
