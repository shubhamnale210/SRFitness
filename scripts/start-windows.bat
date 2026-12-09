@echo off
rem Start SR Fitness and open the check-in desk. Not yet tried on the gym PC.
title SR Fitness (keep this window open)
cd /d "%~dp0.."
start "" cmd /c "timeout /t 5 > NUL & start http://localhost:3000/checkin"
call npm start
pause
