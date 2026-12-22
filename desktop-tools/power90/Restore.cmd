@echo off
setlocal
set "action=restore"
if /I "%~1"=="check" set "action=check"
echo MatePad 11 screen-off policy - %action%
echo If sudo prompts, enter the tablet user password in this window only.
rem Configure HostName, User and IdentityFile for matepad-personal in your local SSH config.
"%SystemRoot%\System32\OpenSSH\ssh.exe" -t -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o IdentitiesOnly=yes -o ConnectTimeout=6 matepad-personal "cd .local/share/matepad-screen-off-v1 && echo 'd9ba2b9c16416e4b628bb9fc66d1a762a25646ad8c0efbd1b3f33d50da0aa5f0  manage.sh' | sha256sum --check --status && bash manage.sh %action%"
set "result=%errorlevel%"
if not "%result%"=="0" echo %action% failed. Read the message above.
if /I not "%~1"=="check" pause
exit /b %result%
