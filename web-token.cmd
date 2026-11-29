@echo off
setlocal

if not exist "%~dp0dist\src\daemon\web-token.js" (
    >&2 echo MultiHarnessHub has not been built. Run npm.cmd run build from the repository root first.
    exit /b 1
)

node "%~dp0dist\src\daemon\web-token.js" %*
exit /b %errorlevel%
