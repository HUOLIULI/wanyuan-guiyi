@echo off
chcp 65001 >nul
rem 万源归一 启动脚本（Windows）
rem 双击运行：缺依赖会自动装，然后起服务并打印壳子要填的地址。
rem 关掉这个窗口 = 服务停止；要常驻请用 pm2 或把它做成计划任务。
setlocal enabledelayedexpansion
cd /d "%~dp0.."

set "ROOT=%CD%"
set "RUNTIME=%ROOT%\.runtime"
if not exist "%RUNTIME%" mkdir "%RUNTIME%"

echo ============================================
echo   万源归一 - Windows 启动
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 没找到 node。
  echo   1^) 去 https://nodejs.org/ 下 LTS 版，一路下一步安装
  echo   2^) 装完关掉这个窗口重新双击本脚本
  echo   3^) 如果装在自定义目录，把那个目录加到 PATH
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -p "process.versions.node"') do set "NODEV=%%v"
for /f "delims=. tokens=1" %%a in ("!NODEV!") do set "NODEMAJOR=%%a"
if !NODEMAJOR! LSS 20 (
  echo [错误] Node 版本太低（当前 !NODEV!），需要 20 或更高。
  pause
  exit /b 1
)
echo   Node !NODEV!  OK

if not exist "%ROOT%\node_modules" (
  echo.
  echo   首次运行，安装依赖（纯 JS，无编译，约 10-30 秒）...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo   默认源失败，换国内镜像再试...
    call npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com
    if errorlevel 1 (
      echo [错误] 依赖安装失败，手动执行：npm install --omit=dev
      pause
      exit /b 1
    )
  )
)

rem ---- 生成 .env 与口令（已有就不动）----
set "TOKEN="
if exist "%ROOT%\.env" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%ROOT%\.env") do (
    if /i "%%a"=="WANYUAN_TOKEN" set "TOKEN=%%b"
  )
)
if exist "%RUNTIME%\token" set /p TOKEN=<"%RUNTIME%\token"
if "!TOKEN!"=="" (
  for /f "delims=" %%t in ('node -e "process.stdout.write('wy-'+Math.random().toString(36).slice(2,10))"') do set "TOKEN=%%t"
  > "%RUNTIME%\token" echo !TOKEN!
)
if not exist "%ROOT%\.env" (
  > "%ROOT%\.env" (
    echo # 万源归一 配置（改完重新运行本脚本）
    echo WANYUAN_PORT=7788
    echo WANYUAN_HOST=0.0.0.0
    echo WANYUAN_TOKEN=!TOKEN!
  )
)

set "PORT=7788"
if exist "%ROOT%\.env" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%ROOT%\.env") do (
    if /i "%%a"=="WANYUAN_PORT" set "PORT=%%b"
  )
)

echo.
echo   端口 !PORT!，口令 !TOKEN!
echo   启动中…（这个窗口别关；关掉服务就停了）
echo.

start "" /b cmd /c "timeout /t 3 >nul & start http://127.0.0.1:!PORT!/"

node src\index.js serve

echo.
echo   服务已退出。
pause
