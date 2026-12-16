param([Parameter(Mandatory)][string]$Helper)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$assembly = [Reflection.Assembly]::LoadFile((Resolve-Path -LiteralPath $Helper).Path)
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$win = $assembly.GetType('Win')
$canvas = $assembly.GetType('CanvasWindow')
$view = $assembly.GetType('GroupedExplorerView')

# Inspect links read-only. Never activate, move, open or close a user's tabs.
$tabs = @($win.GetMethod('Candidates', $flags).Invoke($null, @(0,$true,$null)) | Where-Object GroupedExplorer)
$folders = $assembly.GetType('Workspace').GetMethod('ReadShellWindows', $flags).Invoke($null, @($null,$true,0L))
$resolved = $active = 0
foreach ($tab in $tabs) {
    $bar = $win::GroupyStrip($tab.Handle)
    if ($tab.App -ne 'explorer' -or $bar -eq [IntPtr]::Zero) { throw 'Incorrect Groupy candidate.' }
    if ($win::GroupyDocument($bar) -eq $tab.Handle) { $active++ }
    if ($folders.ContainsKey($tab.Handle.ToInt64())) { $resolved++ }
}
Write-Output "Groupy Explorer tabs $($tabs.Count), active $active, mapped Shell views $resolved."

# Verify actual OLE targets in the Shell file list, excluding the navigation tree.
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class TestShellDrop {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr FindWindowEx(IntPtr h,IntPtr prev,string cls,string title);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr GetProp(IntPtr h,string key);
    public static bool HasListTarget(IntPtr h) {
        for (IntPtr c = FindWindowEx(h,IntPtr.Zero,null,null); c != IntPtr.Zero; c = FindWindowEx(h,c,null,null)) {
            var list = FindWindowEx(c, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (list != IntPtr.Zero) {
                var pane = FindWindowEx(list, IntPtr.Zero, "DirectUIHWND", null);
                if (GetProp(pane,"OleDropTargetInterface") != IntPtr.Zero) return true;
            }
            if (HasListTarget(c)) return true;
        }
        return false;
    }
}
'@

$folder = [IO.Directory]::CreateDirectory([IO.Path]::Combine([IO.Path]::GetTempPath(), [Guid]::NewGuid().ToString('N')))
try {
    $bounds = [Drawing.Rectangle]::new(10,10,960,640)
    $form = [Activator]::CreateInstance($view, @($null, $folder.FullName, $bounds))
    $record = [Activator]::CreateInstance($assembly.GetType('Record'))
    $record.ObjectId = [Guid]::NewGuid().ToString('N')
    $record.Hwnd = $form.Handle.ToInt64()
    $record.Canvas = $canvas::Snapshot($form.Handle)
    if (!$canvas::Hide($record)) { throw 'Could not park independent view before Show.' }
    $form.Open()
    $wait = [Diagnostics.Stopwatch]::StartNew()
    while (![TestShellDrop]::HasListTarget($form.Handle)) {
        if ($wait.ElapsedMilliseconds -gt 5000) { throw 'Missing Shell file drop target.' }
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 20
    }
    if (!$canvas::Parked($record) -or !$form.ShowInTaskbar -or $form.ClientSize -ne $bounds.Size) {
        throw 'Changed original size or lost independent taskbar/parking state.'
    }
    $second = [Activator]::CreateInstance($view, @($null, $folder.FullName, $bounds))
    $other = [Activator]::CreateInstance($assembly.GetType('Record'))
    $other.ObjectId = [Guid]::NewGuid().ToString('N')
    $other.Hwnd = $second.Handle.ToInt64()
    $other.Canvas = $canvas::Snapshot($second.Handle)
    if (!$canvas::Hide($other)) { throw 'Could not park second view.' }
    $second.Open()
    $wait.Restart()
    while (![TestShellDrop]::HasListTarget($second.Handle)) {
        if ($wait.ElapsedMilliseconds -gt 5000) { throw 'Second Shell view did not attach.' }
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 20
    }
    if ($second.Handle -eq $form.Handle -or !$canvas::Parked($other)) { throw 'Second view reused the first.' }
    [void]$win::ShowWindowAsync($form.Handle, 7) # SW_SHOWMINNOACTIVE
    $wait.Restart()
    while (!$win::IsIconic($form.Handle)) {
        if ($wait.ElapsedMilliseconds -gt 1500) { throw 'Missing native minimize.' }
        [Windows.Forms.Application]::DoEvents()
    }
    $form.RestoreWindow()
    if ($win::IsIconic($form.Handle) -or !$canvas::Parked($record)) { throw 'Synchronous restore failed.' }
    $form.Dispose()
    if (!$canvas::Parked($other) -or ![TestShellDrop]::HasListTarget($second.Handle)) { throw 'Lost sibling Shell view.' }
    Write-Output 'Two Shell views of one directory kept their independent size, file drops and lifetime.'
} finally {
    if ($second) { $second.Dispose() }
    if ($form) { $form.Dispose() }
    $folder.Delete()
}
