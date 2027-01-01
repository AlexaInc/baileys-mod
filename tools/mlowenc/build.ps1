# Rebuild ALL bundled mlowenc binaries (pure Go, no cgo). Requires Go >= 1.25.
# Targets: windows, linux, darwin (macOS) x amd64, arm64.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$env:GOTOOLCHAIN = if ($env:GOTOOLCHAIN) { $env:GOTOOLCHAIN } else { 'go1.25.0' }
$env:CGO_ENABLED = '0'
$targets = @(
  @('windows','amd64','mlowenc.exe'), @('windows','arm64','mlowenc.exe'),
  @('linux','amd64','mlowenc'),      @('linux','arm64','mlowenc'),
  @('darwin','amd64','mlowenc'),     @('darwin','arm64','mlowenc')
)
foreach ($t in $targets) {
  $os, $arch, $exe = $t
  New-Item -ItemType Directory -Force "bin/$os-$arch" | Out-Null
  $env:GOOS = $os; $env:GOARCH = $arch
  go build -trimpath -ldflags="-s -w" -o "bin/$os-$arch/$exe" .
  Write-Host "built bin/$os-$arch/$exe"
}
Remove-Item Env:GOOS, Env:GOARCH
