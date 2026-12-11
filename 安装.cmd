@echo off
chcp 65001 >nul
title WorkBuddy API 管理器 - 安装
set "NODE="
rem 优先使用 WorkBuddy 自带 Node（取版本目录里最新的 node.exe）
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if exist "%%D\node.exe" set "NODE=%%D\node.exe"
)
rem 没有 WorkBuddy Node 就用 PATH 里的 node
if not defined NODE (
  for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
)
if not defined NODE (
  echo 未找到 Node.js。请先安装 WorkBuddy，或安装 Node.js 后重试。
  pause
  exit /b 1
)
echo 使用 Node: %NODE%
if not exist "%~dp0wb-api-manager.mjs" (
  echo 找不到 wb-api-manager.mjs，请确认安装包文件完整。
  pause
  exit /b 1
)
"%NODE%" "%~dp0wb-api-manager.mjs" --install
echo.
pause
