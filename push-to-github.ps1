# Run this AFTER creating csr-studio-backend repo on GitHub
# https://github.com/new -> name: csr-studio-backend
Set-Location $PSScriptRoot
git push -u origin main
if ($LASTEXITCODE -eq 0) { Write-Host "Backend pushed successfully!" -ForegroundColor Green }
