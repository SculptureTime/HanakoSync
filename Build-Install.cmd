@echo off
cd /d "%~dp0"
echo Legacy local SDK extraction is disabled. See docs/official-v2-self-check.md.
node scripts/check-release.mjs
exit /b 1
