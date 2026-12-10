@echo off
setlocal EnableExtensions
rem One-time setup:
rem   1. Imports gym.db if data\srfitness.db does not exist yet
rem   2. Registers Windows Task Scheduler task "SRFitnessServer" to run silently at sign-in
rem   3. Creates a Desktop shortcut "SR Fitness" to open the Check-in desk
rem   4. Starts the background server immediately

title SR Fitness - Install Background Startup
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

if exist "data\srfitness.db" goto db_ok
echo.
echo No SR Fitness database found yet ^(data\srfitness.db^).
echo Choose your old gym.db file in the window that opens...
set "GYM_DB="
for /f "delims=" %%F in ('powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = 'Select gym.db to import'; $d.Filter = 'SQLite DB (*.db)|*.db|All files (*.*)|*.*'; if ($d.ShowDialog() -eq 'OK') { $d.FileName }"') do set "GYM_DB=%%F"
if "%GYM_DB%"=="" (
  echo [ERROR] No file selected. Run scripts\manage-windows.bat to import gym.db later.
  pause
  exit /b 1
)
call npm run import -- "%GYM_DB%"
if errorlevel 1 (
  echo [ERROR] Import failed. Nothing was installed.
  pause
  exit /b 1
)

:db_ok
echo Stopping any old SR Fitness processes...
schtasks /End /TN "SRFitnessServer" >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'windows-ops\.mjs\s+run-service|src[/\\]server\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 2 /nobreak >nul

echo Registering background startup task "SRFitnessServer"...
set "ROOT_DIR=%CD%"
powershell -NoProfile -Command ^
  "$q = [char]34;" ^
  "$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B //Nologo ' + $q + $env:ROOT_DIR + '\scripts\run-background.vbs' + $q) -WorkingDirectory $env:ROOT_DIR;" ^
  "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME;" ^
  "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew;" ^
  "Register-ScheduledTask -TaskName 'SRFitnessServer' -Action $action -Trigger $trigger -Settings $settings -Description 'SR Fitness background server' -Force | Out-Null;"
if errorlevel 1 (
  echo [ERROR] Could not register scheduled task. Try right-clicking and choosing Run as administrator.
  pause
  exit /b 1
)

echo Creating Desktop shortcut "SR Fitness"...
powershell -NoProfile -Command ^
  "$sh = New-Object -ComObject WScript.Shell;" ^
  "$lnk = $sh.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\SR Fitness.lnk');" ^
  "$lnk.TargetPath = $env:ROOT_DIR + '\scripts\start-windows.bat';" ^
  "$lnk.WorkingDirectory = $env:ROOT_DIR;" ^
  "$lnk.WindowStyle = 7;" ^
  "$lnk.Description = 'Open SR Fitness Check-in Desk';" ^
  "$lnk.Save()"

echo Starting SR Fitness in the background...
schtasks /Run /TN "SRFitnessServer" >nul 2>&1
node --no-warnings scripts\windows-ops.mjs wait-and-open http://localhost:3000/checkin
if errorlevel 1 (
  echo [WARN] Server took too long to answer. Check data\logs\server.log.
  pause
  exit /b 1
)

echo.
echo Done! SR Fitness is now running in the background and will start automatically at every sign-in.
echo Staff can open the desk anytime using the "SR Fitness" shortcut on the Desktop.
echo.
pause
