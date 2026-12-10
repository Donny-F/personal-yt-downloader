@echo off
setlocal EnableExtensions

chcp 65001 >nul 2>&1
title Personal YT Downloader

set "NO_PAUSE=0"
for %%A in (%*) do (
    if /I "%%~A"=="-NoPause" set "NO_PAUSE=1"
    if /I "%%~A"=="--no-pause" set "NO_PAUSE=1"
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [Personal YT Downloader] Startup exited with code %EXIT_CODE%.
    echo Check the error message above, resolve the issue, and run start.bat again.
    if "%NO_PAUSE%"=="0" (
        echo.
        pause
    )
)

exit /b %EXIT_CODE%
