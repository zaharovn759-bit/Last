@echo off
rem ===== FaceID Group: local server =====
rem Camera works only on http://localhost or https, so the site is served locally.
cd /d "%~dp0"
set PORT=8000

set "PY="
where python >nul 2>nul
if not errorlevel 1 set "PY=python"
if not defined PY (
  where py >nul 2>nul
  if not errorlevel 1 set "PY=py"
)
if not defined PY (
  echo Python not found. Install it from https://www.python.org/downloads/
  pause
  exit /b 1
)

echo.
echo   Site: http://localhost:%PORT%
echo   Close this window to stop the server.
echo.
start "" "http://localhost:%PORT%/"
%PY% -m http.server %PORT% --bind 127.0.0.1
pause
