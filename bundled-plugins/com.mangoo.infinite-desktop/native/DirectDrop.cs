using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

struct TitleDrag
{
    public readonly Point Origin;
    public readonly Placement Baseline;
    public readonly Rectangle Frame;
    readonly IntPtr monitor;
    readonly Size client;

    public TitleDrag(IntPtr h, Point origin)
    {
        Origin = origin;
        Baseline = Win.Position(h);
        Frame = Win.Frame(h);
        // A maximized source restores under the pointer during the drag.
        monitor = Win.MonitorFromWindow(h, 2);
        client = Win.Bounds(h).Client.Rectangle.Size;
    }
    // Use the restored client at drop for a maximized drag. Its starting
    // frame belongs only to the placement restored on release.
    public ContentSize Content { get { return Baseline.Show == 3 ? null : Win.OriginalContentSize(monitor, client); } }
    public bool HeaderPress
    {
        get { return Origin.Y >= Frame.Top && Origin.Y < Frame.Top + Math.Min(128, Frame.Height / 3); }
    }
    public bool Moved(IntPtr h, bool checkSize, Point? cursor = null)
    {
        var frame = Win.Frame(h);
        if (frame.IsEmpty || Frame.IsEmpty) return false;
        int dx = frame.X - Frame.X, dy = frame.Y - Frame.Y;
        if (Math.Abs(dx) < SystemInformation.DragSize.Width && Math.Abs(dy) < SystemInformation.DragSize.Height) return false;
        if (cursor.HasValue && (Math.Abs(cursor.Value.X - Origin.X - dx) > 32 ||
                                Math.Abs(cursor.Value.Y - Origin.Y - dy) > 32)) return false;
        return !checkSize || SameSize(h, frame);
    }
    bool SameSize(IntPtr h, Rectangle frame)
    {
        if (frame.Size == Frame.Size) return true;
        var current = Win.MonitorFromWindow(h, 2);
        if (current == monitor) return false;
        var before = Win.OriginalContentSize(monitor, Frame.Size);
        var after = Win.OriginalContentSize(current, frame.Size);
        return before != null && after != null && Math.Abs(before.width - after.width) <= 1 &&
               Math.Abs(before.height - after.height) <= 1;
    }
}

// Only probe a held title or group strip. Idle workspaces have no polling window.
sealed class DirectDropReceiver : IDisposable
{
    readonly Workspace workspace;
    readonly PickerTheme theme;
    readonly Func<bool> available;
    readonly Action<object> notify;
    readonly Win.WinEvent callback;
    readonly IntPtr hook;
    DropStrip strip;
    bool disposed;
    IntPtr pressed;
    IntPtr groupBar;
    readonly Timer dragProbe = new Timer { Interval = 32 };
    TitleDrag press;
    DropStrip prepared;

    public DirectDropReceiver(Workspace workspace, PickerTheme theme, Func<bool> available, Action<object> notify)
    {
        this.workspace = workspace;
        this.theme = theme;
        this.available = available;
        this.notify = notify;
        dragProbe.Tick += SampleDrag;
        // Initialize WPF's input provider before entering a foreign window's
        // modal move loop. Waiting for the first title drag can deadlock WISP
        // until release, so the receiver never becomes visible in time.
        prepared = new DropStrip(workspace.Host, workspace.HostPid, theme, true);
        try { prepared.Prepare(); }
        catch { prepared.Close(); throw; }
        callback = HandleMove;
        hook = Win.SetWinEventHook(10, 11, IntPtr.Zero, callback, 0, 0, 2);
        if (hook == IntPtr.Zero) { prepared.Close(); throw new InvalidOperationException("drop-unavailable"); }
        try { workspace.WatchDropPress(RememberPress); }
        catch { Win.UnhookWinEvent(hook); prepared.Close(); throw; }
    }

    // EVENT_SYSTEM_MOVESIZESTART is asynchronous. By the time it reaches
    // this thread the window may already be several pixels into the drag.
    // Snapshot only geometry before USER32 delivers the primary press.
    // Defer all application queries and hit tests until a move actually starts.
    void RememberPress(IntPtr h, Pt point)
    {
        pressed = IntPtr.Zero;
        groupBar = IntPtr.Zero;
        dragProbe.Stop();
        if (disposed || h == IntPtr.Zero || h == workspace.Host || strip != null || !available()) return;
        try
        {
            // Groupy owns a separate tab strip and can move the group
            // without ever sending MOVESIZESTART for the Explorer HWND.
            // Read only hints here. Check the process and reciprocal link
            // outside the low-level mouse callback, once a move is observed.
            var document = Win.GetProp(h, "GP_WNDLIVE");
            if (document != IntPtr.Zero && Win.GetProp(document, "GP_LINK") == h)
            {
                groupBar = h;
                h = document;
            }
            press = new TitleDrag(h, new Point(point.X, point.Y));
            if (!press.Frame.IsEmpty) pressed = h;
            if (pressed != IntPtr.Zero && (groupBar != IntPtr.Zero || press.HeaderPress))
                dragProbe.Start();
        }
        catch (InvalidOperationException) { /* The window disappeared before delivery. */ }
    }
    void SampleDrag(object sender, EventArgs args)
    {
        if (disposed || strip != null || pressed == IntPtr.Zero || Win.GetAsyncKeyState(1) >= 0 ||
            Win.GetAsyncKeyState(27) < 0 || !Win.IsWindow(pressed) ||
            (groupBar != IntPtr.Zero && !Win.IsWindow(groupBar)))
        {
            dragProbe.Stop();
            groupBar = pressed = IntPtr.Zero;
            return;
        }
        if (groupBar != IntPtr.Zero)
        {
            if (!press.Moved(pressed, false)) return;
            dragProbe.Stop();
            if (Win.GroupyDocument(groupBar) == pressed) BeginMove(pressed, groupBar);
            return;
        }
        // Client-drawn title bars can move an HWND without a system move loop.
        // Require translation of the frame with the pointer, not text selection,
        // a tab drag or a resize anchored to the opposite edge.
        if (!press.Moved(pressed, true, Cursor.Position) || !Win.DocumentOrDialog(pressed)) return;
        BeginMove(pressed, IntPtr.Zero, true);
    }

