@echo off
cd /d "%~dp0"
echo Starting Hearth at http://127.0.0.1:3000
echo Leave this window open. Closing it stops the chatbot.
start "" cmd /c "timeout /t 1 /nobreak >nul & start http://127.0.0.1:3000"
node server.js
if errorlevel 1 pause
