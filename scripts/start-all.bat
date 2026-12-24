@echo off
rem Double-click launcher for Windows. Same as running "npm run dev" in the project folder.
title Offline P2P File Sharing
cd /d "%~dp0.."

if not exist "server\node_modules" goto setup
if not exist "client\node_modules" goto setup
goto run

:setup
echo Installing dependencies (first run only)...
call npm run setup || goto failed

:run
echo Starting the signaling server (port 3001) and web client (port 5173)...
echo Open http://localhost:5173 here, or the "Network" address on other devices.
echo Press Ctrl+C to stop.
echo.
call npm run dev
goto end

:failed
echo Setup failed. Make sure Node.js 18 or newer is installed.

:end
pause
