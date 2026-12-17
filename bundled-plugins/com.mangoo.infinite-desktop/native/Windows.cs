using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Windows.Forms;

[StructLayout(LayoutKind.Sequential)]
struct Pt
{
    public int X, Y;
}
[StructLayout(LayoutKind.Sequential)]
struct Box
{
    public int Left, Top, Right, Bottom;
    [System.Web.Script.Serialization.ScriptIgnore]
    public Rectangle Rectangle
    {
        get {
            return Rectangle.FromLTRB(Left, Top, Right, Bottom);
        }
    }
}
[StructLayout(LayoutKind.Sequential)]
struct Placement
{
    public int Length, Flags, Show;
    public Pt Min, Max;
    public Box Normal;
}
[StructLayout(LayoutKind.Sequential)]
struct WindowInfo
{
    public int Size;
    public Box Window, Client;
    public uint Style, ExStyle, Status, BorderX, BorderY;
    public ushort Atom, Version;
}
class ContentSize
{
    public int width, height;
}
[StructLayout(LayoutKind.Sequential)]
struct ThreadInfo
{
    public int Size, Flags;
    public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
    public Box CaretRect;
}
[ComImport, Guid("AA509086-5CA9-4C25-8F95-589D3C07B48A")]
class DesktopManager
{
}
[ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("A5CD92FF-29BE-454C-8D04-D82879FB3F1B")]
interface IVirtualDesktopManager
{
    [PreserveSig]
    int IsWindowOnCurrentVirtualDesktop(IntPtr h, [MarshalAs(UnmanagedType.Bool)] out bool current);
}

class Candidate
{
    public IntPtr Handle;
    public int Pid;
    public long Started;
    public string App, Title;
    public bool Collected, InSavedLayout, GroupedExplorer;
    public string GroupedPath;
    public ContentSize DragContentSize;
    internal System.Windows.Media.Imaging.BitmapSource PickerIcon;
}

// A top-level handle can be recycled while the picker is open, even within
// the same process. Observe destruction before taking the candidate snapshot.
class PickerLifetime : IDisposable
{
    readonly HashSet<IntPtr> destroyed = new HashSet<IntPtr>();
    readonly Win.WinEvent callback;
    readonly IntPtr hook;
    public PickerLifetime()
    {
        callback =
            delegate(IntPtr registration, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time)
        {
            if (obj == 0 && child == 0)
                destroyed.Add(hwnd);
        };
        hook = Win.SetWinEventHook(0x8001, 0x8001, IntPtr.Zero, callback, 0, 0, 2);
        if (hook == IntPtr.Zero)
            throw new InvalidOperationException("window-identity-unavailable");
    }
    public bool Continuous(Candidate choice)
    {
        return !destroyed.Contains(choice.Handle);
    }
    public void Dispose()
    {
        Win.UnhookWinEvent(hook);
    }
}

