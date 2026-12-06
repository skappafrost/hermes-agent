@echo off
rem AgentMemory engine autostart (iii engine + worker, REST 127.0.0.1:3111).
rem Self-healing: if the worker exits unexpectedly, wait 30s and restart it
rem (a detached iii engine is adopted, not re-spawned).
rem Permanent stop: create file C:\Users\Ha Trung\.agentmemory\STOP then run
rem   agentmemory stop   (delete the STOP file to re-enable autostart).
rem Logs (fix 2026-11-19 P0-1): stdout/stderr piped through agentmemory-log-writer.mjs
rem   -> %USERPROFILE%\.agentmemory\engine.log (daily + 10MB rotation, 7-day retention).
rem Rollback: restore agentmemory-engine.cmd.bak-20261119-121409 beside this file.
setlocal
set "PATH=C:\Users\Ha Trung\AppData\Local\hermes\node;C:\Users\Ha Trung\AppData\Roaming\npm;C:\Users\Ha Trung\.local\bin;%PATH%"
set "AGENTMEMORY_URL=http://127.0.0.1:3111"
cd /d "C:\Users\Ha Trung\AppData\Roaming\npm\node_modules\@agentmemory\agentmemory"
:loop
if exist "C:\Users\Ha Trung\.agentmemory\STOP" exit /b 0
"C:\Users\Ha Trung\AppData\Local\hermes\node\node.exe" dist\cli.mjs 2>&1 | "C:\Users\Ha Trung\AppData\Local\hermes\node\node.exe" "C:\Users\Ha Trung\AppData\Local\hermes\scripts\agentmemory-log-writer.mjs"
if exist "C:\Users\Ha Trung\.agentmemory\STOP" exit /b 0
ping -n 31 127.0.0.1 >nul
goto loop
