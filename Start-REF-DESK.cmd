@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to start REF DESK.
  pause
  exit /b 1
)
node server.cjs --edge
if errorlevel 1 pause
