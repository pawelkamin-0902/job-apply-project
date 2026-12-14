@echo off
cd /d "%~dp0"

if exist "venv" (
  echo Removing old venv...
  rmdir /s /q "venv" 2>nul
)

python -m venv venv
if errorlevel 1 (
  echo FAILED to create venv. Close any running companion-service or python, delete the venv folder, then retry.
  pause
  exit /b 1
)

call venv\Scripts\activate.bat
if errorlevel 1 (
  echo FAILED to activate venv.
  pause
  exit /b 1
)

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
