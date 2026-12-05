# build.ps1 - cross-compile all ssh-bridge binaries.
# Windows binaries go to bin/, Termux/Android binaries go to
# bin/termux-arm64/ and bin/termux-arm/.
# CGO is off: static ELF compatible with Android/Termux bionic.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Build-Target {
    param(
        [string]$Goos,
        [string]$Goarch,
        [string]$Dir,
        [string]$Goarm = ""
    )
    $env:GOOS = $Goos
    $env:GOARCH = $Goarch
    $env:CGO_ENABLED = "0"
    if ($Goarm) { $env:GOARM = $Goarm } else { Remove-Item env:GOARM -ErrorAction SilentlyContinue }

    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    foreach ($cmd in @("agent", "bridge", "tokentool")) {
        $out = Join-Path $Dir $cmd
        Write-Host "=> $Goos/$Goarch -> $out"
        go build -trimpath -ldflags "-s -w" -o $out "./cmd/$cmd"
        if ($LASTEXITCODE -ne 0) { throw "build failed: $cmd ($Goos/$Goarch)" }
    }
}

# 1. Current platform (Windows) - same place tests expect.
Remove-Item env:GOOS -ErrorAction SilentlyContinue
Remove-Item env:GOARCH -ErrorAction SilentlyContinue
$env:CGO_ENABLED = "0"
foreach ($cmd in @("agent", "bridge", "tokentool")) {
    Write-Host "=> windows -> bin/$cmd.exe"
    go build -trimpath -ldflags "-s -w" -o "bin/$cmd.exe" "./cmd/$cmd"
    if ($LASTEXITCODE -ne 0) { throw "build failed: $cmd (windows)" }
}

# 2. Termux/Android: arm64 (most phones) and armv7 (older phones).
Build-Target -Goos "linux" -Goarch "arm64" -Dir "bin/termux-arm64"
Build-Target -Goos "linux" -Goarch "arm" -Goarm "7" -Dir "bin/termux-arm"

# 2b. Fallback: GOOS=android -buildmode=pie (PIE + /system/bin/linker64).
#     For devices that reject non-PIE executables. arm64 only: android/arm
#     PIE needs external (cgo) linking and fails with CGO_ENABLED=0.
$env:GOOS = "android"; $env:GOARCH = "arm64"; $env:CGO_ENABLED = "0"
Remove-Item env:GOARM -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path "bin/android-arm64" | Out-Null
foreach ($cmd in @("agent", "bridge")) {
    $out = "bin/android-arm64/$cmd-pie"
    Write-Host "=> android/arm64 (PIE) -> $out"
    go build -buildmode=pie -trimpath -ldflags "-s -w" -o $out "./cmd/$cmd"
    if ($LASTEXITCODE -ne 0) { throw "build failed: $cmd (android/arm64 pie)" }
}

# Restore environment.
Remove-Item env:GOOS -ErrorAction SilentlyContinue
Remove-Item env:GOARCH -ErrorAction SilentlyContinue
Remove-Item env:GOARM -ErrorAction SilentlyContinue

# Verify Android binaries are ELF of the right architecture.
function Test-Elf {
    param([string]$Path, [int]$Machine)
    $b = [System.IO.File]::ReadAllBytes($Path)
    if ($b[0] -ne 0x7F -or $b[1] -ne 0x45 -or $b[2] -ne 0x4C -or $b[3] -ne 0x46) {
        throw "${Path}: not ELF"
    }
    $m = [BitConverter]::ToUInt16($b, 18)
    if ($m -ne $Machine) { throw "${Path}: e_machine=$m, expected $Machine" }
    $sz = [math]::Round((Get-Item $Path).Length / 1MB, 1)
    Write-Host ("ok: {0} (ELF, machine={1}, {2} MiB)" -f $Path, $m, $sz)
}
foreach ($cmd in @("agent", "bridge", "tokentool")) {
    Test-Elf "bin/termux-arm64/$cmd" 183   # AArch64
    Test-Elf "bin/termux-arm/$cmd" 40      # ARM
}

# 3. Pack Termux tarballs (binaries + scripts) for transfer to the phone.
New-Item -ItemType Directory -Force -Path "dist" | Out-Null
foreach ($t in @(
    @{ Arch = "arm64"; Src = "bin/termux-arm64" },
    @{ Arch = "arm";   Src = "bin/termux-arm" }
)) {
    $stage = "dist/ssh-bridge-termux-$($t.Arch)"
    Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    foreach ($f in @("agent", "bridge", "tokentool")) {
        Copy-Item "$($t.Src)/$f" "$stage/$f"
    }
    # PIE fallback exists for arm64 only (android/arm needs cgo).
    if ($t.Arch -eq "arm64") {
        foreach ($f in @("agent-pie", "bridge-pie")) {
            Copy-Item "bin/android-arm64/$f" "$stage/$f"
        }
    }
    foreach ($f in @("install.sh", "start.sh", "README.txt")) {
        Copy-Item "termux/$f" "$stage/$f"
    }
    $tar = "dist/ssh-bridge-termux-$($t.Arch).tar.gz"
    Remove-Item $tar -ErrorAction SilentlyContinue
    tar -czf $tar -C dist "ssh-bridge-termux-$($t.Arch)"
    if ($LASTEXITCODE -ne 0) { throw "tar failed: $tar" }
    Remove-Item -Recurse -Force $stage
    $hash = (Get-FileHash $tar -Algorithm SHA256).Hash.ToLower()
    "$hash  $(Split-Path $tar -Leaf)" | Set-Content -Encoding ASCII "$tar.sha256"
    $sz = [math]::Round((Get-Item $tar).Length / 1MB, 1)
    Write-Host ("ok: {0} ({1} MiB, sha256={2})" -f $tar, $sz, $hash)
}
Write-Host "Done."
