@echo off
setlocal
cd /d "%~dp0"

REM VMware/HGFS shared folders often block rewriting venv\Scripts\python.exe
REM (Errno 13). Keep the venv on a real local disk instead.
set "VENV=%LOCALAPPDATA%\job-apply-companion-venv"

echo Using local venv: %VENV%
echo.

if exist "%VENV%\Scripts\python.exe" (
  echo Removing old local venv...
  rmdir /s /q "%VENV%" 2>nul
)

REM Also clear the broken in-repo venv if present (ignore failures — file may be locked).
if exist "venv" (
  echo Removing broken companion-service\venv on the share (if unlocked)...
  rmdir /s /q "venv" 2>nul
)

python -m venv "%VENV%"
if errorlevel 1 (
  echo.
  echo FAILED to create venv. Close any running companion-service / python, then retry.
  echo If it still fails, delete: %VENV%
  pause
  exit /b 1
)

call "%VENV%\Scripts\activate.bat"
if errorlevel 1 (
  echo FAILED to activate venv at %VENV%
  pause
  exit /b 1
)

python -m pip install --upgrade pip
pip install -r requirements.txt
if errorlevel 1 (
  echo FAILED to install requirements.
  pause
  exit /b 1
)

playwright install chromium
echo.
echo Setup complete. Run start.bat to launch the companion service.
pause
