@echo off
chcp 65001 >nul
rem W1 sign-off launcher: isolated file-authoritative profile (workbench/agent plane requires file mode).
cd /d "%~dp0"
set ELECTRON_MODE=prod
set ELECTRON_RUN_AS_NODE=
set "SIGNOFF_PROFILE=%TEMP%\gp-w1-signoff-mpuA4q\profile"
if not exist "%SIGNOFF_PROFILE%\growth-data\raw-materials.json" (
  echo Sign-off profile data not found. Check the prepared profile:
  echo %SIGNOFF_PROFILE%
  pause
  exit /b 1
)
start "" node "node_modules\electron\cli.js" . --gp-storage-mode=file --gp-user-data="%SIGNOFF_PROFILE%"
