using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// A Groupy frame shares placement, tab visibility and non-client controls with
// its siblings. Give the selected folder its own Windows Shell view instead of
// moving a shared frame or changing Groupy's settings. The Shell provides the
// file list, folder navigation, context menus and native OLE drag targets.
sealed class GroupedExplorerView : Form, IMessageFilter
{
    [ComImport, Guid("71f96385-ddd6-48d3-a0c1-ae06e8b055fb")]
    class ExplorerBrowser { }
    [ComImport, Guid("dfd3b6b5-c10c-4be9-85f6-a66969f402f6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IExplorerBrowser
    {
        void Initialize(IntPtr hwnd, ref Box bounds, IntPtr settings);
        void Destroy();
        void SetRect(IntPtr defer, Box bounds);
        void SetPropertyBag([MarshalAs(UnmanagedType.LPWStr)] string name);
        void SetEmptyText([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFolderSettings(IntPtr settings);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint flags);
        void GetOptions(out uint flags);
        void BrowseToIDList(IntPtr pidl, uint flags);
    }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SHParseDisplayName(string path, IntPtr context, out IntPtr pidl, uint requested, IntPtr attributes);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr h, int command);

    public readonly Candidate Source;
    public readonly string Folder;
    public string Key;
    IExplorerBrowser browser;
    Icon explorerIcon;
    bool initialized;

    public GroupedExplorerView(Candidate source, string folder, Rectangle bounds)
    {
        Source = source;
        Folder = folder;
        Text = (source == null ? new DirectoryInfo(folder).Name : source.Title) + " · 独立文件夹视图";
        FormBorderStyle = FormBorderStyle.Sizable;
        // The taskbar switches to this view independently of the original
        // Groupy frame. Workspace parks this HWND before Show() runs.
        ShowInTaskbar = true;
        try
        {
            var windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            explorerIcon = Icon.ExtractAssociatedIcon(Path.Combine(windows, "explorer.exe"));
            Icon = explorerIcon;
        }
        catch (Exception) { /* A shell icon is optional. */ }
        StartPosition = FormStartPosition.Manual;
        Location = bounds.Location;
        ClientSize = bounds.Size;
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    // The canvas and its embedded Shell views share the same UI thread.
    // Waiting on ShowWindowAsync here would block its own restore message.
    public void RestoreWindow() { ShowWindow(Handle, 4); } // SW_SHOWNOACTIVATE
    Box Area { get { return new Box { Right = ClientSize.Width, Bottom = ClientSize.Height }; } }
    public void Open()
    {
        // ExplorerBrowser registers its native OLE drop targets at creation.
        // STA alone is insufficient when no picker has used OLE yet.
        Application.OleRequired();
        IntPtr pidl;
        Marshal.ThrowExceptionForHR(SHParseDisplayName(Folder, IntPtr.Zero, out pidl, 0, IntPtr.Zero));
        try
        {
            browser = (IExplorerBrowser)new ExplorerBrowser();
            var rect = Area;
            browser.Initialize(Handle, ref rect, IntPtr.Zero);
            initialized = true;
            const uint frames = 2, noBorder = 0x40, noPersist = 0x80;
            browser.SetOptions(frames | noBorder | noPersist);
            browser.BrowseToIDList(pidl, 0);
            Application.AddMessageFilter(this);
            Show();
        }
        finally { Marshal.FreeCoTaskMem(pidl); }
    }
    // The embedded view lacks the desktop frame's Back/Forward buttons.
    // Scope keyboard navigation to the focused child of this view only.
    public bool PreFilterMessage(ref Message message)
    {
        if (message.Msg != 0x0104 || !initialized || !IsHandleCreated ||
            ModifierKeys != Keys.Alt || Win.GetAncestor(message.HWnd, 2) != Handle) return false;
        uint flags;
        switch ((Keys)message.WParam.ToInt32())
        {
        case Keys.Left: flags = 0x4000; break;  // SBSP_NAVIGATEBACK
        case Keys.Right: flags = 0x8000; break; // SBSP_NAVIGATEFORWARD
        case Keys.Up: flags = 0x2000; break;    // SBSP_PARENT
        default: return false;
        }
        try { browser.BrowseToIDList(IntPtr.Zero, flags); }
        catch (COMException) { /* No history or parent folder. */ }
        return true;
    }
    protected override void OnClientSizeChanged(EventArgs e)
    {
        base.OnClientSizeChanged(e);
        if (initialized && ClientSize.Width > 0 && ClientSize.Height > 0)
            browser.SetRect(IntPtr.Zero, Area);
    }
    protected override void Dispose(bool disposing)
    {
        if (disposing && browser != null)
        {
            Application.RemoveMessageFilter(this);
            var instance = browser;
            browser = null;
            bool active = initialized;
            initialized = false;
            try { if (active) instance.Destroy(); }
            catch (COMException) { /* Shell teardown after the view already closed. */ }
            finally { Marshal.ReleaseComObject(instance); }
        }
        base.Dispose(disposing);
        if (disposing && explorerIcon != null) { explorerIcon.Dispose(); explorerIcon = null; }
    }
}

partial class Workspace
{
    static bool SameGroupSource(Record r, Candidate c)
    {
        var source = r.GroupedView == null ? null : r.GroupedView.Source;
        return source != null && source.Handle == c.Handle && source.Pid == c.Pid && source.Started == c.Started;
    }
    void MergeGroupedFolders(Dictionary<IntPtr,Candidate> candidates)
    {
        var tabs = candidates.Values.Where(c => c.GroupedExplorer).ToArray();
        if (tabs.Length == 0) return;
        Dictionary<long,string> folders;
        try { folders = ReadShellWindows(null, true); }
        catch (Exception) { folders = new Dictionary<long,string>(); }
        foreach (var c in tabs)
        {
            // A single tab must resolve to one unambiguous Shell view.
            // Never borrow the active sibling's location or address a window
            // by its title alone.
            string folder;
            if (!folders.TryGetValue(c.Handle.ToInt64(), out folder)) { candidates.Remove(c.Handle); continue; }
            c.GroupedPath = folder;
            var existing = journal.Windows.Find(w => SameGroupSource(w,c) && Identity(w));
            if (existing == null) continue;
            candidates.Remove(existing.Handle);
            c.Collected = true;
        }
    }
    object OpenGroupTab(Candidate candidate)
    {
        string path;
        try
        {
            if (!ReadShellWindows(null, true).TryGetValue(candidate.Handle.ToInt64(), out path) ||
                (candidate.GroupedPath != null && !String.Equals(candidate.GroupedPath, path, StringComparison.OrdinalIgnoreCase)))
                throw new InvalidOperationException("window-disconnected");
        }
        catch (COMException) { throw new InvalidOperationException("window-disconnected"); }
        var live = Win.Eligible(candidate.Handle, HostPid, true);
        if (live == null || !live.GroupedExplorer || live.Started != candidate.Started || live.Pid != candidate.Pid)
            throw new InvalidOperationException("window-disconnected");
        return OpenGroupFolder(candidate, path);
    }
    object GroupFolderLink(Record r)
    {
        return new { objectId = r.ObjectId, title = r.Title, app = r.App, instanceKey = r.GroupedView.Key,
                     sourceId = "window:" + r.Hwnd + ":0", state = r.State, canPreview = false,
                     contentSize = r.OriginalContentSize, caption = Win.Caption(r.Handle),
                     iconPng = TargetIcon.Window(r.Handle),
                     reopenTarget = Path.IsPathRooted(r.GroupedView.Folder)
                         ? new { kind = "folder", path = r.GroupedView.Folder } : null };
    }
    object OpenGroupFolder(Candidate source, string folder, bool independent = false)
    {
        if (!Permitted()) throw new InvalidOperationException("lease-expired");
        var existing = journal.Windows.Find(w => w.GroupedView != null && Identity(w) &&
            (source != null ? SameGroupSource(w,source) :
             String.Equals(w.GroupedView.Folder, folder, StringComparison.OrdinalIgnoreCase)));
        if (!independent && existing != null) return GroupFolderLink(existing);
        var area = Screen.FromHandle(Host).WorkingArea;
        var size = source == null ? null : source.DragContentSize ?? Win.OriginalContentSize(source.Handle);
        if (size == null) size = new ContentSize { width = 1080, height = 720 };
        var monitor = Win.MonitorFromWindow(Host, 2);
        var logical = Win.OriginalContentSize(monitor, area.Size);
        double factor = logical == null ? 1 : area.Width / (double)logical.width;
        var bounds = new Rectangle(area.X, area.Y, (int)Math.Round(size.width * factor), (int)Math.Round(size.height * factor));
        var view = new GroupedExplorerView(source, folder, bounds);
        Record r = null;
        try
        {
            var h = view.Handle;
            var placement = Win.Position(h);
            using (var process = Process.GetCurrentProcess())
                r = new Record {
                    GroupedView = view, ObjectId = Guid.NewGuid().ToString("N"), State = "canvas",
                    Title = view.Text, App = "explorer", Hwnd = h.ToInt64(), Pid = process.Id,
                    Started = process.StartTime.ToUniversalTime().Ticks, OriginalContentSize = size,
                    Original = placement, Confirmed = placement, OriginalFrame = BoxOf(bounds),
                    LastFrame = BoxOf(bounds), OriginalWorkArea = BoxOf(area), Monitor = Screen.FromHandle(Host).DeviceName,
                    CanvasOnly = true, Canvas = CanvasWindow.Snapshot(h)
                };
            view.Key = source == null ? InstanceKey(r.Started,r.Pid,r.Hwnd) :
                InstanceKey(source.Started,source.Pid,source.Handle.ToInt64());
            if (!Win.SetProp(h,r.Tag,new IntPtr(1)) || !CanvasWindow.Hide(r))
                throw new InvalidOperationException("window-unavailable");
            view.Open();
            if (!Permitted() || !Identity(r)) throw new InvalidOperationException("window-unavailable");
            journal.Windows.Add(r);
            Save();
            return GroupFolderLink(r);
        }
        catch (Exception)
        {
            if (r != null) journal.Windows.Remove(r);
            view.Dispose();
            throw new InvalidOperationException("window-unavailable");
        }
    }
}
