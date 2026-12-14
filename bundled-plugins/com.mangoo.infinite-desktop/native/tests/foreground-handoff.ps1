param([Parameter(Mandatory)][string]$Helper)
$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFile((Resolve-Path -LiteralPath $Helper).Path)
$state = [Activator]::CreateInstance($assembly.GetType('ForegroundHandoff'), $true)
$none = [IntPtr]::Zero
$window = [IntPtr]1
function Check([bool]$available, [IntPtr]$foreground, [long]$time, [bool]$expected) {
    if ($state.KeepShown($available, $foreground, $time) -ne $expected) {
        throw "Unexpected retention at sample $time"
    }
}
Check $false $none   0   $false
Check $true  $window 10  $false
Check $true  $none   20  $true
Check $true  $none   52  $true
Check $true  $window 65  $false
Check $true  $none   75  $true
Check $false $none   76  $false
Check $true  $none   100 $true
Check $true  $none   219 $true
Check $true  $none   220 $false
Check $true  $none   400 $false
