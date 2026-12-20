@echo off
rem Launched by scheduled task "eCloset" (SYSTEM, at startup). Settings come from install.ps1's env.cmd.
if "%ECLOSET_STATE%"=="" set ECLOSET_STATE=C:\homelab\ecloset-gate
call "%ECLOSET_STATE%\env.cmd"
rem A hard-killed gate can leave the wardrobe app holding its port; clear any leftover first.
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -like '*ecloset\runtime\server.py*' -and $_.CommandLine -notlike '*--prepare-only*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
"%ECLOSET_NODE%" "%~dp0gate.mjs" >nul 2>> "%ECLOSET_STATE%\task.log"
