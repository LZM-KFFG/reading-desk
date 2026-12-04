@echo off
taskkill /f /im node.exe /fi "WINDOWTITLE eq 阅读台*" >nul 2>&1
for /f "tokens=5" %%a in ('netstat -ano ^| findstr :6161 ^| findstr LISTENING') do taskkill /f /pid %%a >nul 2>&1
echo 阅读台已停止
timeout /t 2 >nul
