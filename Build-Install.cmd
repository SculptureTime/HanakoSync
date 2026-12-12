@echo off
cd /d "%~dp0"
call npm ci && call npm test && call npm run build:hanako
if errorlevel 1 exit /b 1
echo Installation ZIP is in release\
