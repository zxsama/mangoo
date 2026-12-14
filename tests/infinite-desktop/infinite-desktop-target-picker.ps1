param([int]$HelperPid, [string]$Title, [string]$Folder, [string]$Item, [string]$ImagePath, [switch]$CheckEditMenu, [switch]$FullPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms,System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class TargetPickerEvidence {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [StructLayout(LayoutKind.Sequential)] public struct Point {public int X, Y;}
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point position);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point position);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    public static void RightClick(IntPtr owner, int x, int y) {
        Point p = new Point {X=x,Y=y}, actual;
        if (GetForegroundWindow()!=owner || GetAncestor(WindowFromPoint(p),2)!=owner || GetAsyncKeyState(1)<0 || GetAsyncKeyState(2)<0)
            throw new InvalidOperationException("Test address is not available for a click");
        if (!SetCursorPos(x,y) || !GetCursorPos(out actual) || actual.X!=x || actual.Y!=y || GetAncestor(WindowFromPoint(actual),2)!=owner)
            throw new InvalidOperationException("Test address is obscured");
        mouse_event(8,0,0,0,UIntPtr.Zero);
        mouse_event(16,0,0,0,UIntPtr.Zero);
    }
    public static void RestorePointer(Point point) { SetCursorPos(point.X,point.Y); }
    delegate bool Visit(IntPtr hwnd, IntPtr unused);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr unused);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int count);
    public static IntPtr[] VisibleOwnedWindows(int pid) {
        var list = new System.Collections.Generic.List<IntPtr>();
        EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
            int actual;
            GetWindowThreadProcessId(hwnd, out actual);
            if (actual == pid && IsWindowVisible(hwnd)) list.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
    public static IntPtr FindOwned(int pid, string title) {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
            int actual;
            GetWindowThreadProcessId(hwnd, out actual);
            if (actual != pid) return true;
            var text = new System.Text.StringBuilder(128);
            GetWindowText(hwnd, text, text.Capacity);
            if (text.ToString() != title) return true;
            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
}
'@
$uia = [Windows.Automation.AutomationElement]
$children = [Windows.Automation.TreeScope]::Children
$descendants = [Windows.Automation.TreeScope]::Descendants
function Named([string]$Name) { return New-Object Windows.Automation.PropertyCondition $uia::NameProperty,$Name }
function ById([string]$Name) { return New-Object Windows.Automation.PropertyCondition $uia::AutomationIdProperty,$Name }
function Wait-For([scriptblock]$Action, [string]$Label) {
    $until = [datetime]::UtcNow.AddSeconds(10)
    do {
        $value = & $Action
        if ($value) {return $value}
        Start-Sleep -Milliseconds 80
    } while ([datetime]::UtcNow -lt $until)
    throw "Timed out waiting for $Label"
}
$window = Wait-For {
    $handle = [TargetPickerEvidence]::FindOwned($HelperPid,$Title)
    if ($handle -ne [IntPtr]::Zero) {
        $candidate = $uia::FromHandle($handle)
        if ($candidate.Current.FrameworkId -eq 'WPF') { $candidate }
    }
} 'owned WPF picker'
$hwnd = [IntPtr]::new([long]$window.Current.NativeWindowHandle)
$address = Wait-For { $window.FindFirst($descendants,(ById 'Address')) } 'address field'
$address.SetFocus()
if ($CheckEditMenu) {
    $point = $address.GetClickablePoint()
    $original = New-Object TargetPickerEvidence+Point
    [void][TargetPickerEvidence]::GetCursorPos([ref]$original)
    try {
        [TargetPickerEvidence]::RightClick($hwnd,[int]$point.X,[int]$point.Y)
        $itemCondition = New-Object Windows.Automation.PropertyCondition $uia::ControlTypeProperty,([Windows.Automation.ControlType]::MenuItem)
        $menu = Wait-For {
            foreach($popup in [TargetPickerEvidence]::VisibleOwnedWindows($HelperPid)) {
                $surface = $uia::FromHandle($popup)
                if($surface.FindAll($descendants,$itemCondition).Count -eq 4) { return $surface }
            }
        } 'owned edit menu after right click'
        [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
        [void](Wait-For { $address.Current.HasKeyboardFocus } 'keyboard focus restored')
    } finally { [TargetPickerEvidence]::RestorePointer($original) }
}
$addressValue = $address.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
if ($FullPath) {
    $addressValue.SetValue((Join-Path $Folder $Item))
    if ([TargetPickerEvidence]::GetForegroundWindow() -ne $hwnd) {throw 'Test picker does not own focus'}
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    [void](Wait-For { [TargetPickerEvidence]::FindOwned($HelperPid,$Title) -eq [IntPtr]::Zero } 'full executable path accepted')
    Write-Output 'WPF'
    return
}
if ($CheckEditMenu) {
    $addressValue.SetValue((Join-Path $Folder ('missing-'+[Guid]::NewGuid().ToString('N'))))
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    [void](Wait-For { $window.FindFirst($descendants,(Named '无法打开此位置，请检查路径')) } 'invalid path feedback')
}
$addressValue.SetValue($Folder)
if ([TargetPickerEvidence]::GetForegroundWindow() -ne $hwnd) {throw 'Test picker does not own focus'}
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
$list = Wait-For { $window.FindFirst($descendants,(ById 'Entries')) } 'directory contents after navigation'
$row = Wait-For { $list.FindFirst($children,(Named $Item)) } 'isolated test target'
if ($CheckEditMenu) {
    $up = $window.FindFirst($descendants,(ById 'Up'))
    $up.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    [void](Wait-For { $addressValue.Current.Value -eq [IO.Path]::GetDirectoryName($Folder) } 'parent folder')
    $back = $window.FindFirst($descendants,(ById 'Back'))
    $back.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    $row = Wait-For { $list.FindFirst($children,(Named $Item)) } 'previous folder after back'
}
$filter = Wait-For { $window.FindFirst($descendants,(ById 'Filter')) } 'directory filter'
$button = Wait-For { $window.FindFirst($descendants,(ById 'Confirm')) } 'confirm button'
function Send-PickerKeys([string]$Keys) {
    if ([TargetPickerEvidence]::GetForegroundWindow() -ne $hwnd) {throw 'Test picker lost focus'}
    [System.Windows.Forms.SendKeys]::SendWait($Keys)
}
Send-PickerKeys '^f'
[void](Wait-For { $filter.Current.HasKeyboardFocus } 'Ctrl+F moved focus to directory filter')
$filterValue = $filter.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
$filterValue.SetValue([Guid]::NewGuid().ToString('N'))
[void](Wait-For { !$list.FindFirst($children,(Named $Item)) -and !$button.Current.IsEnabled } 'empty filter disabled confirmation')
$clear = Wait-For { $window.FindFirst($descendants,(ById 'ClearFilter')) } 'clear directory filter'
$clear.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
[void](Wait-For { $filterValue.Current.Value -eq '' -and $list.FindFirst($children,(Named $Item)) } 'clearing restored directory')
Send-PickerKeys '^l'
[void](Wait-For { $address.Current.HasKeyboardFocus -and $addressValue.Current.Value -eq $Folder } 'Ctrl+L preserved directory')
Send-PickerKeys '^f'
[void](Wait-For { $filter.Current.HasKeyboardFocus } 'filter regained keyboard focus')
$filterValue.SetValue($Item.ToUpperInvariant())
$row = Wait-For { $list.FindFirst($children,(Named $Item)) } 'case-insensitive filter'
Send-PickerKeys '{DOWN}'
[void](Wait-For { $row.Current.HasKeyboardFocus } 'down arrow entered filtered list')
$row.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select()
if ($ImagePath) {
    $r = New-Object TargetPickerEvidence+Rect
    if (-not [TargetPickerEvidence]::GetWindowRect($hwnd,[ref]$r)) {throw 'Missing target window bounds'}
    $image = New-Object Drawing.Bitmap ($r.Right-$r.Left),($r.Bottom-$r.Top)
    $g = [Drawing.Graphics]::FromImage($image)
    $dc = $g.GetHdc()
    try {if (-not [TargetPickerEvidence]::PrintWindow($hwnd,$dc,2)) {throw 'Could not capture the test picker'}}
    finally {$g.ReleaseHdc($dc); $g.Dispose()}
    try {$image.Save($ImagePath,[Drawing.Imaging.ImageFormat]::Png)} finally {$image.Dispose()}
}
$button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'WPF'
