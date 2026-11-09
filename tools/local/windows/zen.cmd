@ECHO OFF
REM Usage: tools\local\windows\zen.cmd dev doctor --json
REM        tools\local\windows\zen.cmd mach package
REM Runs mozbuild-env.sh in a non-interactive MozillaBuild shell, the same
REM environment start-shell.bat sets up. See docs/windows-build.md.
SETLOCAL
SET CYGWIN=
SET INCLUDE=
SET LIB=
SET GITDIR=
SET PYTHON=
IF NOT DEFINED MOZILLABUILD SET MOZILLABUILD=C:\mozilla-build\
SET USE_MINTTY=0
SET ZEN_WINDOWS_ENTRY=%~dp0mozbuild-env.sh
CALL %MOZILLABUILD%msys2\msys2_shell.cmd -no-start -defterm -full-path -c "$(cygpath -u $ZEN_WINDOWS_ENTRY) %*"
