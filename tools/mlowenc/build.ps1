# Rebuild the bundled mlowenc binaries (pure Go, no cgo). Requires Go >= 1.25.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$env:GOTOOLCHAIN = if ($env:GOTOOLCHAIN) { $env:GOTOOLCHAIN } else { 'go1.25.0' }
$env:CGO_ENABLED = '0'
New-Item -ItemType Directory -Force bin | Out-Null
go build -trimpath -ldflags="-s -w" -o bin/mlowenc.exe .
$env:GOOS = 'linux'; $env:GOARCH = 'amd64'
go build -trimpath -ldflags="-s -w" -o bin/mlowenc .
Remove-Item Env:GOOS, Env:GOARCH
Write-Host 'built bin/mlowenc and bin/mlowenc.exe'
