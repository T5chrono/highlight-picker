@echo off
chcp 65001 >nul
title HighlightPicker
cd /d "%~dp0"
node server.js --open
if errorlevel 1 pause
