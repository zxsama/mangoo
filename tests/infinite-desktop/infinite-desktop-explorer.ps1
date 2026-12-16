param(
  [Parameter(Mandatory)][ValidateSet('ready','idle','size-review-folder','activate-workspace','caption','select','edit','code','asset-search','dismiss-search','drag','wheel')][string] $Operation,
  [Parameter(Mandatory)][long] $SourceWindow,
  [long] $DestinationWindow,
  [string] $SourceItem,
  [int] $WindowWidth,
  [int] $WindowHeight,
  [string] $AppendText,
  [string] $TraceFile,
  [switch] $QuickClick,
  [long] $PeerWindow,
  [string] $DestinationItem,
  [int] $DropX,
  [int] $DropY,
  [string] $BeginFile,
  [string] $HoldFile,
  [string] $Helper
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class WorkspaceInput {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left,Top,Right,Bottom; }
  [DllImport("user32.dll")] static extern int GetWindowRgnBox(IntPtr hwnd,out Rect bounds);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder buffer, int len);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder buffer, int len);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPhysicalPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int mode);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out int processId);
  [DllImport("user32.dll")] public static extern IntPtr GetLastActivePopup(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd,uint flag);
  [DllImport("user32.dll",EntryPoint="GetWindowLongW")] public static extern int GetWindowLong(IntPtr hwnd,int index);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr LoadKeyboardLayout(string layout,uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hwnd,uint msg,IntPtr wp,IntPtr lp,uint flags,uint timeout,out IntPtr result);
  public static void SelectEnglish(IntPtr target) {
    int pid;uint thread=GetWindowThreadProcessId(target,out pid);
    var layout=LoadKeyboardLayout("00000409",1);IntPtr result;
    SendMessageTimeout(target,0x50,IntPtr.Zero,layout,2,1000,out result);
    for(int i=0;i<16;i++){if((GetKeyboardLayout(thread).ToInt64() & 0xffff)==0x409)return;System.Threading.Thread.Sleep(30);}
    throw new InvalidOperationException("The guest did not activate an English keyboard for the original window.");
  }
  [DllImport("user32.dll")] public static extern bool GetPhysicalCursorPos(out Point point);
  [DllImport("user32.dll")] public static extern bool SetPhysicalCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)] struct MouseInput {public int dx,dy;public uint data,flags,time;public UIntPtr extra;}
  [StructLayout(LayoutKind.Sequential)] struct Input {public uint type;public MouseInput mouse;}
  [DllImport("user32.dll",SetLastError=true)] static extern uint SendInput(uint count,Input[] inputs,int size);
  public static long RootAt(Point p) {return GetAncestor(WindowFromPhysicalPoint(p), 2).ToInt64();}
  public static string Describe(IntPtr hwnd) {
    var name=new StringBuilder(160);var cls=new StringBuilder(160);int pid;
    GetWindowText(hwnd,name,name.Capacity);GetClassName(hwnd,cls,cls.Capacity);uint thread=GetWindowThreadProcessId(hwnd,out pid);
    return String.Format("{0}: {1}, class {2}, pid {3}, thread {4}, owner {5}, last popup {6}, exstyle {7:X}, enabled {8}",
      hwnd,name,cls,pid,thread,GetWindow(hwnd,4),GetLastActivePopup(hwnd),GetWindowLong(hwnd,-20),IsWindowEnabled(hwnd));
  }
  public static void TraceClick(Point point, IntPtr expected, string filename, bool quick, IntPtr peer) {
    var lines=new System.Collections.Generic.List<string>();
    lines.Add("target "+Describe(expected));
    var handles=new System.Collections.Generic.HashSet<IntPtr>();
    if(peer!=IntPtr.Zero)lines.Add("peer "+Describe(peer));
    var clock=System.Diagnostics.Stopwatch.StartNew();
    bool pressed=false, released=false, hidden=false;string previous=null;
    System.Threading.Thread sender=null;string injection=null;
    try {
      while(clock.ElapsedMilliseconds<650) {
        var elapsed=clock.ElapsedMilliseconds;
        Point cursor;GetPhysicalCursorPos(out cursor);
        var fg=GetForegroundWindow();var child=WindowFromPhysicalPoint(cursor);var under=GetAncestor(child,2);
        Rect bounds;
        int shape=GetWindowRgnBox(expected,out bounds),peerShape=peer==IntPtr.Zero?0:GetWindowRgnBox(peer,out bounds);
        var state=fg.ToString()+"/"+under+"/"+child+"/"+cursor.X+","+cursor.Y+"/"+shape+"/"+peerShape;
        if (pressed && (shape==1 || peerShape==1))hidden=true;
        if(previous!=state) {
          lines.Add(elapsed+"ms cursor "+cursor.X+","+cursor.Y+" foreground "+fg+" / root "+under+" / child "+child+" / region "+shape+" / peer region "+peerShape);
          handles.Add(fg);handles.Add(under);handles.Add(child);
          previous=state;
        }
        if(!pressed && elapsed>=60) {
          if(under!=expected)throw new InvalidOperationException("target changed before mousedown");
          pressed=true;
          if(quick) {
            released=true;
            sender=new System.Threading.Thread(delegate() {
              var pair=new[]{new Input{mouse=new MouseInput{flags=2}},new Input{mouse=new MouseInput{flags=4}}};
              var start=clock.Elapsed.TotalMilliseconds;
              var sent=SendInput(2,pair,Marshal.SizeOf(typeof(Input)));
              injection=String.Format("{0:F3}ms fast down+up submitted in one native input batch; accepted={1}, returned at {2:F3}ms",start,sent,clock.Elapsed.TotalMilliseconds);
            });
            sender.Start();
          } else {
            mouse_event(2,0,0,0,UIntPtr.Zero);lines.Add(elapsed+"ms down");
          }
        }
        if(pressed && !released && elapsed>=100) {mouse_event(4,0,0,0,UIntPtr.Zero);released=true;lines.Add(elapsed+"ms up");}
        System.Threading.Thread.Sleep(quick?1:5);
      }
    } finally {
      if(pressed && !released)mouse_event(4,0,0,0,UIntPtr.Zero);
      if(sender!=null) {sender.Join();lines.Add(injection);}
      foreach(var hwnd in handles)lines.Add("window "+Describe(hwnd));
      System.IO.File.WriteAllLines(filename,lines);
    }
    if(quick && (injection==null || !injection.Contains("accepted=2")))throw new InvalidOperationException("The native input queue did not accept both mouse events.");
    if(quick && hidden)throw new InvalidOperationException("A collected native window was clipped to an empty region during the fast click.");
  }
}
'@
if ($Operation -eq 'size-review-folder') {
  # Size only a fresh test Explorer before recording its initial placement. A
  # real 1:1 drag between two apps requires two clients that fit side by side.
  $base = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\.tmp\infinite-desktop-e2e'))
  $folder = [IO.Path]::GetFullPath($SourceItem)
  if (!$folder.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase) -or
      $folder.Substring($base.Length+1) -notmatch '^run-[a-z0-9]+\\' -or
      $WindowWidth -lt 500 -or $WindowWidth -gt 1000 -or $WindowHeight -lt 300 -or $WindowHeight -gt 800) {
    throw 'Unexpected review folder or size.'
  }
  $shell = New-Object -ComObject Shell.Application
  $owned = @($shell.Windows() | Where-Object { $_.HWND -eq $SourceWindow -and $_.FullName -like '*\explorer.exe' -and $_.Document.Folder.Self.Path -eq $folder })
  if ($owned.Count -ne 1) { throw 'Missing independent test Explorer.' }
  [void][WorkspaceInput]::ShowWindow([IntPtr]$SourceWindow,9)
  if (![WorkspaceInput]::SetWindowPos([IntPtr]$SourceWindow,[IntPtr]::Zero,0,0,$WindowWidth,$WindowHeight,0x16)) {
    throw 'Could not size the test Explorer.'
  }
  return
}
if ($Operation -eq 'activate-workspace') {
  if ($env:USERNAME -ne 'WDAGUtilityAccount') { throw 'Workspace switching requires an isolated guest.' }
  $app=Get-Process -Id $SourceWindow
  $devExecutable = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\node_modules\electron\dist\electron.exe'))
  $devShell = $app.ProcessName -eq 'electron' -and $app.Path -eq $devExecutable
  if (($app.ProcessName -ne 'Mangoo' -and !$devShell) -or $app.MainWindowHandle -eq [IntPtr]::Zero) {throw 'Missing test workspace window.' }
  $hwnd=$app.MainWindowHandle
  if ([WorkspaceInput]::GetForegroundWindow() -eq $hwnd) {return}
  # Engage Windows' normal keyboard window activation in the isolated desktop.
  [WorkspaceInput]::keybd_event(18,0,0,[UIntPtr]::Zero)
  try {[void][WorkspaceInput]::SetForegroundWindow($hwnd)}
  finally {[WorkspaceInput]::keybd_event(18,0,2,[UIntPtr]::Zero)}
  Start-Sleep -Milliseconds 140
  if ([WorkspaceInput]::GetForegroundWindow() -ne $hwnd) {throw "Workspace activation failed; foreground $([WorkspaceInput]::Describe([WorkspaceInput]::GetForegroundWindow()))."}
  return
}
if ($Operation -in @('ready','idle')) {
  $win = [Reflection.Assembly]::LoadFile($Helper).GetType('Win')
  $handle = [IntPtr]$SourceWindow
  if ($Operation -eq 'idle') {
    $first = $win.GetMethod('Busy').Invoke($null,@($handle))
    $second = $win.GetMethod('Busy').Invoke($null,@([IntPtr]$DestinationWindow))
    $foreground = $win.GetMethod('GetForegroundWindow').Invoke($null,@())
    $root = $win.GetMethod('GetAncestor').Invoke($null,@($foreground,[uint32]3))
    $fgpid = @($foreground,0)
    [void]$win.GetMethod('GetWindowThreadProcessId').Invoke($null,$fgpid)
    @{sourceBusy=$first; targetBusy=$second; pairForeground=($root -in @($handle, [IntPtr]$DestinationWindow));
      foregroundProcess=(Get-Process -Id $fgpid[1] -ErrorAction SilentlyContinue).ProcessName} | ConvertTo-Json -Compress
    return
  }
  $candidate = $win.GetMethod('Eligible').Invoke($null, @($handle, [int]$PID))
  $cloaked = @( $handle, 14, 0, 4 )
  $dwm = $win.GetMethod('DwmInt', [Reflection.BindingFlags]'Public, NonPublic, Static')
  [void]$dwm.Invoke($null,$cloaked)
  $backdrop = @( $handle, 38, 0, 4 )
  if ($dwm.Invoke($null,$backdrop) -ne 0) { $backdrop[2] = $null }
  $root = [Windows.Automation.AutomationElement]::FromHandle($handle)
  $tabs = $root.FindAll([Windows.Automation.TreeScope]::Descendants, (New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::ControlTypeProperty), ([Windows.Automation.ControlType]::TabItem)))
  $rect = $win.GetMethod('Frame').Invoke($null,@($handle))
  $placement = $win.GetMethod('Position').Invoke($null,@($handle))
  $data = @{
    eligible = ($null -ne $candidate)
    current = $win.GetMethod('Current').Invoke($null, @($handle))
    visible = $win.GetMethod('IsWindowVisible').Invoke($null, @($handle))
    extendedStyle = $win.GetMethod('GetWindowLong', [Reflection.BindingFlags]'Static, NonPublic').Invoke($null, @($handle, -20))
    parentWindow = $win.GetMethod('GetWindow').Invoke($null, @($handle, [uint32]4)).ToInt64()
    cloaked = $cloaked[2]
    backdrop = $backdrop[2]
    class = $root.Current.ClassName
    tabCount = $tabs.Count
    frame = @($rect.X,$rect.Y,$rect.Width,$rect.Height)
    show = $placement.Show
    normal = @($placement.Normal.Left,$placement.Normal.Top,$placement.Normal.Right,$placement.Normal.Bottom)
  }
  if ($candidate) { $data.title = $candidate.GetType().GetField('Title').GetValue($candidate) }
  $data | ConvertTo-Json -Compress
  return
}
if ($Operation -eq 'caption') {
  $buffer = New-Object Text.StringBuilder 1024
  [void][WorkspaceInput]::GetWindowText([IntPtr]$SourceWindow, $buffer, $buffer.Capacity)
  $buffer.ToString()
  return
}
function Find-ItemPoint([long]$window, [string]$itemName) {
  $root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]$window)
  $condition = New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::NameProperty), $itemName
  $stem = [IO.Path]::GetFileNameWithoutExtension($itemName)
  if ($stem -ne $itemName) {
    $stemCondition = New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::NameProperty), $stem
    $condition = New-Object Windows.Automation.OrCondition $condition,$stemCondition
  }
  $items = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
  foreach ($item in $items) {
    if ($item.Current.IsOffscreen) { continue }
    $box = $item.Current.BoundingRectangle
    if ($box.IsEmpty -or $box.Width -lt 2 -or $box.Height -lt 2) { continue }
    $point = New-Object WorkspaceInput+Point
    $point.X = [int]($box.Left + [Math]::Min(45, $box.Width / 2))
    $point.Y = [int]($box.Top + $box.Height / 2)
    if ([WorkspaceInput]::RootAt($point) -eq $window) { return $point }
  }
  throw "The owned Explorer item is not visible at the expected window: $itemName"
}
if ($BeginFile) {
  [IO.File]::WriteAllText($BeginFile+'.ready','ready')
  $end=[DateTime]::UtcNow.AddSeconds(45)
  while (!(Test-Path -LiteralPath $BeginFile)) {
    if ([DateTime]::UtcNow -gt $end) { throw 'The test did not start the drag' }
    Start-Sleep -Milliseconds 40
  }
}
if ($Operation -eq 'wheel') {
  $point = New-Object WorkspaceInput+Point
  $point.X = $DropX; $point.Y = $DropY
  if ([WorkspaceInput]::RootAt($point) -ne $SourceWindow) {throw 'The wheel position does not belong to the test editor.'}
  $original = New-Object WorkspaceInput+Point
  [void][WorkspaceInput]::GetPhysicalCursorPos([ref]$original)
  try {
    [void][WorkspaceInput]::SetPhysicalCursorPos($point.X,$point.Y)
    Start-Sleep -Milliseconds 100
    1..4 | ForEach-Object { [WorkspaceInput]::mouse_event(0x800,0,0,4294967176,[UIntPtr]::Zero); Start-Sleep -Milliseconds 70 }
  } finally { [void][WorkspaceInput]::SetPhysicalCursorPos($original.X,$original.Y) }
  return
}
if ($Operation -eq 'dismiss-search') {
  $engineId=0; $foregroundId=0
  [void][WorkspaceInput]::GetWindowThreadProcessId([IntPtr]$SourceWindow,[ref]$engineId)
  [void][WorkspaceInput]::GetWindowThreadProcessId([WorkspaceInput]::GetForegroundWindow(),[ref]$foregroundId)
  if (!$engineId -or $engineId -ne $foregroundId) { throw 'Asset search lost its original engine foreground.' }
  Add-Type -AssemblyName System.Windows.Forms
  [Windows.Forms.SendKeys]::SendWait('{ESC}')
  return
}
$from = if ($Operation -notin @('code','asset-search')) { Find-ItemPoint $SourceWindow $SourceItem }
if ($Operation -in @('code','asset-search')) {
  $from = New-Object WorkspaceInput+Point
  $from.X = $DropX; $from.Y = $DropY
}
if ($Operation -eq 'select' -and $TraceFile -and $env:USERNAME -eq 'WDAGUtilityAccount') {
  if ([WorkspaceInput]::GetAsyncKeyState(1) -lt 0) { throw 'The mouse is in use.' }
  $original=New-Object WorkspaceInput+Point
  [void][WorkspaceInput]::GetPhysicalCursorPos([ref]$original)
  try {
    if (![WorkspaceInput]::SetPhysicalCursorPos($from.X,$from.Y)) {throw 'Cannot aim guest pointer.'}
    [WorkspaceInput]::TraceClick($from,[IntPtr]$SourceWindow,$TraceFile,$QuickClick.IsPresent,[IntPtr]$PeerWindow)
  } finally { [void][WorkspaceInput]::SetPhysicalCursorPos($original.X,$original.Y) }
  return
}
if ($Operation -in @('edit','code','asset-search')) {
  if ($Operation -ne 'asset-search' -and $AppendText -notmatch '^[a-zA-Z0-9 ]+$') { throw 'Expected plain test text.' }
  if ([WorkspaceInput]::GetAsyncKeyState(1) -lt 0) { throw 'The mouse is in use.' }
  Add-Type -AssemblyName System.Windows.Forms
  $original = New-Object WorkspaceInput+Point
  [void][WorkspaceInput]::GetPhysicalCursorPos([ref]$original)
  try {
    if (![WorkspaceInput]::SetPhysicalCursorPos($from.X,$from.Y)) { throw 'Cannot aim guest pointer.' }
    Start-Sleep -Milliseconds 100
    $landed=New-Object WorkspaceInput+Point
    [void][WorkspaceInput]::GetPhysicalCursorPos([ref]$landed)
    if ($landed.X -ne $from.X -or $landed.Y -ne $from.Y) {throw "Pointer landed at $($landed.X),$($landed.Y) while aiming at $($from.X),$($from.Y)."}
    if ([WorkspaceInput]::RootAt($from) -ne $SourceWindow) { throw 'The input moved.' }
    if ($TraceFile -and $env:USERNAME -eq 'WDAGUtilityAccount') {
      [WorkspaceInput]::TraceClick($from,[IntPtr]$SourceWindow,$TraceFile,$QuickClick.IsPresent,[IntPtr]$PeerWindow)
    } else {
      [WorkspaceInput]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
      Start-Sleep -Milliseconds 35
      [WorkspaceInput]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    }
    $deadline=[DateTime]::UtcNow.AddSeconds(1)
    while ([WorkspaceInput]::GetForegroundWindow().ToInt64() -ne $SourceWindow -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 25 }
    $foreground=[WorkspaceInput]::GetForegroundWindow().ToInt64()
    if ($foreground -ne $SourceWindow) { throw "Clicked ($($from.X),$($from.Y)) in $SourceWindow, foreground $foreground, current hit $([WorkspaceInput]::RootAt($from))." }
    if ($env:USERNAME -eq 'WDAGUtilityAccount') { [WorkspaceInput]::SelectEnglish([IntPtr]$SourceWindow) }
    if ($Operation -eq 'asset-search') {
      [Windows.Forms.SendKeys]::SendWait('^p')
      Start-Sleep -Milliseconds 500
      [Windows.Forms.SendKeys]::SendWait('LightingReview')
      return
    }
    if ($Operation -eq 'code') {
      [Windows.Forms.SendKeys]::SendWait('^1')
      Start-Sleep -Milliseconds 180
    }
    [Windows.Forms.SendKeys]::SendWait('^{END}')
    [Windows.Forms.SendKeys]::SendWait($AppendText)
    if ($Operation -eq 'code') { [Windows.Forms.SendKeys]::SendWait('^s') }
  } finally { [void][WorkspaceInput]::SetPhysicalCursorPos($original.X,$original.Y) }
  return
}
if ($Operation -eq 'drag') {
  if ($PSBoundParameters.ContainsKey('DropX') -and $PSBoundParameters.ContainsKey('DropY')) {
    $to = New-Object WorkspaceInput+Point
    $to.X = $DropX
    $to.Y = $DropY
    if ([WorkspaceInput]::RootAt($to) -ne $DestinationWindow) { throw 'The canvas drop position does not belong to the test window.' }
  } else { $to = Find-ItemPoint $DestinationWindow $DestinationItem }
}
if ([WorkspaceInput]::GetAsyncKeyState(1) -lt 0) { throw 'The mouse is in use.' }
$original = New-Object WorkspaceInput+Point
[void][WorkspaceInput]::GetPhysicalCursorPos([ref]$original)
$down = $false
try {
  [void][WorkspaceInput]::SetPhysicalCursorPos($from.X, $from.Y)
  if ([WorkspaceInput]::RootAt($from) -ne $SourceWindow) { throw 'The source moved.' }
  [WorkspaceInput]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
  $down = $true
  if ($Operation -eq 'drag') {
    for ($step = 1; $step -le 24; $step++) {
      [void][WorkspaceInput]::SetPhysicalCursorPos([int]($from.X + ($to.X - $from.X) * $step / 24), [int]($from.Y + ($to.Y - $from.Y) * $step / 24))
      Start-Sleep -Milliseconds 18
    }
    Start-Sleep -Milliseconds 180
    if ($HoldFile) {
      if ([WorkspaceInput]::GetAsyncKeyState(1) -ge 0) { throw 'The native mouse button was released too soon' }
      [IO.File]::WriteAllText($HoldFile+'.held','held')
      $end=[DateTime]::UtcNow.AddSeconds(20)
      while (!(Test-Path -LiteralPath $HoldFile)) {
        if ([DateTime]::UtcNow -gt $end) {
          [void][WorkspaceInput]::SetPhysicalCursorPos($from.X,$from.Y)
          throw 'Timed out waiting to release the native drag'
        }
        Start-Sleep -Milliseconds 30
      }
    }
    if ([WorkspaceInput]::RootAt($to) -ne $DestinationWindow) {
      [void][WorkspaceInput]::SetPhysicalCursorPos($from.X,$from.Y)
      throw ("The drop point now belongs to HWND {0}, expected {1}." -f [WorkspaceInput]::RootAt($to),$DestinationWindow)
    }
  }
} finally {
  if ($down) { [WorkspaceInput]::mouse_event(4,0,0,0,[UIntPtr]::Zero) }
  [void][WorkspaceInput]::SetPhysicalCursorPos($original.X,$original.Y)
}
