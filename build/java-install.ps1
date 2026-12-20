$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$base = Join-Path $env:APPDATA 'LedaxClient'
$runtime = Join-Path $base 'runtime'
$work = Join-Path $env:TEMP ('Ledax-Java-' + [guid]::NewGuid().ToString('N'))
$zip = Join-Path $work 'temurin21.zip'
$extract = Join-Path $work 'extract'
try {
    New-Item -ItemType Directory -Path $work -Force | Out-Null
    New-Item -ItemType Directory -Path $extract -Force | Out-Null
    New-Item -ItemType Directory -Path $base -Force | Out-Null
    Write-Output 'Downloading Eclipse Temurin Java 21 JRE...'
    $url = 'https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jre/hotspot/normal/eclipse'
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip -MaximumRedirection 10
    if (!(Test-Path $zip) -or (Get-Item $zip).Length -lt 5MB) { throw 'Downloaded Java archive is missing or too small.' }
    $signature = [System.IO.File]::ReadAllBytes($zip)[0..1]
    if ($signature[0] -ne 0x50 -or $signature[1] -ne 0x4B) { throw 'The Java server did not return a ZIP archive.' }
    Write-Output 'Extracting Java 21...'
    Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
    $java = Get-ChildItem -LiteralPath $extract -Filter 'java.exe' -File -Recurse | Where-Object { $_.Directory.Name -ieq 'bin' } | Select-Object -First 1
    if (!$java) { throw 'bin\java.exe was not found inside the downloaded archive.' }
    $javaRoot = $java.Directory.Parent.FullName
    if (Test-Path $runtime) { Remove-Item -LiteralPath $runtime -Recurse -Force }
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    Copy-Item -Path (Join-Path $javaRoot '*') -Destination $runtime -Recurse -Force
    $installedJava = Join-Path $runtime 'bin\java.exe'
    if (!(Test-Path $installedJava)) { throw 'Java copy finished, but runtime\bin\java.exe is missing.' }
    $versionOutput = & $installedJava -version 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "Java verification failed: $versionOutput" }
    Write-Output 'Java 21 installed and verified successfully.'
    exit 0
}
catch {
    Write-Error $_
    exit 1
}
finally {
    if (Test-Path $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