static class Win
{
    public delegate bool EnumProc(IntPtr h, IntPtr context);
    public delegate void WinEvent(IntPtr hook, uint ev, IntPtr h, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")]
    public static extern IntPtr SetWinEventHook(uint from, uint to, IntPtr dll, WinEvent cb, int pid,
                                                int thread, uint flags);
    [DllImport("user32.dll")]
    public static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumProc proc, IntPtr context);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")]
    public static extern bool PostMessage(IntPtr h, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")]
    public static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")]
    public static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")]
    public static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")]
    static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")]
    public static extern bool IsHungAppWindow(IntPtr window);
    public static bool Topmost(IntPtr window) { return (GetWindowLong(window, -20) & 8) != 0; }
    public static bool CanActivate(IntPtr window) { return IsWindowEnabled(window) && (GetWindowLong(window, -20) & 0x08000000) == 0; }
    public static bool MainFrame(IntPtr h)
    {
        int style = GetWindowLong(h, -16), ex = GetWindowLong(h, -20);
        return (ex & (0x80 | 0x08000000)) == 0 && ((ex & 0x40000) != 0 || (style & 0xc00000) == 0xc00000) &&
               GetWindowText(h, new StringBuilder(2), 2) > 0;
    }
    public static bool IsExternalFrame(IntPtr h, int host, out int pid)
    {
        return GetWindowThreadProcessId(h, out pid) != 0 && pid > 4 && pid != host && pid != OwnPid &&
               IsWindowVisible(h) && (GetWindowLong(h, -16) & 0x40000000) == 0;
    }
    public static bool DocumentOrDialog(IntPtr h)
    {
        int style = GetWindowLong(h, -16), ex = GetWindowLong(h, -20);
        if ((ex & 0x08000020) != 0 || !IsWindowEnabled(h) || IsIconic(h)) return false;
        var name = new StringBuilder(128);
        GetClassName(h, name, name.Capacity);
        var cls = name.ToString();
        if (cls == "SysDragImage" || cls == "TaskListThumbnailWnd" || cls == "Windows.UI.Core.CoreWindow" &&
            GetWindow(h, 4) != IntPtr.Zero || cls.IndexOf("splash", StringComparison.OrdinalIgnoreCase) >= 0) return false;
        var title = new StringBuilder(128);
        bool named = GetWindowText(h, title, title.Capacity) > 0;
        bool caption = (style & 0x00c00000) == 0x00c00000;
        bool document = (ex & 0x40000) != 0 || (style & 0x00040000) != 0;
        bool owned = GetWindow(h, 4) != IntPtr.Zero;
        // Menus, floating hints, shadows and Chromium drop-downs are also top-level windows.
        // Owned settings dialogs and resizable notes can lack an ordinary taskbar button.
        if ((ex & 0x80) != 0 && !(named && (caption || (owned && document)))) return false;
        if (!named && !(caption && document) && cls != "CabinetWClass") return false;
        return caption || document || cls == "#32770" || (named && GetForegroundWindow() == h &&
               (owned || (ex & 0x80) == 0));
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr h, StringBuilder name, int count);
    public static bool HiddenExplorerFrame(IntPtr h)
    {
        if (IsWindowVisible(h)) return false;
        var name = new StringBuilder(64);
        return GetClassName(h, name, name.Capacity) != 0 && name.ToString() == "CabinetWClass";
    }
    public static bool IsDragImage(IntPtr h)
    {
        if (h == IntPtr.Zero) return false;
        var name = new StringBuilder(64);
        return GetClassName(h, name, name.Capacity) != 0 && name.ToString() == "SysDragImage";
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr h, StringBuilder name, int count);
    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr h, out Box r);
    [DllImport("user32.dll")]
    public static extern bool GetClientRect(IntPtr h, out Box r);
    [DllImport("user32.dll")]
    static extern bool GetWindowInfo(IntPtr h, ref WindowInfo info);
    [DllImport("user32.dll")]
    public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
    [DllImport("user32.dll")]
    static extern IntPtr MonitorFromPoint(Pt point, uint flags);
    [DllImport("shcore.dll")]
    static extern int GetScaleFactorForMonitor(IntPtr monitor, out int percent);
    public static bool SameScale(IntPtr host, Rectangle area)
    {
        int from, to;
        var display = MonitorFromPoint(new Pt { X = area.Left, Y = area.Top }, 0);
        return display != IntPtr.Zero && GetScaleFactorForMonitor(MonitorFromWindow(host, 2), out from) == 0 &&
            GetScaleFactorForMonitor(display, out to) == 0 && from > 0 && from == to;
    }
    public static WindowInfo Bounds(IntPtr h)
    {
        var info = new WindowInfo { Size = Marshal.SizeOf(typeof(WindowInfo)) };
        if (!GetWindowInfo(h, ref info))
            throw new InvalidOperationException("window-position-unconfirmed");
        return info;
    }
    public static bool FixedSize(WindowInfo bounds)
    {
        const uint Caption = 0x00c00000, ThickFrame = 0x00040000, MaximizeBox = 0x00010000;
        return (bounds.Style & (Caption | ThickFrame | MaximizeBox)) == Caption;
    }
    public static bool ClientCaption(WindowInfo bounds) { return bounds.Client.Top - bounds.Window.Top < 8; }
    public static Rectangle CanvasBounds(IntPtr h, WindowInfo bounds, bool title)
    {
        var client = bounds.Client.Rectangle;
        if (!title || ClientCaption(bounds)) return client;
        int top = Math.Max(bounds.Window.Top, Math.Min(client.Top, Frame(h).Top));
        return Rectangle.FromLTRB(client.Left, top, client.Right, client.Bottom);
    }
    [StructLayout(LayoutKind.Sequential)]
    struct TitleElements
    {
        public int Size;
        public Box Title;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)] public uint[] States;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)] public Box[] Buttons;
    }
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
    static extern IntPtr ReadTitle(IntPtr h, uint message, IntPtr wparam, ref TitleElements elements,
                                   uint flags, uint timeout, out IntPtr result);
    static Rectangle CaptionButtons(IntPtr h, Rectangle window)
    {
        var title = new TitleElements { Size = Marshal.SizeOf(typeof(TitleElements)), States = new uint[6], Buttons = new Box[6] };
        IntPtr result;
        if (ReadTitle(h, 0x33f, IntPtr.Zero, ref title, 3, 18, out result) != IntPtr.Zero)
        {
            var minimize = title.Buttons[2].Rectangle;
            var close = title.Buttons[5].Rectangle;
            if (minimize.Width > 0 && close.Width > 0 && minimize.Right <= close.Left &&
                window.Contains(minimize) && window.Contains(close)) return Rectangle.Union(minimize, close);
        }
        Box box;
        if (DwmBox(h, 5, out box, Marshal.SizeOf(typeof(Box))) != 0) return Rectangle.Empty;
        var bounds = box.Rectangle;
        bounds.Offset(window.Location);
        return bounds;
    }
    static bool OrpheusHeader(IntPtr h, ContentSize size)
    {
        if (size == null || size.width < 840 || size.height < 480) return false;
        var name = new StringBuilder(80);
        return GetClassName(h, name, name.Capacity) > 0 && name.ToString() == "OrpheusBrowserHost";
    }
    public static bool PlayerDragArea(IntPtr h, Pt point)
    {
        var info = new WindowInfo { Size = Marshal.SizeOf(typeof(WindowInfo)) };
        if (!GetWindowInfo(h, ref info)) return false;
        var client = info.Client.Rectangle;
        var size = OriginalContentSize(MonitorFromWindow(h, 2), client.Size);
        if (!OrpheusHeader(h, size) || !client.Contains(point.X, point.Y)) return false;
        var scale = (double)client.Width / size.width;
        return point.Y - client.Top < 16 * scale && point.X - client.Left > 20 * scale &&
               client.Right - point.X > 132 * scale;
    }
    public static object Caption(IntPtr h)
    {
        if (IsIconic(h)) return new { inset = 0, width = 138, height = 32 };
        var bounds = Bounds(h);
        var surface = CanvasBounds(h, bounds, true);
        var monitor = MonitorFromWindow(h, 2);
        int inset = bounds.Client.Top - surface.Top;
        var top = OriginalContentSize(monitor, new Size(1, inset));
        var buttons = Rectangle.Intersect(CaptionButtons(h, bounds.Window.Rectangle), surface);
        var controls = OriginalContentSize(monitor, buttons.Size);
        var offset = OriginalContentSize(monitor, new Size(Math.Max(1, surface.Right - buttons.Right),
                                                          Math.Max(1, buttons.Top - surface.Top)));
        bool valid = controls != null && controls.width >= 66 && controls.width <= 220 &&
            controls.height >= 18 && controls.height <= 56 && offset != null && offset.width <= 72 && offset.height <= 40;
        // Orpheus reports a small system caption above its custom controls.
        // The wide player has three 30 DIP buttons centred on the 70 DIP top row.
        if (inset == 0 && valid && controls.width <= 80 && controls.height <= 28 &&
            OrpheusHeader(h, OriginalContentSize(monitor, surface.Size)))
            return new { inset = 0, width = 94, height = 34, right = 24, top = 18 };
        int height = valid ? controls.height : top != null ? top.height : 32;
        return new { inset = top == null ? 0 : top.height, width = valid ? controls.width : 138,
                     fixedSize = FixedSize(bounds) ? OriginalContentSize(monitor, surface.Size) : null,
                     height = Math.Max(23, Math.Min(52, height)),
                     right = valid && surface.Right > buttons.Right ? offset.width : 0,
                     top = valid && buttons.Top > surface.Top ? offset.height : 0 };
    }
    public static ContentSize OriginalContentSize(IntPtr h)
    {
        if (IsIconic(h)) return null;
        return OriginalContentSize(MonitorFromWindow(h, 2), Bounds(h).Client.Rectangle.Size);
    }
    public static ContentSize OriginalContentSize(IntPtr monitor, Size client)
    {
        int scale;
        if (client.Width <= 0 || client.Height <= 0 || monitor == IntPtr.Zero ||
            GetScaleFactorForMonitor(monitor, out scale) != 0 || scale <= 0) return null;
        return new ContentSize { width = Math.Max(1, (int)Math.Round(client.Width * 100.0 / scale)),
                                 height = Math.Max(1, (int)Math.Round(client.Height * 100.0 / scale)) };
    }
    [DllImport("user32.dll")]
    public static extern bool ClientToScreen(IntPtr h, ref Pt pt);
    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int width, int height,
                                           uint flags);
    [DllImport("user32.dll")]
    static extern bool GetWindowPlacement(IntPtr h, ref Placement placement);
    [DllImport("user32.dll")]
    public static extern bool SetWindowPlacement(IntPtr h, ref Placement placement);
    [DllImport("user32.dll")]
    public static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")]
    static extern bool GetWindowDisplayAffinity(IntPtr h, out uint affinity);
    public static bool CaptureRestricted(IntPtr h)
    {
        uint affinity;
        return GetWindowDisplayAffinity(h, out affinity) && affinity != 0;
    }
    [DllImport("user32.dll")]
    static extern bool GetGUIThreadInfo(uint thread, ref ThreadInfo info);
    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool SetProp(IntPtr h, string key, IntPtr val);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr GetProp(IntPtr h, string key);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr RemoveProp(IntPtr h, string key);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")]
    public static extern int DwmInt(IntPtr h, int attr, out int value, int size);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")]
    static extern int DwmBox(IntPtr h, int attr, out Box value, int size);
    [DllImport("user32.dll")]
    public static extern IntPtr WindowFromPoint(Pt pt);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr h, int msg, IntPtr wp, IntPtr lp, int flags,
                                                   int timeout, out IntPtr result);
    [DllImport("advapi32.dll")]
    static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
    [DllImport("advapi32.dll")]
    static extern bool GetTokenInformation(IntPtr t, int type, IntPtr data, int size, out int needed);
    [DllImport("advapi32.dll")]
    static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")]
    static extern IntPtr GetSidSubAuthority(IntPtr sid, int index);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("user32.dll")]
    static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr h, int index, StringBuilder name, int length,
                                                out int needed);
    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    public static bool SameProcess(int pid, long started)
    {
        long actual;
        return ProcessStarted(pid, out actual) && actual == started;
    }
    public static bool ProcessStarted(int pid, out long started)
    {
        started = 0;
        // The compositor checks each HWND several times per frame. Query only
        // its creation instant instead of enumerating processes through .NET.
        var process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return false;
        try
        {
            long created, exited, kernel, user;
            if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) return false;
            started = DateTime.FromFileTimeUtc(created).Ticks;
            return true;
        }
        finally { CloseHandle(process); }
    }
    [ThreadStatic] static IVirtualDesktopManager desktops;
    public static string LoginSid()
    {
        using (var identity = WindowsIdentity.GetCurrent())
        {
            int size;
            GetTokenInformation(identity.Token, 28, IntPtr.Zero, 0, out size);
            if (size <= 0)
                throw new InvalidOperationException("login-session-unavailable");
            var buffer = Marshal.AllocHGlobal(size);
            try
            {
                if (!GetTokenInformation(identity.Token, 28, buffer, size, out size) ||
                    Marshal.ReadInt32(buffer) != 1)
                    throw new InvalidOperationException("login-session-unavailable");
                return new SecurityIdentifier(Marshal.ReadIntPtr(buffer, IntPtr.Size)).Value;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
    }

    public static bool DesktopReady()
    {
        IntPtr desk = OpenInputDesktop(0, false, 1);
        if (desk == IntPtr.Zero)
            return false;
        try
        {
            int needed;
            var name = new StringBuilder(256);
            return GetUserObjectInformation(desk, 2, name, name.Capacity * 2, out needed) &&
                   String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            CloseDesktop(desk);
        }
    }
    public static bool Current(IntPtr h)
    {
        try
        {
            if (desktops == null)
                desktops = (IVirtualDesktopManager) new DesktopManager();
            bool current;
            return desktops.IsWindowOnCurrentVirtualDesktop(h, out current) == 0 && current;
        }
        catch (COMException)
        {
            return false;
        }
    }
    public static bool ShellCloaked(IntPtr h)
    {
        int cloaked;
        return DwmInt(h, 14, out cloaked, 4) == 0 && (cloaked & 2) != 0;
    }
    static int Integrity(int pid)
    {
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero)
            return -1;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token))
                return -1;
            try
            {
                int size;
                GetTokenInformation(token, 25, IntPtr.Zero, 0, out size);
                if (size <= 0)
                    return -1;
                IntPtr data = Marshal.AllocHGlobal(size);
                try
                {
                    if (!GetTokenInformation(token, 25, data, size, out size))
                        return -1;
                    IntPtr sid = Marshal.ReadIntPtr(data);
                    return Marshal.ReadInt32(
                        GetSidSubAuthority(sid, Marshal.ReadByte(GetSidSubAuthorityCount(sid)) - 1));
                }
                finally
                {
                    Marshal.FreeHGlobal(data);
                }
            }
            finally
            {
                CloseHandle(token);
            }
        }
        finally
        {
            CloseHandle(process);
        }
    }
    static readonly int OwnPid = Process.GetCurrentProcess().Id;
    static readonly int OwnSession = Process.GetCurrentProcess().SessionId;
    static readonly int OwnIntegrity = Integrity(OwnPid);
    [DllImport("kernel32.dll")]
    static extern bool ProcessIdToSessionId(int pid, out int session);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder path, ref int length);
    // Process.ProcessName and SessionId can enumerate the entire system for
    // each candidate on .NET Framework. Read just this process instead.
    static bool ApplicationIdentity(int pid, out string app, out long started)
    {
        app = null;
        started = 0;
        int session;
        if (!ProcessIdToSessionId(pid, out session) || session != OwnSession) return false;
        var process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return false;
        try
        {
            long created, exited, kernel, user;
            int length = 1024;
            var path = new StringBuilder(length);
            if (!GetProcessTimes(process, out created, out exited, out kernel, out user) ||
                !QueryFullProcessImageName(process, 0, path, ref length)) return false;
            started = DateTime.FromFileTimeUtc(created).Ticks;
            app = System.IO.Path.GetFileNameWithoutExtension(path.ToString());
            return !String.IsNullOrEmpty(app);
        }
        finally { CloseHandle(process); }
    }
    public static Rectangle Frame(IntPtr h)
    {
        Box box;
        if (DwmBox(h, 9, out box, Marshal.SizeOf(typeof(Box))) == 0)
            return box.Rectangle;
        return GetWindowRect(h, out box) ? box.Rectangle : Rectangle.Empty;
    }
    public static Placement Position(IntPtr h)
    {
        Placement p = new Placement { Length = Marshal.SizeOf(typeof(Placement)) };
        if (!GetWindowPlacement(h, ref p))
            throw new InvalidOperationException("placement-unavailable");
        return p;
    }
    // Groupy 2 paints its tab bar in a separate, non-activating HWND. The
    // Explorer frame remains a real Shell view, even for an inactive tab.
    // These are read-only hints, never a substitute for checking the PID,
    // desktop, shell registration and directory before opening a folder.
    public static IntPtr GroupyStrip(IntPtr h)
    {
        var strip = GetProp(h, "GP_LINK");
        if (strip == IntPtr.Zero || GetProp(strip, "GP_TAB") == IntPtr.Zero) return IntPtr.Zero;
        var name = new StringBuilder(64);
        if (GetClassName(h, name, name.Capacity) == 0 || name.ToString() != "CabinetWClass") return IntPtr.Zero;
        int pid;
        if (GetWindowThreadProcessId(strip, out pid) == 0) return IntPtr.Zero;
        try
        {
            using (var p = Process.GetProcessById(pid))
                return String.Equals(p.ProcessName, "GroupyCtrl", StringComparison.OrdinalIgnoreCase) &&
                       p.SessionId == OwnSession ? strip : IntPtr.Zero;
        }
        catch (Exception) { return IntPtr.Zero; }
    }
    public static IntPtr GroupyDocument(IntPtr strip)
    {
        var h = GetProp(strip, "GP_WNDLIVE");
        return h != IntPtr.Zero && GroupyStrip(h) == strip ? h : IntPtr.Zero;
    }
    public static Candidate Eligible(IntPtr h, int host) { return Eligible(h, host, false); }
    internal static Candidate Eligible(IntPtr h, int host, bool includeGrouped)
    {
        return DescribeWindow(h, host, includeGrouped, false);
    }
    internal static Candidate ForwardedMainWindow(IntPtr h, int host)
    {
        if (!CanActivate(h) || !MainFrame(h) || GetWindow(h, 4) != IntPtr.Zero) return null;
        return DescribeWindow(h, host, false, true);
    }
    static Candidate DescribeWindow(IntPtr h, int host, bool includeGrouped, bool forwarded)
    {
        int pid, cloaked;
        if ((!forwarded && !IsWindowVisible(h)) || h == GetShellWindow() ||
            GetAncestor(h, 2) != h)
            return null;
        GetWindowThreadProcessId(h, out pid);
        if (pid == host || pid == OwnPid || pid <= 4)
            return null;
        int exStyle = GetWindowLong(h, -20), style = GetWindowLong(h, -16);
        bool noActivate = (exStyle & 0x08000000) != 0;
        if ((noActivate && (exStyle & 0x20) != 0) || (style & 0x40000000) != 0)
            return null;
        var name = new StringBuilder(256);
        GetClassName(h, name, name.Capacity);
        switch (name.ToString())
        {
        case "Shell_TrayWnd":
        case "Shell_SecondaryTrayWnd":
        case "Progman":
        case "WorkerW":
        case "TaskSwitcherWnd":
        case "MultitaskingViewFrame":
        case "XamlExplorerHostIslandWindow":
        case "NotifyIconOverflowWindow":
        case "TopLevelWindowForOverflowXamlIsland":
        case "#32768": // Native menu
        case "tooltips_class32":
        case "SysShadow":
        case "ComboLBox":
        case "IME":
        case "MSCTFIME UI":
            return null;
        }
        bool grouped = includeGrouped && name.ToString() == "CabinetWClass" && GroupyStrip(h) != IntPtr.Zero;
        // Only app-cloaked Groupy tabs may be used as folder references.
        // Never include a shell-cloaked window from another virtual desktop.
        if (DwmInt(h, 14, out cloaked, 4) != 0 || (cloaked != 0 && !(grouped && cloaked == 1)) || !Current(h))
            return null;
        Box client;
        if (!IsIconic(h) && (!GetClientRect(h, out client) || client.Right <= 0 || client.Bottom <= 0)) return null;
        var title = new StringBuilder(1024);
        GetWindowText(h, title, title.Capacity);
        if (String.IsNullOrWhiteSpace(title.ToString()))
        {
            if (noActivate) return null;
            // Some editors leave a borderless notification beside the document indefinitely.
            // Keep standalone untitled windows and named tool palettes selectable.
            var owner = GetWindow(h, 4);
            int ownerPid;
            if (owner != IntPtr.Zero && IsWindowVisible(owner) && GetWindowThreadProcessId(owner, out ownerPid) != 0 &&
                IsFloatingNotice(h, ownerPid)) return null;
        }
        try
        {
            int level = Integrity(pid);
            string app;
            long started;
            if (level < 0 || level > OwnIntegrity || !ApplicationIdentity(pid, out app, out started)) return null;
            if (grouped && !String.Equals(app, "explorer", StringComparison.OrdinalIgnoreCase)) return null;
            switch (app.ToLowerInvariant())
            {
            case "shellexperiencehost":
            case "startmenuexperiencehost":
            case "searchhost":
            case "searchapp":
            case "textinputhost":
            case "lockapp":
            case "logonui":
                return null;
            }
            return new Candidate { Handle = h, Pid = pid, Started = started, GroupedExplorer = grouped,
                                   App = app, Title = String.IsNullOrWhiteSpace(title.ToString()) ? app + "（无标题）" : title.ToString() };
        }
        catch (Exception)
        {
            return null;
        }
    }
    public static List<Candidate> Candidates(int host) { return Candidates(host, false); }
    internal static List<Candidate> Candidates(int host, bool includeGrouped, Func<IntPtr,bool> filter = null)
    {
        var list = new List<Candidate>();
        EnumWindows(delegate(IntPtr h, IntPtr c) {
            if (filter != null && !filter(h)) return true;
            Candidate item = Eligible(h, host, includeGrouped);
            if (item != null)
                list.Add(item);
            return true;
        }, IntPtr.Zero);
        return list;
    }
    // Editors can keep a notification surface alive for the whole project.
    // Only ignore an inactive, anonymous layered tool owned by this process.
    // Disabled documents, active popups, captioned tools and menus still block.
    static bool IsFloatingNotice(IntPtr popup, int pid)
    {
        const int layeredTool = 0x00080080, caption = 0x00c00000;
        int owner;
        return (GetWindowLong(popup, -20) & layeredTool) == layeredTool &&
               (GetWindowLong(popup, -16) & caption) == 0 &&
               GetWindowThreadProcessId(popup, out owner) != 0 && owner == pid &&
               GetForegroundWindow() != popup && GetWindowText(popup, new StringBuilder(2), 2) == 0;
    }
    public static bool Busy(IntPtr h, bool checkOwned = true, bool allowNotices = false)
    {
        int pid;
        uint thread = GetWindowThreadProcessId(h, out pid);
        var info = new ThreadInfo { Size = Marshal.SizeOf(typeof(ThreadInfo)) };
        if (!IsWindowEnabled(h) || thread == 0 || !GetGUIThreadInfo(thread, ref info) ||
            (info.Flags & 0x1E) != 0 || info.Capture != IntPtr.Zero || info.MoveSize != IntPtr.Zero ||
            info.MenuOwner != IntPtr.Zero ||
            (checkOwned && (GetAsyncKeyState(1) < 0 || GetAsyncKeyState(2) < 0 || GetAsyncKeyState(4) < 0)))
            return true;
        if (!checkOwned) return false;
        bool owned = false;
        EnumWindows(delegate(IntPtr w, IntPtr c) {
            if (w != h && IsWindowVisible(w) && GetWindow(w, 4) != IntPtr.Zero && GetAncestor(w, 3) == h)
            {
                if (allowNotices && IsFloatingNotice(w, pid)) return true;
                owned = true;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return owned;
    }
    public static Rectangle Allowed(IntPtr host, Rectangle desired)
    {
        Box client;
        var origin = new Pt();
        if (!IsWindowVisible(host) || IsIconic(host) || !Current(host) || !GetClientRect(host, out client) ||
            !ClientToScreen(host, ref origin))
            return Rectangle.Empty;
        return Rectangle.Intersect(new Rectangle(origin.X, origin.Y, client.Right, client.Bottom),
                                   Screen.FromRectangle(desired).WorkingArea);
    }
}
