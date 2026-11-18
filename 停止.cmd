@echo off
chcp 65001 >nul
cd /d "%~dp0"
type scripts\msg\stop-banner.txt
where node >nul 2>nul
if errorlevel 1 (
  type scripts\msg\no-node.txt
) else (
  node scripts\stop-service.mjs
)
pause >nul
