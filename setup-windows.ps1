# Duel Minis bridge setup for the Windows PC the NFC reader is plugged into (the DM's computer).
# Run via setup-windows.bat (double-click). Re-running it is safe and restarts the bridge.
# "Continue": Windows PowerShell 5.1 turns harmless stderr output from py/pip into fatal errors under "Stop".
$ErrorActionPreference = "Continue"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bridge = Join-Path $Here "bridge\duel_minis_bridge.py"
$LogDir = Join-Path $env:LOCALAPPDATA "DuelMinis"
$Port = 8765

Write-Host "==> Looking for Python 3"
# pyscard ships ready-made Windows packages for these versions (newer ones may need a compiler).
$py = $null
if (Get-Command py -ErrorAction SilentlyContinue) {
    foreach ($v in "3.12", "3.13", "3.11") {
        & py "-$v" -c "import sys" 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { $py = @("py", "-$v"); break }
    }
}
if (-not $py) {
    Write-Host "    Python 3.12 not found; installing it with winget..."
    winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
    Write-Host ""
    Write-Host "Python was installed. Close this window and run setup-windows.bat again." -ForegroundColor Yellow
    exit 0
}
$pyExe = $py[0]; $pyVer = $py[1]
Write-Host "    Using: $pyExe $pyVer"

Write-Host "==> Installing Python libraries (pyscard, websockets)"
& $pyExe $pyVer -m pip install --user --upgrade pyscard "websockets>=10"
if ($LASTEXITCODE -ne 0) { Write-Host "pip install failed (see above)." -ForegroundColor Red; exit 1 }

$pythonw = (& $pyExe $pyVer -c "import sys, os; print(os.path.join(os.path.dirname(sys.executable), 'pythonw.exe'))").Trim()
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$logFile = Join-Path $LogDir "bridge.log"
$bridgeArgs = "`"$Bridge`" --host 0.0.0.0 --port $Port --log-file `"$logFile`""

Write-Host "==> Starting the bridge automatically when you log in"
$startup = [Environment]::GetFolderPath("Startup")
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut((Join-Path $startup "Duel Minis Bridge.lnk"))
$lnk.TargetPath = $pythonw
$lnk.Arguments = $bridgeArgs
$lnk.WorkingDirectory = $Here
$lnk.Description = "Duel Minis NFC -> Foundry bridge"
$lnk.Save()

Write-Host "==> (Re)starting the bridge now"
Get-CimInstance Win32_Process -Filter "Name='pythonw.exe' OR Name='python.exe'" |
    Where-Object { $_.CommandLine -like "*duel_minis_bridge*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Process -FilePath $pythonw -ArgumentList $bridgeArgs -WorkingDirectory $Here
Start-Sleep -Seconds 2
if (Test-Path $logFile) { Get-Content $logFile -Tail 5 }

$name = $env:COMPUTERNAME
$ips = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" }).IPAddress -join ", "
Write-Host ""
Write-Host "Done!" -ForegroundColor Green
Write-Host "Next: open Foundry in the browser on THIS computer and log in as GM."
Write-Host "Duel Minis usually finds the reader by itself. If it doesn't, go to"
Write-Host "    Configure Settings > Duel Minis > Manage minis > Find my reader" -ForegroundColor Cyan
Write-Host "and click Connect in the small window that opens."
Write-Host "(If even that fails, type this computer's name into the 'Reader computer' setting: $name   IP: $ips)"
Write-Host "If Windows Firewall asks about Python, 'Private networks' is fine."
Write-Host "Bridge log: $logFile"
