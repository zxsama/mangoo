param([Parameter(Mandatory)][string]$Helper)
$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFile((Resolve-Path -LiteralPath $Helper).Path)
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$existing = $assembly.GetType('Workspace').GetMethod('ExistingWindows', $flags)
$hidden = $assembly.GetType('Win').GetMethod('HiddenExplorerFrame')
function Read-ShellRegistrations {
    $shell = New-Object -ComObject Shell.Application
    $views = $shell.Windows()
    try {
        foreach ($view in $views) { [IntPtr]::new([long]$view.HWND) }
    } finally {
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($views)
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
    }
}
# Check only frames that were stable throughout both snapshots. Never open,
# activate or inspect the contents of a user's Explorer window.
$registered = @(Read-ShellRegistrations)
$all = $existing.Invoke($null, @($false))
$preloaded = @($all | Where-Object {
    $h = [IntPtr]::new($_.ToInt64())
    $registered -notcontains $h -and $hidden.Invoke($null, @($h))
})
$excluded = $existing.Invoke($null, @($true))
$after = @(Read-ShellRegistrations)
$checked = 0
foreach ($id in $preloaded) {
    $h = [IntPtr]::new($id.ToInt64())
    if ($after -contains $h -or !$hidden.Invoke($null, @($h))) { continue }
    if ($excluded.Contains($h)) { throw 'A hidden, unregistered Explorer frame would block a new folder.' }
    $checked++
}
foreach ($id in $registered) {
    $h = [IntPtr]::new($id.ToInt64())
    if ($after -contains $h -and $all.Contains($h) -and !$excluded.Contains($h)) {
        throw 'An existing shell view was admitted for a new folder.'
    }
}
Write-Output "Explorer baseline checked $checked preloaded frames and $($registered.Count) registered views."
