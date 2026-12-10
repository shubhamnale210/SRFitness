@echo off
setlocal EnableExtensions
rem Open the SR Fitness Check-in Desk.
rem If the background server is not running yet, starts it silently (no black window).

title SR Fitness
cd /d "%~dp0.."

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 22 is not installed or not on PATH.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing packages...
  call npm ci --omit=dev
  if errorlevel 1 (
    echo [ERROR] Package install failed.
    pause
    exit /b 1
  )
)

if exist "data\srfitness.db" goto check_running
echo.
echo No SR Fitness database found yet ^(data\srfitness.db^).
echo Please select your old gym.db file in the window that opens...
set "GYM_DB="
for /f "delims=" %%F in ('powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = 'Select gym.db to import'; $d.Filter = 'SQLite DB (*.db)|*.db|All files (*.*)|*.*'; if ($d.ShowDialog() -eq 'OK') { $d.FileName }"') do set "GYM_DB=%%F"
if "%GYM_DB%"=="" (
  echo [ERROR] No file selected. Run scripts\manage-windows.bat to import gym.db later.
  pause
  exit /b 1
)
echo Importing "%GYM_DB%"...
call npm run import -- "%GYM_DB%"
if errorlevel 1 (
  echo [ERROR] Import failed. Nothing was installed.
  pause
  exit /b 1
)

:check_running
node --no-warnings scripts\windows-ops.mjs is-running http://127.0.0.1:3000/healthz
if not errorlevel 1 (
  node --no-warnings scripts\windows-ops.mjs wait-and-open http://localhost:3000/checkin 5000
  exit /b 0
)

echo Checking database migrations...
call npm run upgrade
if errorlevel 1 (
  echo [ERROR] Database migration failed. Your database backup is safe in data\backups\.
  pause
  exit /b 1
)

echo Starting SR Fitness in the background...
schtasks /Run /TN "SRFitnessServer" >nul 2>&1
if errorlevel 1 (
  wscript.exe //B //Nologo "%CD%\scripts\run-background.vbs"
)

node --no-warnings scripts\windows-ops.mjs wait-and-open http://localhost:3000/checkin 30000
if errorlevel 1 (
  echo [ERROR] SR Fitness did not start in time. See data\logs\server.log.
  pause
  exit /b 1
)
exit /b 0
