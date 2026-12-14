param([int]$HelperPid,[int]$ExpectedWindows)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$scope=[Windows.Automation.TreeScope]::Descendants
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class LayoutPickerWindows {
  delegate bool Visit(IntPtr h,IntPtr parameter);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit,IntPtr parameter);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out int process);
  public static IntPtr[] Visible(int process) {
    var windows=new List<IntPtr>();
    EnumWindows(delegate(IntPtr h,IntPtr unused) {int owner;GetWindowThreadProcessId(h,out owner);
      if(owner==process && IsWindowVisible(h))windows.Add(h);return true;},IntPtr.Zero);
    return windows.ToArray();
  }
}
'@
$root=$null
foreach($hwnd in [LayoutPickerWindows]::Visible($HelperPid)) {
  $window=[Windows.Automation.AutomationElement]::FromHandle($hwnd)
  $addFilter=New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::AutomationIdProperty),'Add'
  if($window.FindFirst($scope,$addFilter)) { $root=$window;break }
}
if (!$root) { throw "Waiting for the native picker for helper $HelperPid." }
function Control([string]$id) {
  $filter=New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::AutomationIdProperty),$id
  $root.FindFirst($scope,$filter)
}
$choose=Control 'SelectLayout'
$add=Control 'Add'
if (!$choose -or !$add) {throw 'The layout picker is not ready for explicit selection.'}
if ($choose.Current.Name -notmatch ('[\uFF08(]'+$ExpectedWindows+'[\uFF09)]$')) { throw "Unexpected layout match count in $($choose.Current.Name)." }
if (!$add.Current.IsEnabled) {
  ($choose.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)).Invoke()
  $end=[DateTime]::UtcNow.AddSeconds(2)
  while (!$add.Current.IsEnabled -and [DateTime]::UtcNow -lt $end) {Start-Sleep -Milliseconds 30}
}
if (!$add.Current.IsEnabled) { throw 'The selected layout windows still cannot be added.' }
($add.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)).Invoke()
