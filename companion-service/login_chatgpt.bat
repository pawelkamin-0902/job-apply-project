@echo off
cd /d "%~dp0"
if not exist "venv\Scripts\activate.bat" (
  echo venv is missing or broken. Run setup.bat once to create it:
  echo   .\setup.bat
  exit /b 1
)
call venv\Scripts\activate.bat
python login_chatgpt.py
pause
