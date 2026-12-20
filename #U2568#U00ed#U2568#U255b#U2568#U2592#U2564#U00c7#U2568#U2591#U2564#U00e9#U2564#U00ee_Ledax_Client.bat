@echo off
chcp 65001 >nul
title Ledax Client - Загрузчик сборки EXE
color 0B
setlocal
cd /d "%~dp0"

echo ==========================================
echo       LEDAX CLIENT - ЗАГРУЗЧИК EXE
echo ==========================================
echo.
echo Папка проекта: %CD%
echo.

if not exist "package.json" (
  echo [ОШИБКА] Не найден package.json рядом с этим BAT-файлом.
  echo Распакуй весь архив и запускай BAT из папки проекта.
  echo.
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo [ОШИБКА] Node.js не найден. Установи Node.js LTS с https://nodejs.org/
  pause
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo [ОШИБКА] npm не найден. Переустанови Node.js LTS.
  pause
  exit /b 1
)

node -e "const p=require('./package.json'); if(!p.scripts || !p.scripts.dist){console.error('В package.json отсутствует scripts.dist'); process.exit(1)}"
if errorlevel 1 (
  echo [ОШИБКА] package.json не содержит команду dist.
  echo Замени package.json файлом из исправленного архива и попробуй снова.
  pause
  exit /b 1
)

echo [1/3] Проверяем и устанавливаем зависимости...
call npm install
if errorlevel 1 (
  echo.
  echo [ОШИБКА] npm install не удался. Проверь интернет и повтори попытку.
  pause
  exit /b 1
)

echo.
echo [2/3] Собираем установщик Windows x64...
call npm run dist
if errorlevel 1 (
  echo.
  echo [ОШИБКА] Сборка не удалась. Скопируй сюда текст ошибки выше.
  pause
  exit /b 1
)

echo.
echo [3/3] Готово! Установщик находится в папке dist.
if exist "%~dp0dist" start "" explorer "%~dp0dist"
echo.
pause
