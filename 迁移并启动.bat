@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0app"

echo ============================================================
echo  阅读台用户系统迁移（只需运行一次）
echo  会先备份 db.sqlite 与整个笔记目录，再搬 22 个笔记文件夹
echo ============================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo 找不到 node 命令。请确认 Node.js 已安装并在 PATH 里。
  pause
  exit /b 1
)

set "ADMIN_PASS="
set /p "ADMIN_PASS=请输入迁移口令（对话里给出的 16 位）: "
if not defined ADMIN_PASS (
  echo 没有输入口令，已取消。
  pause
  exit /b 1
)

echo.
echo 正在迁移，请稍候（会先备份，可能需要几十秒）...
node scripts\migrate-users.mjs --apply --admin-user admin --admin-name 管理员 --admin-pass "%ADMIN_PASS%" --notes-slug u01 --yes > "%~dp0migrate.log" 2>&1
set "RC=%ERRORLEVEL%"
type "%~dp0migrate.log"

if not "%RC%"=="0" (
  echo.
  echo 迁移失败，退出码 %RC%。日志已保存到 migrate.log
  pause
  exit /b %RC%
)

echo.
echo 迁移完成，正在启动阅读台...
start "" "%~dp0启动阅读台.vbs"
timeout /t 3 >nul
echo 如果浏览器没有自动打开，请手动访问 http://127.0.0.1:6161
timeout /t 5 >nul
exit /b 0
