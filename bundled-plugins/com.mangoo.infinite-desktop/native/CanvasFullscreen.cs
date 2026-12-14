using System;
using System.Runtime.InteropServices;

partial class Workspace
{
    [ComImport, Guid("56FDF344-FD6D-11D0-958A-006097C9A090")]
    class TaskbarList { }

    [ComImport, Guid("602D4995-B13A-429B-A66E-1935E44F4317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITaskbarList2
    {
        void HrInit();
        void AddTab(IntPtr hwnd);
        void DeleteTab(IntPtr hwnd);
        void ActivateTab(IntPtr hwnd);
        void SetActiveAlt(IntPtr hwnd);
        void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);
    }

    ITaskbarList2 taskbar;
    bool fullscreen;
    Record fullscreenEditor;
    IntPtr pickerWindow;

    bool MarkFullscreen(IntPtr h, bool value)
    {
        try
        {
            if (taskbar == null)
            {
                taskbar = (ITaskbarList2)new TaskbarList();
                taskbar.HrInit();
            }
            taskbar.MarkFullscreenWindow(h, value);
            return true;
        }
        catch (COMException) { taskbar = null; return false; }
        catch (InvalidCastException) { return false; }
    }

    public void SetFullscreen(bool enabled)
    {
        if (fullscreen == enabled) return;
        fullscreen = enabled;
        int pid;
        if (Win.GetWindowThreadProcessId(Host, out pid) != 0 && pid == HostPid)
            MarkFullscreen(Host, enabled);
        if (pickerWindow != IntPtr.Zero) MarkFullscreen(pickerWindow, enabled);
        if (!enabled && fullscreenEditor != null) ClearFullscreen(fullscreenEditor);
        if (Permitted() && canvasVisible) ApplyCanvas(true);
    }

    // An owned WPF dialog takes foreground independently of its Electron owner.
    public void SetPickerWindow(IntPtr handle)
    {
        pickerWindow = handle;
        if (fullscreen && handle != IntPtr.Zero) MarkFullscreen(handle, true);
    }

    // Keep the last editor marked when focus returns to the host. Clearing it
    // during the handoff can bring the taskbar above both fullscreen surfaces.
    void FollowFullscreen(Record active)
    {
        if (active == fullscreenEditor) return;
        if (active == null)
        {
            var foreground = Win.GetForegroundWindow();
            if (foreground == Host || (pickerWindow != IntPtr.Zero && foreground == pickerWindow)) return;
        }
        if (fullscreenEditor != null) ClearFullscreen(fullscreenEditor);
        if (active == null || !Identity(active)) return;
        string key = active.Tag + ".Full";
        if (!Win.SetProp(active.Handle, key, new IntPtr(1))) return;
        if (MarkFullscreen(active.Handle, true)) fullscreenEditor = active;
        else Win.RemoveProp(active.Handle, key);
    }

    void ClearFullscreen(Record record)
    {
        if (fullscreenEditor == record) fullscreenEditor = null;
        string key = record.Tag + ".Full";
        if (Win.GetProp(record.Handle, key) == IntPtr.Zero || !Identity(record)) return;
        MarkFullscreen(record.Handle, false);
        Win.RemoveProp(record.Handle, key);
    }
}
