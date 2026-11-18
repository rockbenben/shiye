@echo off
chcp 65001 >nul
cd /d "%~dp0"

REM --------------------------------------------------------------------
REM  Windows launcher -- double-click it.
REM
REM  TWO RULES, both measured the hard way (see 365/031). Keep them.
REM
REM  1) This file MUST be CRLF. (.gitattributes pins *.cmd eol=crlf.)
REM     With LF, cmd.exe eats the first character or two of every line:
REM     `chcp 65001` becomes "'5001' is not recognized". The server still
REM     comes up, but the window fills with errors and a non-technical
REM     user reads that as "broken".
REM
REM  2) This file MUST stay ASCII-only -- comments included. cmd.exe reads
REM     a batch file in fixed-size blocks; a multi-byte UTF-8 character
REM     straddling a block boundary gets split and the rest of that line
REM     is executed as a command. It depends on byte offsets, so adding
REM     one comment line can move the breakage or bring it back.
REM
REM  The Chinese lives in scripts\msg\*.txt (UTF-8), printed with `type`.
REM  `type` never goes through the batch parser -- it streams bytes to a
REM  console that `chcp 65001` already set to UTF-8.
REM --------------------------------------------------------------------

type scripts\msg\banner.txt

where node >nul 2>nul
if errorlevel 1 (
  type scripts\msg\no-node.txt
  pause
  exit /b 1
)

set "SHIYE_SOURCE_LAUNCH=1"
set "NEED_BUILD=1"
set "BUILD_MSG=scripts\msg\rebuild.txt"
node scripts\needs-build.mjs
if "%ERRORLEVEL%"=="2" set "BUILD_MSG=scripts\msg\first-run.txt"
if "%ERRORLEVEL%"=="0" set "NEED_BUILD=0"

if "%NEED_BUILD%"=="1" (
  type "%BUILD_MSG%"
  call npm run go
) else (
  type scripts\msg\starting.txt
  call npm start
)

REM errorlevel 0 here means npm's own process exited cleanly on its own --
REM there are two such paths today: index.js found another instance already
REM running and exited 0 without ever binding (it printed its own line), or
REM the server was shut down through the stop script, which closes the
REM listener and exits 0 (that window printed the result). Neither wants
REM anything printed on top of it. Any other exit code means the server ran
REM and then died -- taskkill, Ctrl+C, closing this window, or a real crash
REM -- and npm can't tell those apart, so ended.txt says so honestly instead
REM of guessing.
REM
REM NOT "if errorlevel 1": that means "errorlevel >= 1", a SIGNED compare,
REM and abnormal termination hands out negative codes -- Ctrl+C is
REM STATUS_CONTROL_C_EXIT = 0xC000013A = -1073741510, an access violation
REM is 0xC0000005 = -1073741819. Both are less than 1, so "errorlevel 1"
REM takes the wrong branch and a real crash prints nothing but "press any
REM key". Test for "not exactly zero" instead.
if not "%ERRORLEVEL%"=="0" (
  type scripts\msg\ended.txt
)
type scripts\msg\press-key.txt
pause >nul