    bool CanReceive()
    {
        var host = workspace.Host;
        return !disposed && workspace.Permitted() && available() && Win.IsWindowVisible(host) &&
               !Win.IsIconic(host) && Win.IsWindowEnabled(host) && Win.Current(host);
    }
    bool VisibleBehindSource(IntPtr source, IntPtr bar)
    {
        var area = DropStrip.TargetArea(workspace.Host, true);
        if (area.IsEmpty) return false;
        var center = new Point(area.Left + area.Width / 2, area.Top + area.Height / 2);
        var top = Win.GetAncestor(Win.WindowFromPoint(new Pt { X = center.X, Y = center.Y }), 2);
        if (top != source && (bar == IntPtr.Zero || top != bar)) return workspace.CanvasSurface(top);
        // A maximized source can hide other apps above the host. Do not
        // advertise a destination through those apps, even during a move.
        var seen = new HashSet<IntPtr>();
        for (var h = Win.GetWindow(source, 2); h != IntPtr.Zero && seen.Add(h); h = Win.GetWindow(h, 2))
        {
            if (h == workspace.Host) return true;
            if (workspace.CanvasSurface(h) || (Win.GetWindow(h, 4) == source && !Win.CanActivate(h))) continue;
            if (bar != IntPtr.Zero && (h == bar || Win.GetProp(h, "GP_LINK") == bar)) continue;
            if (Win.IsWindowVisible(h) && !Win.IsIconic(h) && Win.Frame(h).Contains(center) &&
                Win.Current(h)) return false;
        }
        return false;
    }

    void HandleMove(IntPtr registration, uint ev, IntPtr h, int obj, int child, uint thread, uint time)
    {
        if (disposed || obj != 0 || child != 0) return;
        if (ev == 11)
        {
            if (strip != null && strip.Choice != null && strip.Choice.Handle == h) strip.EndDirectMove();
            return;
        }
        if (groupBar == IntPtr.Zero) BeginMove(h, IntPtr.Zero);
    }
    void BeginMove(IntPtr h, IntPtr bar, bool translated = false)
    {
        try
        {
            var foreground = Win.GetForegroundWindow();
            if (strip != null || h != pressed || h == IntPtr.Zero || Win.GetAsyncKeyState(1) >= 0 ||
                (foreground != h && (bar == IntPtr.Zero || foreground != bar)) || !CanReceive() || workspace.IsLinked(h)) return;
            var start = press;
            var cursor = Cursor.Position;
            IntPtr hit;
            int point = (cursor.Y << 16) | (cursor.X & 0xffff);
            if (!translated && bar == IntPtr.Zero)
            {
                if (Win.SendMessageTimeout(h, 0x84, IntPtr.Zero, new IntPtr(point), 2, 40, out hit) == IntPtr.Zero) return;
                // Some apps start a system move from HTCLIENT. A resize from
                // that same strip must not be admitted when the button lifts.
                translated = hit.ToInt32() == 1 && start.HeaderPress && Win.DocumentOrDialog(h);
                if (!translated && hit.ToInt32() != 2) return;
            }
            dragProbe.Stop();
            pressed = IntPtr.Zero;
            var candidate = Win.Eligible(h, workspace.HostPid, true);
            if (candidate == null || (bar != IntPtr.Zero && !candidate.GroupedExplorer)) return;
            if (!VisibleBehindSource(h, candidate.GroupedExplorer ? Win.GroupyStrip(h) : IntPtr.Zero)) return;
            candidate.DragContentSize = start.Content;
            var receiver = prepared ?? new DropStrip(workspace.Host, workspace.HostPid, theme, true);
            prepared = null;
            var lifetime = new PickerLifetime();
            strip = receiver;
            receiver.Closed += (sender, args) =>
            {
                strip = null;
                using (lifetime)
                {
                    if (!receiver.Accepted || !CanReceive() || !lifetime.Continuous(candidate)) return;
                    if (bar != IntPtr.Zero && Win.GroupyDocument(bar) != h) return;
                    if (translated && start.Baseline.Show != 3 && !start.Moved(h, true)) return;
                    var end = Cursor.Position;
                    if (Math.Abs(end.X - start.Origin.X) < SystemInformation.DragSize.Width &&
                        Math.Abs(end.Y - start.Origin.Y) < SystemInformation.DragSize.Height) return;
                    object link;
                    try { link = workspace.Rejoin(candidate, start.Baseline, start.Frame); }
                    catch (InvalidOperationException) { return; } // Window closed or tab changed on release.
                    notify(link);
                    Win.SetForegroundWindow(workspace.Host);
                }
            };
            receiver.ShowFor(candidate, translated);
        }
        catch (Exception)
        {
            // The source can disappear or the workspace can close mid-gesture.
            if (strip != null) strip.Close();
        }
    }
    public void CancelDrag()
    {
        dragProbe.Stop();
        pressed = groupBar = IntPtr.Zero;
        if (strip != null) strip.Close();
    }
    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        workspace.WatchDropPress(null);
        dragProbe.Dispose();
        Win.UnhookWinEvent(hook);
        if (prepared != null) prepared.Close();
        if (strip != null) strip.Close();
    }
}
