@echo off
setlocal EnableExtensions
rem One-click SR Fitness updater:
rem   1. Stops the background SR Fitness server cleanly
rem   2. Saves a verified pre-update backup of data\srfitness.db
rem   3. Pulls latest code from GitHub (data\ is untouched; skips cleanly if offline)
rem   4. Reinstalls packages if package-lock.json changed
rem   5. Runs safe database migrations (npm run upgrade)
rem   6. Restarts the background server silently

title SR Fitness - Update
cd /d "%~dp0.."

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 22 is not installed or not on PATH.
  pause
  exit /b 1
)

where git >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Git is not installed or not on PATH.
  pause
  exit /b 1
)

echo Stopping background SR Fitness server...
schtasks /End /TN "SRFitnessServer" >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'windows-ops\.mjs\s+run-service|src[/\\]server\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 2 /nobreak >nul

if exist "data\srfitness.db" (
  echo Saving pre-update database backup...
  node --no-warnings scripts\windows-ops.mjs backup-pre-update
  if errorlevel 1 (
    echo [ERROR] Could not back up data\srfitness.db. Close any app using it and try again.
    pause
    exit /b 1
  )
)

git rev-parse --is-inside-work-tree >nul 2>&1
if errorlevel 1 (
  echo [ERROR] This folder is not a Git repository.
  pause
  exit /b 1
)

set "BRANCH="
for /f "delims=" %%B in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "BRANCH=%%B"
if "%BRANCH%"=="" (
  echo [ERROR] Could not detect Git branch.
  pause
  exit /b 1
)
if "%BRANCH%"=="HEAD" (
  echo [ERROR] Detached HEAD; cannot auto-update.
  pause
  exit /b 1
)

set "BEFORE_LOCK="
for /f "delims=" %%H in ('node --no-warnings scripts\windows-ops.mjs lock-hash') do set "BEFORE_LOCK=%%H"

echo Checking GitHub for updates on branch %BRANCH%...
git fetch origin "%BRANCH%"
if errorlevel 1 (
  echo [WARN] Could not reach GitHub. Restarting current version...
  goto migrate_and_start
)

set "LOCAL_REV="
set "REMOTE_REV="
for /f "delims=" %%L in ('git rev-parse HEAD 2^>nul') do set "LOCAL_REV=%%L"
for /f "delims=" %%R in ('git rev-parse "origin/%BRANCH%" 2^>nul') do set "REMOTE_REV=%%R"
if "%LOCAL_REV%"=="%REMOTE_REV%" (
  echo Already up to date.
  goto check_modules
)

echo Applying update ^(data\ folder is kept untouched^)...
git reset --hard "origin/%BRANCH%"
if errorlevel 1 (
  echo [ERROR] Update failed. Your database backup is safe in data\backups\pre-update\.
  pause
  exit /b 1
)

set "AFTER_LOCK="
for /f "delims=" %%H in ('node --no-warnings scripts\windows-ops.mjs lock-hash') do set "AFTER_LOCK=%%H"
if not "%BEFORE_LOCK%"=="%AFTER_LOCK%" (
  echo Dependencies changed. Installing packages...
  call npm ci --omit=dev
  if errorlevel 1 (
    echo [ERROR] Package install failed.
    pause
    exit /b 1
  )
)

:check_modules
if not exist "node_modules" (
  echo Installing packages...
  call npm ci --omit=dev
  if errorlevel 1 (
    echo [ERROR] Package install failed.
    pause
    exit /b 1
  )
)

:migrate_and_start
if exist "data\srfitness.db" (
  echo Checking database migrations...
  call npm run upgrade
  if errorlevel 1 (
    echo [ERROR] Database migration failed. Backups are safe in data\backups\.
    pause
    exit /b 1
  )
)

echo Restarting SR Fitness in the background...
schtasks /Run /TN "SRFitnessServer" >nul 2>&1
if errorlevel 1 (
  wscript.exe //B //Nologo "%CD%\scripts\run-background.vbs"
)

if "%~1"=="--no-open" (
  node --no-warnings scripts\windows-ops.mjs wait-health http://127.0.0.1:3000/healthz 30000
  if errorlevel 1 (
    echo [ERROR] Server did not become ready. Check data\logs\server.log.
    exit /b 1
  )
  echo Update complete and server is running in the background.
  exit /b 0
)

node --no-warnings scripts\windows-ops.mjs wait-and-open http://localhost:3000/checkin 30000
if errorlevel 1 (
  echo [ERROR] Server did not become ready. Check data\logs\server.log.
  pause
  exit /b 1
)

echo Update complete! SR Fitness is running in the background.
timeout /t 3 /nobreak >nul
exit /b 0
