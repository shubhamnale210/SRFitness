@echo off
setlocal EnableExtensions
rem Maintenance menu for SR Fitness on Windows:
rem   update code, background startup install/stop, import/re-import gym.db,
rem   restore backups, reset owner password, check scanner.

title SR Fitness - Manage
cd /d "%~dp0.."

:menu
cls
echo ============================================
echo   SR Fitness - Maintenance ^& Database Tools
echo ============================================
echo.
echo   1. Update app from GitHub ^(safe DB backup + migrate + restart^)
echo   2. Install background startup ^(auto-run at Windows sign-in^)
echo   3. Uninstall background startup ^(stop ^& remove auto-start^)
echo   4. Stop background server
echo   5. Import gym.db ^(first-time setup^)
echo   6. Re-import gym.db ^(switch-over day --replace^)
echo   7. Restore a database backup
echo   8. Reset owner password
echo   9. Check fingerprint scanner ^(MFS100^)
echo   0. Exit
echo.
set "CHOICE="
set /p "CHOICE=Enter a number (0-9): "

if "%CHOICE%"=="1" goto do_update
if "%CHOICE%"=="2" goto do_install_startup
if "%CHOICE%"=="3" goto do_uninstall_startup
if "%CHOICE%"=="4" goto do_stop
if "%CHOICE%"=="5" goto do_import
if "%CHOICE%"=="6" goto do_replace
if "%CHOICE%"=="7" goto do_restore
if "%CHOICE%"=="8" goto do_owner
if "%CHOICE%"=="9" goto do_scanner
if "%CHOICE%"=="0" exit /b 0
echo Invalid choice.
timeout /t 2 /nobreak >nul
goto menu

:stop_server
echo Stopping background SR Fitness server if running...
schtasks /End /TN "SRFitnessServer" >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'windows-ops\.mjs\s+run-service|src[/\\]server\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 2 /nobreak >nul
goto :eof

:pick_gym_db
set "GYM_DB="
echo Opening file selector... Choose your gym.db file.
for /f "delims=" %%F in ('powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = 'Select gym.db'; $d.Filter = 'SQLite DB (*.db)|*.db|All files (*.*)|*.*'; if ($d.ShowDialog() -eq 'OK') { $d.FileName }"') do set "GYM_DB=%%F"
if not "%GYM_DB%"=="" goto :eof
set /p "GYM_DB=Or paste full path to gym.db (leave blank to cancel): "
goto :eof

:do_update
echo.
call "%~dp0update-windows.bat" --no-open
echo.
pause
goto menu

:do_install_startup
echo.
call "%~dp0install-startup-windows.bat"
goto menu

:do_uninstall_startup
echo.
call :stop_server
schtasks /Delete /TN "SRFitnessServer" /F >nul 2>&1
if errorlevel 1 (
  echo Background startup task was not installed.
) else (
  echo Background startup task removed and server stopped.
)
echo.
pause
goto menu

:do_stop
echo.
call :stop_server
echo Background server stopped.
echo.
pause
goto menu

:do_import
echo.
call :stop_server
call :pick_gym_db
if "%GYM_DB%"=="" goto menu
echo Importing "%GYM_DB%"...
call npm run import -- "%GYM_DB%"
echo.
pause
goto menu

:do_replace
echo.
echo WARNING: --replace rebuilds data\srfitness.db from gym.db
echo ^(a backup of data\srfitness.db is saved first; refused if new app data exists^).
set "CONFIRM="
set /p "CONFIRM=Type YES to continue: "
if /i not "%CONFIRM%"=="YES" goto menu
call :stop_server
call :pick_gym_db
if "%GYM_DB%"=="" goto menu
echo Re-importing "%GYM_DB%"...
call npm run import -- "%GYM_DB%" --replace
echo.
pause
goto menu

:do_restore
echo.
call :stop_server
node --no-warnings scripts\windows-ops.mjs list-backups
if errorlevel 1 (
  pause
  goto menu
)
echo.
set "BK_IDX="
set /p "BK_IDX=Enter backup number to restore (blank to cancel): "
if "%BK_IDX%"=="" goto menu
node --no-warnings scripts\windows-ops.mjs restore-backup "%BK_IDX%"
echo.
pause
goto menu

:do_owner
echo.
call :stop_server
set "OWN_USER="
set "OWN_NAME="
set /p "OWN_USER=Owner username [owner]: "
if "%OWN_USER%"=="" set "OWN_USER=owner"
set /p "OWN_NAME=Owner display name [Owner]: "
if "%OWN_NAME%"=="" set "OWN_NAME=Owner"
call npm run create-owner -- "%OWN_USER%" "%OWN_NAME%"
echo.
pause
goto menu

:do_scanner
echo.
call npm run check-scanner
echo.
pause
goto menu
