@echo off
setlocal
cd /d "%~dp0"

set "VENV=%LOCALAPPDATA%\job-apply-companion-venv"
if not exist "%VENV%\Scripts\activate.bat" (
  echo Local venv is missing. Run setup.bat once:
  echo   .\setup.bat
  echo.
  echo Expected: %VENV%
  exit /b 1
)

call "%VENV%\Scripts\activate.bat"
python run.py
