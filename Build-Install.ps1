$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try { npm.cmd ci; if ($LASTEXITCODE) { throw 'npm ci failed' }; npm.cmd test; if ($LASTEXITCODE) { throw 'tests failed' }; npm.cmd run build:hanako; if ($LASTEXITCODE) { throw 'build failed' } } finally { Pop-Location }
