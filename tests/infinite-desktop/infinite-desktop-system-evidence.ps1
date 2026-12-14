param([int]$HostPid, [string]$Journal, [string]$Output, [string]$Samples)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CanvasEvidence {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left,Top,Right,Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X,Y; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    public static long Hit(int x,int y) {return GetAncestor(WindowFromPoint(new Point{X=x,Y=y}),2).ToInt64();}
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd,System.Text.StringBuilder text,int length);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd,System.Text.StringBuilder text,int length);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out int processId);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd,uint flags);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd,out Rect rect);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd,out Rect rect);
    [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr hwnd,out uint color,out byte alpha,out uint flags);
    public static int Alpha(IntPtr hwnd) {
        uint color,flags; byte alpha;
        return GetLayeredWindowAttributes(hwnd,out color,out alpha,out flags) && (flags & 2)!=0 ? alpha : 255;
    }
    [DllImport("user32.dll")] public static extern int GetWindowRgnBox(IntPtr hwnd,out Rect rect);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd,int attribute,out int value,int size);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
'@
[void][CanvasEvidence]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$hostProcess = Get-Process -Id $HostPid
$hostWindow = $hostProcess.MainWindowHandle
$fg = [CanvasEvidence]::GetForegroundWindow()
$records = (Get-Content -LiteralPath $Journal -Raw | ConvertFrom-Json).Windows
$windows = foreach ($w in $records) {
    $raw = New-Object CanvasEvidence+Rect
    $client = New-Object CanvasEvidence+Rect
    $region = New-Object CanvasEvidence+Rect
    [void][CanvasEvidence]::GetWindowRect([IntPtr]::new($w.Hwnd),[ref]$raw)
    [void][CanvasEvidence]::GetClientRect([IntPtr]::new($w.Hwnd),[ref]$client)
    $type = [CanvasEvidence]::GetWindowRgnBox([IntPtr]::new($w.Hwnd),[ref]$region)
    $backdrop = 0
    if ([CanvasEvidence]::DwmGetWindowAttribute([IntPtr]::new($w.Hwnd),38,[ref]$backdrop,4) -ne 0) {$backdrop = $null}
    @{ app=$w.App; hwnd=$w.Hwnd; raw=$raw; region=$region; type=$type; backdrop=$backdrop; style=$w.Canvas.TaskbarStyle; original=$w.OriginalFrame
       client=@($client.Right,$client.Bottom); alpha=[CanvasEvidence]::Alpha([IntPtr]::new($w.Hwnd)) }
}
$bounds = New-Object CanvasEvidence+Rect
[void][CanvasEvidence]::GetWindowRect($hostWindow,[ref]$bounds)
$data = @{hostHwnd=$hostWindow.ToInt64();host=$bounds;foreground=$fg.ToInt64(); owner=[CanvasEvidence]::GetAncestor($fg,3).ToInt64(); windows=@($windows)}
if ($env:USERNAME -eq 'WDAGUtilityAccount' -and $fg -ne [IntPtr]::Zero) {
    $class=New-Object Text.StringBuilder 256
    $title=New-Object Text.StringBuilder 512
    $processId=0
    [void][CanvasEvidence]::GetClassName($fg,$class,$class.Capacity)
    [void][CanvasEvidence]::GetWindowText($fg,$title,$title.Capacity)
    [void][CanvasEvidence]::GetWindowThreadProcessId($fg,[ref]$processId)
    $data.active=@{class=$class.ToString();title=$title.ToString();pid=$processId}
}
if ($Output -and $env:USERNAME -eq 'WDAGUtilityAccount' -and $bounds.Right -gt $bounds.Left -and $bounds.Bottom -gt $bounds.Top) {
    $bitmap = New-Object Drawing.Bitmap ($bounds.Right-$bounds.Left),($bounds.Bottom-$bounds.Top)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($bounds.Left,$bounds.Top,0,0,$bitmap.Size)
        $bitmap.Save($Output,[Drawing.Imaging.ImageFormat]::Png)
        if ($Samples) {
            # Probe the compositor, including DWM thumbnails that a renderer
            # capture cannot see. The coordinates belong to this host only.
            $data.samples = @(foreach ($item in $Samples.Split(';')) {
                $x,$y = [int[]]$item.Split(',')
                $pixel = $bitmap.GetPixel(($x-$bounds.Left),($y-$bounds.Top))
                $rootWindow = [CanvasEvidence]::Hit($x,$y)
                $sampleProcess = 0
                [void][CanvasEvidence]::GetWindowThreadProcessId([IntPtr]$rootWindow,[ref]$sampleProcess)
                @{screenX=$x; screenY=$y; root=$rootWindow; owner=$sampleProcess; rgb=@($pixel.R,$pixel.G,$pixel.B)}
            })
        }
        foreach ($browser in $windows) {
            if ($browser.app -notin @('chrome','msedge') -or $browser.type -notin @(2,3)) {continue}
            # Hit-test on both sides of the visible right edge. A native minimum
            # width can leave pixels beyond this region even if input is clipped.
            $edge = $browser.raw.Left + $browser.region.Right
            $y = $browser.raw.Top + $browser.region.Bottom - 18
            $reference = [Math]::Max(88, $browser.raw.Right - $edge + 16)
            $browser.edge = @(foreach ($delta in @(-10,12,36,64,$reference)) {
                $x = $edge + $delta
                if ($x -lt $bounds.Left -or $x -ge $bounds.Right -or $y -lt $bounds.Top -or $y -ge $bounds.Bottom) {continue}
                $color = $bitmap.GetPixel(($x-$bounds.Left),($y-$bounds.Top))
                @{offset=$delta; screenX=$x; screenY=$y; root=[CanvasEvidence]::Hit($x,$y); rgb=$color.Name}
            })
        }
    }
    finally { $graphics.Dispose(); $bitmap.Dispose() }
}
$data | ConvertTo-Json -Depth 5 -Compress
