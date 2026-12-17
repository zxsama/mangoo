using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

partial class Workspace
{
    Rectangle zoomViewport;
    Size zoomHostSize;
    public int CanvasTop { get { return zoomViewport.Top; } }
    Action<int, int, int> zoomWheel;
    public Action<string,int,int> PanInput;
    public Action<bool> NavigationInput;
    bool navigating;
    bool middlePan;
    Record entrySource;
    Pt entryPoint;
    bool entryMoved;
    Record zoomEditor;
    bool zoomReleased;
    long taskbarPress = -1;
    IntPtr taskbarOrigin;
    bool taskbarPreview;
    public Action<string,string,int,int,bool,bool,bool> CaptionInput;
    Record captionSource, lastCaptionClick;
    Pt captionStart, lastClickPoint, lastCaptionPoint;
    System.Windows.Forms.Timer captionSampler;
    bool captionDragging, captionRight;
    long lastCaptionMove, lastClickTime;
    [DllImport("user32.dll")] static extern uint GetDoubleClickTime();

    bool BeginCaption(Record r, Pt point, bool right)
    {
        CanvasItem slot;
        if (CaptionInput == null || !liveSlots.TryGetValue(r.ObjectId, out slot) || !slot.Caption ||
            !Win.CanActivate(r.Handle) || Win.GetProp(r.Handle, r.Tag) != new IntPtr(1) ||
            point.Y > slot.Rect.Top + liveOffset.Y + 144) return false;
        // Query the app itself. In particular a tab, address bar or toolbar
        // button sharing Chrome's top row must keep receiving its own clicks.
        var xy = new IntPtr((point.X & 0xffff) | (point.Y << 16));
        IntPtr hit;
        if (Win.SendMessageTimeout(r.Handle, 0x84, IntPtr.Zero, xy, 3, 18, out hit) == IntPtr.Zero) return false;
        if (hit != new IntPtr(2) && !(hit == new IntPtr(1) &&
            String.Equals(r.App, "cloudmusic", StringComparison.OrdinalIgnoreCase) &&
            Win.PlayerDragArea(r.Handle, point))) return false;
        captionSource = r;
        captionRight = right;
        lastCaptionPoint = captionStart = point;
        captionDragging = false;
        if (!right)
        {
            // Remote pointers can move without a corresponding mouse-move callback.
            if (captionSampler == null)
            {
                captionSampler = new System.Windows.Forms.Timer { Interval = 15 };
                captionSampler.Tick += (s, e) => {
                    // The caption press was consumed before USER32 updated its
                    // asynchronous button state. The paired release ends the drag.
                    if (captionSource == null || captionRight)
                    {
                        captionSampler.Stop();
                        return;
                    }
                    var cursor = System.Windows.Forms.Cursor.Position;
                    StepCaption(new Pt { X = cursor.X, Y = cursor.Y }, false);
                };
            }
            captionSampler.Start();
        }
        return true;
    }
    void SendCaption(Record r, string phase, Pt point)
    {
        var origin = HostOrigin();
        CaptionInput(r.ObjectId, phase, point.X - origin.X, point.Y - origin.Y,
            Win.GetAsyncKeyState(0x10) < 0, Win.GetAsyncKeyState(0x11) < 0, Win.GetAsyncKeyState(0x12) < 0);
    }
    bool ContinueCaption(int message, IntPtr data)
    {
        bool released = message == (captionRight ? 0x205 : 0x202);
        if (message != 0x200 && !released) return false;
        return StepCaption((Pt)Marshal.PtrToStructure(data, typeof(Pt)), released);
    }
    bool StepCaption(Pt point, bool released)
    {
        var r = captionSource;
        if (released) captionSource = null;
        if (!canvasVisible || !Permitted() || Win.GetProp(r.Handle, r.Tag) != new IntPtr(1))
        {
            captionSource = null;
            if (captionDragging) SendCaption(r, "cancel", captionStart);
            return released;
        }
        if (!released && point.X == lastCaptionPoint.X && point.Y == lastCaptionPoint.Y) return false;
        long now = StopwatchDeadline.Now;
        if (captionRight)
        {
            if (released)
            {
                ActivateCanvasHost();
                SendCaption(r, "menu", point);
            }
            return released;
        }
        if (!captionDragging && (Math.Abs(point.X - captionStart.X) >= 3 || Math.Abs(point.Y - captionStart.Y) >= 3))
        {
            captionDragging = true;
            lastCaptionClick = null;
            if (Win.GetForegroundWindow() != r.Handle) ActivateCanvasHost();
            SendCaption(r, "start", captionStart);
        }
        if (captionDragging)
        {
            if (released || now - lastCaptionMove >= 8)
            {
                SendCaption(r, released ? "end" : "move", point);
                lastCaptionPoint = point;
                lastCaptionMove = now;
            }
        }
        else if (released)
        {
            if (lastCaptionClick == r && now - lastClickTime <= GetDoubleClickTime() &&
                Math.Abs(point.X - lastClickPoint.X) <= 4 && Math.Abs(point.Y - lastClickPoint.Y) <= 4)
            {
                lastCaptionClick = null;
                SendCaption(r, "toggle", point);
            }
            else
            {
                lastClickTime = now;
                lastClickPoint = point;
                lastCaptionClick = r;
                Win.SetForegroundWindow(r.Handle);
                SendCaption(r, "select", point);
            }
        }
        return released;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr h, StringBuilder name, int length);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string name, string title);

    static string SurfaceClass(IntPtr h)
    {
        var name = new StringBuilder(64);
        return h != IntPtr.Zero && GetClassName(h, name, name.Capacity) != 0 ? name.ToString() : "";
    }
    static bool Tray(string name)
    {
        return name == "Shell_TrayWnd" || name == "Shell_SecondaryTrayWnd";
    }
    static bool PreviewSurface(IntPtr h, string name)
    {
        // The thumbnail strip can be owned by either taskbar or hosted in
        // its own XAML island. Explorer document windows are not previews.
        var owner = Win.GetAncestor(h, 3); // GA_ROOTOWNER
        if (owner != h && Tray(SurfaceClass(owner))) return true;
        int shellPid, hitPid;
        return Win.GetWindowThreadProcessId(FindWindow("Shell_TrayWnd", null), out shellPid) != 0 &&
               Win.GetWindowThreadProcessId(h, out hitPid) != 0 && hitPid == shellPid &&
               (name == "TaskListThumbnailWnd" || name == "XamlExplorerHostIslandWindow" ||
                (Win.Topmost(h) && !Win.CanActivate(h)));
    }
    void NoteTaskbarPress(IntPtr h)
    {
        taskbarPress = -1;
        if (h == IntPtr.Zero || h == Host) return;
        string name = SurfaceClass(h);
        taskbarPreview = !Tray(name);
        if (taskbarPreview && !PreviewSurface(h, name)) return;
        taskbarOrigin = Win.GetForegroundWindow();
        taskbarPress = StopwatchDeadline.Now;
    }
    bool RecentTaskbarClick()
    {
        return taskbarPress >= 0 && StopwatchDeadline.Now - taskbarPress < 1200;
    }
    bool ActivatedViaTaskbar(Record target, IntPtr foreground, bool buttonDown)
    {
        if (target == null || !RecentTaskbarClick() || Win.IsIconic(target.Handle)) return false;
        // Use the HWND actually activated by the shell, never a title or
        // index. A thumbnail can reactivate a parked window without a change
        // in the foreground HWND observed by the periodic canvas timer.
        return foreground != taskbarOrigin || (taskbarPreview && !buttonDown && !canvasShown.Contains(target.ObjectId));
    }

    public void WatchZoom(Rectangle viewport, Action<int, int, int> notify)
    {
        bool insetChanged = false;
        // Popup menus suspend gestures without changing the canvas or its crop.
        if (!viewport.IsEmpty)
        {
            Box client;
            var size = Win.GetClientRect(Host, out client) ? client.Rectangle.Size : Size.Empty;
            insetChanged = viewport != zoomViewport || zoomHostSize != size;
            zoomHostSize = size;
            zoomViewport = viewport;
        }
        zoomWheel = viewport.IsEmpty ? null : notify;
        if (zoomWheel == null) { zoomEditor = null; middlePan = false; navigating = false; }
        else if (WinModifier() != 0) SetNavigation(true);
        WatchCanvasClicks(zoomWheel != null || dropPress != null || journal.Windows.Any(r => r.Canvas != null));
        if (zoomWheel != null && mouseHook == IntPtr.Zero)
            throw new InvalidOperationException("wheel-unavailable");
        if (insetChanged && canvasVisible) ApplyCanvas(true);
    }
    public Point EndWheelGesture()
    {
        SetNavigation(false);
        zoomModifier = 0;
        zoomReleased = true;
        var cursor = System.Windows.Forms.Cursor.Position;
        var origin = HostOrigin();
        return new Point(cursor.X - origin.X, cursor.Y - origin.Y);
    }
    static ushort WinModifier()
    {
        return Win.GetAsyncKeyState(0x5b) < 0 ? (ushort)0x5b :
               Win.GetAsyncKeyState(0x5c) < 0 ? (ushort)0x5c : (ushort)0;
    }
    [StructLayout(LayoutKind.Sequential, Size = 48)]
    struct NativeMessage { }
    [DllImport("user32.dll", EntryPoint="PeekMessageW")]
    static extern bool PeekMessage(out NativeMessage message, IntPtr window, uint first, uint last, uint flags);
    void ServiceNavigationInput()
    {
        if (zoomWheel == null) return;
        // WH_MOUSE_LL and WH_KEYBOARD_LL arrive as sent messages. Service them
        // between compositor waits without dispatching queued layout changes.
        NativeMessage unused;
        PeekMessage(out unused, IntPtr.Zero, 0, 0, 0x00400000); // PM_QS_SENDMESSAGE | PM_NOREMOVE
    }
    void SetNavigation(bool held)
    {
        if (navigating == held || zoomWheel == null || NavigationInput == null) return;
        if (held)
        {
            if (!Win.IsWindowVisible(Host) || Win.IsIconic(Host) || !Win.IsWindowEnabled(Host)) return;
            var pos = System.Windows.Forms.Cursor.Position;
            var origin = HostOrigin();
            var hit = Win.GetAncestor(Win.WindowFromPoint(new Pt { X = pos.X, Y = pos.Y }), 2);
            if (!zoomViewport.Contains(pos.X - origin.X, pos.Y - origin.Y) ||
                (hit != Host && !canvasBand.Contains(hit))) return;
            var foreground = Win.GetForegroundWindow();
            zoomEditor = journal.Windows.Find(r => r.Handle == foreground && canvasShown.Contains(r.ObjectId));
            zoomReleased = false;
        }
        navigating = held;
        NavigationInput(held);
    }
    bool BeginWindowEntry(IntPtr hit, Record live, Pt point)
    {
        if (zoomWheel == null || CaptionInput == null || middlePan || (hit != Host && live == null))
            return false;
        ushort key = WinModifier();
        if (key == 0 || Win.GetAsyncKeyState(0x10) < 0 || Win.GetAsyncKeyState(0x11) < 0 ||
            Win.GetAsyncKeyState(0x12) < 0 || !Win.IsWindowEnabled(Host) || Win.IsIconic(Host)) return false;
        var origin = HostOrigin();
        if (!zoomViewport.Contains(point.X - origin.X, point.Y - origin.Y)) return false;
        if (hit == Host) MaskWinRelease(key);
        if (!canvasVisible) return false;
        var slotPoint = new Point(point.X - liveOffset.X, point.Y - liveOffset.Y);
        // Projected surfaces pass input to the host. Use the last presented
        // clip and occlusions so a popup, map or foreground card wins the hit.
        var slot = canvasItems.FirstOrDefault(item =>
            (live != null ? item.Id == live.ObjectId : reflected.Contains(item.Id)) &&
            item.HitDocument(slotPoint));
        if (slot == null) return false;
        // The projected title can start a drag or a click. Leave both
        // halves of that gesture with the canvas so the threshold is shared.
        if (hit == Host && slot.Moving && !slot.Controls.IsEmpty && slotPoint.Y < slot.Controls.Bottom) return false;
        var target = live ?? journal.Windows.Find(r => r.ObjectId == slot.Id);
        if (target == null || Win.GetProp(target.Handle, target.Tag) != new IntPtr(1)) return false;
        entrySource = target;
        entryPoint = point;
        entryMoved = false;
        lastCaptionClick = null;
        MaskWinRelease(key);
        return true;
    }
    bool ContinueWindowEntry(int message, IntPtr data)
    {
        if (message != 0x200 && message != 0x202) return false;
        var point = (Pt)Marshal.PtrToStructure(data, typeof(Pt));
        if (Math.Abs(point.X-entryPoint.X) >= 3 || Math.Abs(point.Y-entryPoint.Y) >= 3) entryMoved = true;
        if (message != 0x202) return false;
        var target = entrySource;
        entrySource = null;
        if (!entryMoved && canvasVisible && zoomWheel != null && Permitted() &&
            Win.GetProp(target.Handle, target.Tag) == new IntPtr(1))
        {
            if (Win.GetForegroundWindow() != target.Handle) ActivateCanvasHost();
            SendCaption(target, "enter", point);
        }
        return true;
    }
    bool RouteCanvasGesture(int message, IntPtr data)
    {
        const int move = 0x0200, middleDown = 0x0207, middleUp = 0x0208, wheel = 0x020a;
        if (middlePan && (message == middleDown || message == 0x0201 || message == 0x0204))
        {
            middlePan = false;
            PanInput("cancel", 0, 0);
        }
        if (middlePan)
        {
            if (message != move && message != middleUp) return message == wheel || message == middleDown;
            var current = (Pt)Marshal.PtrToStructure(data, typeof(Pt));
            var host = HostOrigin();
            middlePan = message != middleUp;
            PanInput(middlePan ? "move" : "end", current.X-host.X, current.Y-host.Y);
            return !middlePan;
        }
        if (message != wheel && message != middleDown) return false;
        ushort winKey = WinModifier();
        if (winKey == 0 || (message == middleDown && PanInput == null)) return false;
        var point = (Pt)Marshal.PtrToStructure(data, typeof(Pt));
        int delta = Marshal.ReadInt32(data, 8) >> 16;
        if ((message == wheel && delta == 0) || !Win.IsWindowVisible(Host) || !Win.IsWindowEnabled(Host) || Win.IsIconic(Host)) return false;
        var origin = HostOrigin();
        int x = point.X - origin.X, y = point.Y - origin.Y;
        if (!zoomViewport.Contains(x, y)) return false;
        var hit = Win.GetAncestor(Win.WindowFromPoint(point), 2);
        if (hit != Host && !CaptionWindows.Any(c => c.Showing && c.Handle == hit) &&
            !(canvasVisible && canvasBand.Contains(hit) && (hit == plane.Handle || hit == mapPlane.Handle || hit == clientEdges.Handle ||
                (widgets != null && hit == widgets.Handle) || (mapMarker != null && hit == mapMarker.Handle))))
        {
            var editor = journal.Windows.Find(r => r.Handle == hit && (canvasShown.Contains(r.ObjectId) ||
                navigating && reflected.Contains(r.ObjectId) && canvasItems.Any(item => item.Id == r.ObjectId &&
                    item.Clip.Contains(point.X - liveOffset.X, point.Y - liveOffset.Y))) &&
                Win.GetProp(hit, r.Tag) == new IntPtr(1));
            if (editor == null) return false;
            zoomEditor = hit == Win.GetForegroundWindow() ? editor : null;
            zoomReleased = false;
        }
        else if (zoomReleased) zoomEditor = null;
        MaskWinRelease(winKey);
        SetNavigation(true);
        if (message == middleDown)
        {
            middlePan = true;
            PanInput("start", x, y);
        }
        else zoomWheel(x, y, -delta);
        return true;
    }

    // INPUT is 40 bytes in the x64 helper. Only the KEYBDINPUT fields are used.
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    struct KeyInput
    {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(8)] public ushort Key;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint Flags;
    }
    [DllImport("user32.dll")]
    static extern uint SendInput(uint count, KeyInput[] events, int size);
    static readonly KeyInput[] neutralChord = {
        new KeyInput { Type = 1, Key = 0xa2, Scan = 0x1d },
        new KeyInput { Type = 1, Key = 0xa2, Scan = 0x1d, Flags = 2 }
    };
    IntPtr keyboardHook;
    MouseCallback keyboardCallback;
    IntPtr foregroundHook;
    Win.WinEvent foregroundCallback;
    IntPtr hostLocationHook;
    Win.WinEvent hostLocationCallback;
    bool hostLocationPending;
    public Action<Action> DispatchCanvas;
    bool activationPending;
    System.Windows.Forms.Timer activationCheck;
    int activationChecks;
    readonly HashSet<IntPtr> canvasBand = new HashSet<IntPtr>();
    void ActivateCanvasHost()
    {
        if (Win.GetForegroundWindow() != Host && Win.SetForegroundWindow(Host) && canvasVisible && canvasBand.Count > 0)
            CheckHostActivation();
    }
    void CheckHostActivation()
    {
        // A primary press may reorder the host after EVENT_SYSTEM_FOREGROUND
        // or without another event. Only watch the first few compositor frames.
        activationChecks = 3;
        if (activationCheck == null)
        {
            var timer = new System.Windows.Forms.Timer { Interval = 12 };
            timer.Tick += (s, e) => {
                if (!Permitted() || KeepHostBehindEditors() || --activationChecks == 0) timer.Stop();
            };
            activationCheck = timer;
        }
        activationCheck.Start();
    }
    bool KeepHostBehindEditors()
    {
        if (!canvasVisible || canvasBand.Count == 0 || Win.GetForegroundWindow() != Host ||
            Win.IsIconic(Host) || !Win.IsWindowEnabled(Host) || Win.Topmost(Host)) return false;
        // Hidden utility windows can sit between sibling surfaces. Never
        // lower the host behind a visible window outside the workspace.
        IntPtr last = Host, cursor = Host;
        for (int i = 0; i < canvasBand.Count + 32; i++)
        {
            cursor = Win.GetWindow(cursor, 2);
            if (cursor == IntPtr.Zero) break;
            if (canvasBand.Contains(cursor)) last = cursor;
            else if (VisibleSibling(cursor)) break;
        }
        return last != Host && Win.SetWindowPos(Host, last, 0, 0, 0, 0, 0x0213);
    }
    void OnForeground(IntPtr hook, uint kind, IntPtr window, int objectId, int childId, uint thread, uint time)
    {
        if (!Permitted() || DispatchCanvas == null) return;
        // The host has just been raised above its editors. Restore their Z
        // order on this message turn, without waiting for the health timer.
        if (window == Host)
        {
            if (!KeepHostBehindEditors()) CheckHostActivation();
        }
        else
        {
            var editor = journal.Windows.Find(w => w.Canvas != null && w.Handle == window);
            if (editor == null) return;
            FollowActiveCaption(editor);
        }
        if (activationPending) return;
        activationPending = true;
        DispatchCanvas(() => {
            activationPending = false;
            if (Permitted() && Win.IsWindow(Host) && Win.DesktopReady()) ObserveCanvas();
        });
    }
    void OnHostLocation(IntPtr hook, uint kind, IntPtr window, int objectId, int childId, uint thread, uint time)
    {
        if (window != Host || objectId != 0 || childId != 0 ||
            DispatchCanvas == null || !Permitted()) return;
        // Out-of-context events arrive on this helper's window thread. A
        // translation can join the current composition without another post.
        // Do not run a layout or re-enter a placement from the callback.
        try { if (FinishHostMove() || TranslateHost()) return; }
        catch (InvalidOperationException) { /* Reconcile the remaining clients below. */ }
        if (hostLocationPending) return;
        hostLocationPending = true;
        DispatchCanvas(() => {
            hostLocationPending = false;
            if (Permitted() && hostLocationHook != IntPtr.Zero && Win.IsWindow(Host) &&
                !FinishHostMove() && !TranslateHost()) ApplyCanvas(true);
        });
    }
    ushort zoomModifier;
    bool switching;
    IntPtr switchOrigin;
    long switchUntil;
    Record locating;
    long locateUntil;
    void BeginLocate(Record r)
    {
        locating = r;
        locateUntil = StopwatchDeadline.Now + 700;
    }
    void WatchSwitches(bool enabled)
    {
        if ((!enabled || journal.Windows.Count == 0) && activationCheck != null)
        {
            activationCheck.Dispose();
            activationCheck = null;
        }
        bool watching = enabled && journal.Windows.Any(r => r.Canvas != null);
        if (watching && foregroundHook == IntPtr.Zero)
        {
            foregroundCallback = OnForeground;
            // EVENT_SYSTEM_FOREGROUND, out of context, skip our own popups.
            foregroundHook = Win.SetWinEventHook(3, 3, IntPtr.Zero, foregroundCallback, 0, 0, 2);
        }
        else if (!watching && foregroundHook != IntPtr.Zero)
        {
            Win.UnhookWinEvent(foregroundHook);
            foregroundHook = IntPtr.Zero;
        }
        if (watching && hostLocationHook == IntPtr.Zero)
        {
            hostLocationCallback = OnHostLocation;
            hostLocationHook = Win.SetWinEventHook(0x800b, 0x800b, IntPtr.Zero, hostLocationCallback, HostPid, 0, 2);
        }
        else if (!watching && hostLocationHook != IntPtr.Zero)
        {
            Win.UnhookWinEvent(hostLocationHook);
            hostLocationHook = IntPtr.Zero;
        }
        if (enabled && keyboardHook == IntPtr.Zero)
        {
            keyboardCallback = OnWorkspaceKey;
            keyboardHook = SetMouseHook(13, keyboardCallback, GetModuleHandle(null), 0);
        }
        else if (!enabled && keyboardHook != IntPtr.Zero)
        {
            UnhookWindowsHookEx(keyboardHook);
            keyboardHook = IntPtr.Zero;
            zoomModifier = 0;
            switching = false;
            switchUntil = 0;
        }
    }
    void MaskWinRelease(ushort key)
    {
        if (zoomModifier == key) return;
        zoomModifier = key;
        if (Win.GetAsyncKeyState(0x11) >= 0)
            SendInput(2, neutralChord, Marshal.SizeOf(typeof(KeyInput)));
    }
    IntPtr OnWorkspaceKey(int code, IntPtr message, IntPtr data)
    {
        if (code == 0 && Permitted())
        {
            int key = Marshal.ReadInt32(data);
            bool up = message.ToInt32() == 0x101 || message.ToInt32() == 0x105;
            if ((key == 0x5b || key == 0x5c) && !up) SetNavigation(true);
            if (key == 0x1b && !up)
            {
                if (middlePan)
                {
                    middlePan = false;
                    PanInput("cancel", 0, 0);
                    return new IntPtr(1);
                }
                if (hostTitlePressed)
                {
                    hostMoveCanceled = true;
                    dragReleaseUntil = StopwatchDeadline.Now + 260;
                }
                else dragFrom = Rectangle.Empty;
            }
            if (key == 0x1b && !up && captionDragging && captionSource != null)
            {
                var source = captionSource;
                captionSource = null;
                captionDragging = false;
                SendCaption(source, "cancel", captionStart);
                return new IntPtr(1);
            }
            if (key == 9 && !up && (Marshal.ReadInt32(data, 8) & 0x20) != 0)
            {
                if (!switching) switchOrigin = Win.GetForegroundWindow();
                switching = true;
                switchUntil = 0;
                taskbarPress = -1;
            }
            if (switching && up && (key == 0xa4 || key == 0xa5 || key == 0x12))
            {
                switching = false;
                switchUntil = StopwatchDeadline.Now + 900;
            }
            if (up && zoomModifier != 0 && key == zoomModifier)
            {
                zoomModifier = 0;
                // A new foreground queue may have appeared during the preview.
                // Pair Control and Win-up on that queue without releasing a held Ctrl.
                if (Win.GetAsyncKeyState(0x11) >= 0)
                {
                    var release = new KeyInput { Type = 1, Key = (ushort)key,
                        Scan = (ushort)Marshal.ReadInt32(data, 4), Flags = 3 };
                    if (SendInput(3, new[]{ neutralChord[0], neutralChord[1], release },
                                  Marshal.SizeOf(typeof(KeyInput))) == 3)
                        return new IntPtr(1);
                }
            }
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }
    bool ActivatedViaSwitcher(Record target, bool buttonDown)
    {
        if (buttonDown) switchUntil = 0;
        if (switching || switchUntil <= StopwatchDeadline.Now || target == null ||
            target.Handle == switchOrigin || Win.IsIconic(target.Handle)) return false;
        switchUntil = 0;
        return true;
    }
}
