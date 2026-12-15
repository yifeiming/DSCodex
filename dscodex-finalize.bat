@echo off
setlocal
cd /d "%~dp0"
echo === DSCodex setup / finalize (v1.2.1) ===
echo Repo: %CD%
echo.

echo [1/7] DeepSeek key status
node src\cli.mjs key status
echo       if it says missing, run:  node src\cli.mjs key set
echo.

echo [2/7] install - write the managed config keys + merge the model catalog
node src\cli.mjs install
if errorlevel 1 goto err
findstr /C:"deepseek/deepseek-flash" "%USERPROFILE%\.codex\dscodex-models.json" >nul && echo       catalog slug ok: deepseek/deepseek-flash
echo.

echo [3/7] sync - refresh native GPT entries in the merged catalog
node src\cli.mjs sync
if errorlevel 1 goto err
echo.

echo [4/7] restart the loopback router
node src\cli.mjs stop
node src\cli.mjs start
if errorlevel 1 goto err
echo.

echo [5/7] autostart - keeps GPT models alive if the router stops
node src\cli.mjs autostart enable
echo.

echo [6/7] doctor - all six checks must read "ok"
node src\cli.mjs doctor
if errorlevel 1 goto err
echo.

echo [7/7] status
node src\cli.mjs status
echo.
echo DONE.
echo NEXT: fully QUIT the ChatGPT / Codex desktop app, relaunch it,
echo       open a NEW task, and pick the DeepSeek model.
echo       An OLD task keeps its old model state and may still error.
pause
exit /b 0
:err
echo.
echo *** a step failed - read the message above ***
pause
exit /b 1
