using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Forms;

// Standalone window used by the Windows integration checks. It accepts control
// files only in its caller-provided scratch directory. The picker automation
// requires the exact helper PID and a matching fixture title.
class Fixture : Form
{
    sealed class Notice : Form
    {
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x00080080; // WS_EX_LAYERED | WS_EX_TOOLWINDOW
                return cp;
            }
        }
    }
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr h, int mode);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")]
    static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")]
    static extern bool GetClientRect(IntPtr h, out RECT rect);
    [DllImport("user32.dll")]
    static extern bool ClientToScreen(IntPtr h, ref POINT point);
    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    delegate bool EnumProc(IntPtr h, IntPtr c);
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumProc proc, IntPtr context);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr h, System.Text.StringBuilder text, int size);
    [StructLayout(LayoutKind.Sequential)]
    struct POINT
    {
        public int x, y;
    }
    [DllImport("user32.dll")]
    static extern IntPtr WindowFromPoint(POINT pt);
    [DllImport("user32.dll")]
    static extern IntPtr GetAncestor(IntPtr h, int flag);
    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr h, int message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr h, out RECT box);
    [DllImport("user32.dll")] static extern int GetWindowRgnBox(IntPtr h, out RECT box);
    [DllImport("user32.dll")]
    static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")]
    static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")]
    static extern bool GetCursorPos(out POINT pos);
    [DllImport("user32.dll")]
    static extern void mouse_event(int flags, int x, int y, int data, UIntPtr extra);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string name, string caption);
    [DllImport("user32.dll")]
    static extern short GetAsyncKeyState(int key);
    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT box, int size);
    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
    [DllImport("dwmapi.dll")]
    static extern int DwmFlush();
    static readonly bool SampleAtComposition = Environment.GetEnvironmentVariable("MANGOO_TEST_COMPOSITION") == "1";
    [StructLayout(LayoutKind.Sequential)]
    struct RECT
    {
        public int left, top, right, bottom;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Placement
    {
        public int length, flags, show;
        public POINT minimized, maximized;
        public RECT normal;
    }
    [DllImport("user32.dll")]
    static extern bool GetWindowPlacement(IntPtr h, ref Placement position);
    static string WindowStateRow(IntPtr h, int pid, string name)
    {
        int frame;
        var position = new Placement { length = Marshal.SizeOf(typeof(Placement)) };
        if (!GetWindowPlacement(h, ref position)) throw new Exception("window-placement-missing");
        if (DwmGetWindowAttribute(h, 1, out frame, 4) != 0) frame = -1;
        var box = position.normal;
        return String.Join(",", h.ToInt64(), pid, name, IsZoomed(h), IsIconic(h), frame,
            box.left, box.top, box.right, box.bottom);
    }
    readonly TextBox input = new TextBox { Dock = DockStyle.Fill, Multiline = true, ScrollBars = ScrollBars.Vertical };
    readonly Button open = new Button { Text = "Open dialog", Dock = DockStyle.Bottom };
    readonly string folder;
    readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer { Interval = 60 };
    Form modal;
    Form splitDocument;
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern bool SetProp(IntPtr h, string key, IntPtr value);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr RemoveProp(IntPtr h, string key);
    Form paletteOwner;
    Form sibling;
    [DllImport("user32.dll")]
    static extern IntPtr GetWindow(IntPtr h, uint cmd);
    static bool NamedSurface(IntPtr handle, int pid, string name)
    {
        int actual;
        GetWindowThreadProcessId(handle, out actual);
        if (actual != pid) return false;
        var caption = new System.Text.StringBuilder(256);
        GetWindowText(handle, caption, 256);
        return caption.ToString() == name;
    }
    static List<string> CaptionBounds(int pid, string delimiter)
    {
        var pieces = new List<string>();
        EnumWindows(delegate(IntPtr h, IntPtr ignored) {
            RECT r;
            if (IsWindowVisible(h) && NamedSurface(h, pid, "窗口操作") && GetWindowRect(h, out r))
                pieces.Add(String.Join(delimiter, r.left, r.top, r.right - r.left, r.bottom - r.top));
            return true;
        }, IntPtr.Zero);
        return pieces;
    }
    static IntPtr FindSurface(int pid, string name)
    {
        IntPtr result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr c) {
            if (!NamedSurface(h, pid, name)) return true;
            result = h;
            return false;
        }, IntPtr.Zero);
        return result;
    }
    void PickMany(int pid, string[] titles)
    {
        var h = FindSurface(pid, "选择要添加的窗口");
        if (h == IntPtr.Zero) throw new Exception("picker-not-found");
        var root = AutomationElement.FromHandle(h);
        var search = root.FindFirst(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit));
        if (search == null) throw new Exception("picker-not-found");
        var query = (ValuePattern)search.GetCurrentPattern(ValuePattern.Pattern);
        var list = root.FindFirst(TreeScope.Descendants,new PropertyCondition(AutomationElement.AutomationIdProperty,"Windows"));
        if (list == null) throw new Exception("fixture-list-not-found");
        var counts = new System.Collections.Generic.Dictionary<string,int>();
        foreach (var title in titles)
        {
            query.SetValue(title);
            int index; counts.TryGetValue(title,out index);
            var matches = new System.Collections.Generic.List<AutomationElement>();
            for (int attempt = 0; attempt < 14; attempt++)
            {
                Thread.Sleep(50);
                matches.Clear();
                foreach (AutomationElement row in list.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.ListItem)))
                    if (row.Current.Name.StartsWith(title,StringComparison.Ordinal)) matches.Add(row);
                if (matches.Count > index) break;
            }
            if (matches.Count <= index) throw new Exception("fixture-row-not-found: query " + counts.Count + ", expected " + (index+1) + ", found " + matches.Count);
            var select = (SelectionItemPattern)matches[index].GetCurrentPattern(SelectionItemPattern.Pattern);
            if (!select.Current.IsSelected) select.AddToSelection();
            counts[title] = index + 1;
        }
        var add = root.FindFirst(TreeScope.Descendants,new PropertyCondition(AutomationElement.AutomationIdProperty,"Add"));
        if (add == null) throw new Exception("picker-count-mismatch");
        ((InvokePattern)add.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
    }
    static System.Collections.IEnumerable Candidates(string helper, int hostPid)
    {
        var win = System.Reflection.Assembly.LoadFile(helper).GetType("Win");
        return (System.Collections.IEnumerable)win.GetMethod("Candidates").Invoke(null, new object[] { hostPid });
    }
    void Pick(int pid, string title, string helper, int hostPid)
    {
        IntPtr h = FindSurface(pid, "选择要添加的窗口");
        if (h == IntPtr.Zero)
            throw new Exception("picker-not-found");
        var picker = AutomationElement.FromHandle(h);
        var list = picker.FindFirst(TreeScope.Descendants, new PropertyCondition(
                AutomationElement.NameProperty, "窗口列表"));
        var button = picker.FindFirst(TreeScope.Descendants, new PropertyCondition(
                AutomationElement.AutomationIdProperty, "Add"));
        if (list == null || button == null)
            throw new Exception("picker-not-found");
        if (button.Current.Name != "添加" || button.Current.ControlType != ControlType.Button)
            throw new Exception("invalid-picker-action");
        // Application filters and action buttons also expose names. Query only
        // the actual rows so UIA does not walk unrelated controls for each pick.
        var listItem = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem);
        string marker = Path.GetFileName(Path.GetDirectoryName(folder));
        var observed = new System.Collections.Generic.HashSet<string>();
        if (helper != null)
        {
            foreach (object candidate in Candidates(helper, hostPid))
            {
                string name = (string)candidate.GetType().GetField("Title").GetValue(candidate);
                if (name.Contains(marker)) observed.Add("candidate " + name);
            }
            foreach (AutomationElement item in list.FindAll(TreeScope.Children, listItem))
            {
                string name = item.Current.Name;
                if (name.Contains(marker)) observed.Add("picker " + name);
            }
            if (observed.Count > 0)
                File.WriteAllText(Path.Combine(folder,"picker-"+title.Split(' ')[0]+".txt"),String.Join("\n",observed));
        }
        var search = picker.FindFirst(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
        if (search != null) {
            var value = (ValuePattern)search.GetCurrentPattern(ValuePattern.Pattern);
            if (value.Current.Value != title) value.SetValue(title);
        }
        var elements = list.FindAll(TreeScope.Children, listItem);
        foreach (AutomationElement item in elements)
        {
            var name = item.Current.Name;
            if (name != title && !name.StartsWith(title + " - ", StringComparison.Ordinal))
                continue;
            ((SelectionItemPattern)item.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
            AwaitPicker(() => button.Current.IsEnabled, "picker-action-not-enabled");
            ((InvokePattern)button.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
            return;
        }
        throw new Exception("fixture-row-not-found: " + elements.Count + " window rows");
    }
    void CaptureFixtureSurface(IntPtr hwnd, string name, bool withEditor = false, IntPtr ownedPopup = default(IntPtr),
                               IntPtr activeEditor = default(IntPtr))
    {
        RECT r;
        if (DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0)
            throw new Exception("fixture-surface-unavailable");
        var rect = Rectangle.FromLTRB(r.left + 5, r.top + 5, r.right - 5, r.bottom - 5);
        foreach (int x in new[] { rect.Left, rect.Left + rect.Width/2, rect.Right-1 })
            foreach (int y in new[] { rect.Top, rect.Top + rect.Height/2, rect.Bottom-1 })
            {
                var source = GetAncestor(WindowFromPoint(new POINT { x = x, y = y }), 2);
                if (source != hwnd && !(activeEditor != IntPtr.Zero && source == activeEditor) && !(withEditor && (source == Handle ||
                    (splitDocument != null && splitDocument.IsHandleCreated && source == splitDocument.Handle))) &&
                    !(source == ownedPopup && ownedPopup != IntPtr.Zero && GetWindow(ownedPopup, 4) == hwnd))
                    throw new Exception("fixture-surface-obscured: " + name + " at " + x + "," + y + " by " + source);
            }
        using (var bitmap = new Bitmap(rect.Width, rect.Height))
        using (var graphics = Graphics.FromImage(bitmap))
        {
            graphics.CopyFromScreen(rect.Location, Point.Empty, rect.Size);
            bitmap.Save(Path.Combine(folder, name + ".png"), System.Drawing.Imaging.ImageFormat.Png);
        }
    }
    void SampleSwitches(IntPtr host, Point blank, int? neighborX)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var area = input.PointToScreen(new Point(285, 75));
        var result = new List<string>();
        using (var image = new Bitmap(neighborX.HasValue ? neighborX.Value - area.X + 2 : 3, 3))
        using (var graphics = Graphics.FromImage(image))
        {
            for (int i = 0; i < 8; i++)
            {
                bool toEditor = i % 2 == 0;
                IntPtr expected = toEditor ? Handle : host;
                ClickOwnedPoint(toEditor ? input.PointToScreen(new Point(24,40)) : blank, expected, 0);
                var time = Stopwatch.StartNew();
                int hits = 0, painted = 0, samples = 0, black = 0, visible = 0;
                while (time.ElapsedMilliseconds < 295)
                {
                    Application.DoEvents();
                    graphics.CopyFromScreen(area, Point.Empty, image.Size);
                    var color = image.GetPixel(1,1);
                    if (color.R > 215 && color.G > 215 && color.B > 215) painted++;
                    if (color.R < 16 && color.G < 16 && color.B < 16) black++;
                    if (neighborX.HasValue)
                    {
                        var peer = image.GetPixel(neighborX.Value - area.X, 1);
                        if (peer.G > 164 && peer.R < 75 && peer.B < 190) visible++;
                    }
                    if (GetAncestor(WindowFromPoint(new POINT { x = area.X, y = area.Y }), 2) == Handle) hits++;
                    samples++;
                    Thread.Sleep(5);
                }
                result.Add(String.Join(",", toEditor ? "editor" : "host", samples, hits, painted, black,
                                       GetForegroundWindow() == expected ? 1 : 0, visible));
            }
        }
        File.WriteAllLines(Path.Combine(folder, "activation.csv"), result);
    }
    static int ProbeMarker(Bitmap image, int start)
    {
        for (int y = 1; y < image.Height; y += 4)
        for (int x = start; x < Math.Min(start + 110, image.Width); x++)
        {
            var c = image.GetPixel(x, y);
            if (c.R < 10 && c.G > 245 && c.B > 60 && c.B < 85) return x;
        }
        return -1;
    }
    static int SampleLayer(IntPtr hwnd)
    {
        uint key, flags;
        byte alpha;
        return GetLayeredWindowAttributes(hwnd, out key, out alpha, out flags) && (flags & 2) != 0 ? (int)alpha : -1;
    }
    void SampleMotion(string name, int helperPid, int marker = 0)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        bool moving = name != "zoom";
        var editor = Handle;
        // Stay beyond the editor text and inside its white page at every scale.
        var probe = input.PointToScreen(moving ? new Point(240,110) : new Point(150,83));
        if (GetAncestor(WindowFromPoint(new POINT { x = probe.X, y = probe.Y }), 2) != editor)
            throw new Exception("editor-obscured");
        var strip = moving ? FindSurface(helperPid, "窗口操作") : IntPtr.Zero;
        RECT initial = new RECT(), control = new RECT();
        if (moving && (!IsCaption(strip) || !GetWindowRect(editor, out initial) || !GetWindowRect(strip, out control)))
            throw new Exception("caption-missing");
        var origin = moving ? new Point(marker > 0 ? Math.Min(probe.X-1, marker-9) : probe.X-1,control.top-6)
                            : new Point(probe.X-142, probe.Y-82);
        int edgeWidth = control.right - origin.X + 96;
        int markerStart = marker > 0 ? marker - 9 - origin.X : 0;
        var worker = new Thread(delegate() {
            var rows = new List<string>();
            var time = Stopwatch.StartNew();
            Bitmap firstMove = null;
            int firstEdge = 0;
            using (var image = moving ? new Bitmap(Math.Max(edgeWidth, markerStart+110), probe.Y-origin.Y+3) : new Bitmap(336,190))
            using (var graphics = Graphics.FromImage(image))
            {
                while (time.ElapsedMilliseconds < (marker > 0 ? 1350 : moving ? 770 : 2250))
                {
                    graphics.CopyFromScreen(origin, Point.Empty, image.Size);
                    var color = moving ? image.GetPixel(Math.Max(1,probe.X-origin.X),image.Height-2) : image.GetPixel(143,83);
                    if (!moving && (color.R < 215 || color.G < 215 || color.B < 215) && firstMove == null)
                        firstMove = (Bitmap)image.Clone();
                    int x = 0, y = 0, delta = 0;
                    RECT next, bar, check;
                    if (moving && GetWindowRect(editor,out next) && GetWindowRect(strip,out bar) &&
                        GetWindowRect(editor,out check) && next.left == check.left && next.top == check.top)
                    {
                        x = next.left - initial.left;
                        y = next.top - initial.top;
                        delta = Math.Max(Math.Abs(bar.left-control.left-x), Math.Abs(bar.top-control.top-y));
                    }
                    int inset = 0, topGap = 0, edge = 0, mark = 0;
                    if (moving)
                    {
                        // Measure both visible edges from one DWM frame. Separate
                        // GetWindowRect calls can straddle the next position update.
                        int right=edgeWidth-1, top=0;
                        while (right>0 && image.GetPixel(right,image.Height-10).R<215) right--;
                        int glass=Math.Max(0, right-(control.right-control.left)-36);
                        while (top<image.Height-20 && image.GetPixel(glass,top).R<215) top++;
                        while (glass<right && image.GetPixel(glass,top+14).R>149) glass++;
                        int gy=top;
                        while (gy<top+19 && image.GetPixel(Math.Min(glass+42,image.Width-1),gy).R>149) gy++;
                        inset = right-glass;
                        topGap=gy-top;
                        edge=right;
                        if (rows.Count == 0) firstEdge = edge;
                        if (name == "motion" && firstMove == null && edge != firstEdge)
                            firstMove = (Bitmap)image.Clone();
                        if (marker > 0) mark = ProbeMarker(image, markerStart);
                        if (rows.Count == 0 || (marker == 0 && delta != 0) || Math.Abs(inset-(control.right-control.left))>3)
                            image.Save(Path.Combine(folder, name+"-"+rows.Count+".png"), System.Drawing.Imaging.ImageFormat.Png);
                    }
                    rows.Add(String.Join(",", time.ElapsedMilliseconds,color.R,color.G,color.B,x,y,delta,inset,topGap,
                                         moving && IsWindowVisible(strip) ? 1 : 0,edge,mark,
                                         name == "pan" ? -1 : SampleLayer(editor)));
                    Thread.Sleep(6);
                }
            }
            if (firstMove != null)
                using (firstMove) firstMove.Save(Path.Combine(folder, moving ? "first-move.png" : "zoom-gap.png"), System.Drawing.Imaging.ImageFormat.Png);
            File.WriteAllLines(Path.Combine(folder, name+".csv"), rows);
        });
        worker.IsBackground = true;
        worker.Start();
    }
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("gdi32.dll")]
    static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h, IntPtr source, int fromX, int fromY, int rop);
    static IntPtr FindStrip(int pid, int x, int y)
    {
        var result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr ignored) {
            int actual;
            RECT rect;
            GetWindowThreadProcessId(h, out actual);
            if (actual != pid || !IsWindowVisible(h) || !GetWindowRect(h, out rect) ||
                rect.left>x || rect.right<=x || rect.top>y || rect.bottom<=y)
                return true;
            var label = new System.Text.StringBuilder(32);
            GetWindowText(h, label, 32);
            if (label.ToString() != "窗口操作") return true;
            result = h;
            return false;
        }, IntPtr.Zero);
        if (result == IntPtr.Zero) throw new Exception("caption-not-found");
        return result;
    }
    static int StripTop(IntPtr strip)
    {
        RECT rect;
        return IsWindowVisible(strip) && GetWindowRect(strip, out rect) ? rect.top : -1;
    }
    static void ReadStrips(IntPtr first, IntPtr second, out int a, out int b)
    {
        // Two separate GetWindowRect calls can straddle a single batched move.
        // Recheck both handles while retaining the independent screen sample.
        for (int attempt=0; ; attempt++)
        {
            a=StripTop(first);
            b=StripTop(second);
            if (attempt>=2 || (a==StripTop(first) && b==StripTop(second))) return;
        }
    }
    static int GlassTop(Bitmap image, int x, int body, int height)
    {
        int inset = Math.Max(8, (int)Math.Ceiling(height * .4));
        if (height < 10 || body < height + 8 || x < inset || x + inset >= image.Width) return -1;
        // The native title and its three-button overlay need not have the same height.
        // Locate the glass edge and the centered minus stroke independently of DPI.
        for (int y = Math.Max(1, body - Math.Max(height + 7, 44)); y <= body - Math.Min(height - 2, 12); y++)
        {
            // Selection tints the whole title. Measure the horizontal edge
            // across the button instead of assuming a white title.
            int above = image.GetPixel(x, y - 1).G, glass = image.GetPixel(x, y).G;
            if (glass < 32 || above - glass < 48 || Math.Abs(image.GetPixel(x,y+2).G-glass) > 16 ||
                image.GetPixel(x-inset, y-1).G - image.GetPixel(x-inset, y).G < 36 ||
                image.GetPixel(x+inset, y-1).G - image.GetPixel(x+inset, y).G < 36) continue;
            int strokes = 0;
            for (int row = y + height/2 - 4; row < image.Height && row <= y + height/2 + 4; row++)
            {
                int background = Math.Max(image.GetPixel(x-inset,row).R, image.GetPixel(x+inset,row).R);
                for (int col = x-3; col <= x+3; col++)
                    if (image.GetPixel(col,row).R - background > 50) strokes++;
            }
            if (strokes >= 3) return y;
        }
        return -1;
    }
    // The first icon in a 130 x 28 strip is 110 px from the right edge
    // and 16 px below the top at 1:1. Measure its pixels independently.
    static int MinusError(Bitmap image, int edge, int top)
    {
        if (edge < 0 || top < 0) return -1;
        int cx = edge - 110, cy = top + 16;
        int dx = 21, dy = 16;
        int left = image.Width, right = -1, first = image.Height, last = -1;
        for (int y = Math.Max(0,cy-dy); y <= Math.Min(cy+dy,image.Height-1); y++)
        for (int x = Math.Max(0,cx-dx); x <= Math.Min(cx+dx,image.Width-1); x++)
        {
            var pixel = image.GetPixel(x,y);
            if (pixel.R<=61 || pixel.G<=85 || pixel.B<=94 || (pixel.R<=95 && pixel.G<=108) ||
                SelectionPixel(pixel)) continue;
            left = Math.Min(left,x);
            right = Math.Max(right,x);
            first = Math.Min(first,y);
            last = Math.Max(last,y);
        }
        if (right < 0) return -1;
        return (int)Math.Ceiling(Math.Max(Math.Abs((left+right+1)*.5-cx), Math.Abs((first+last+1)*.5-cy)));
    }
    void ProbeClientClip(IntPtr source, int x, int y)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var rows = new List<string>();
        var watch = Stopwatch.StartNew();
        var point = new POINT { x = x, y = y };
        do
        {
            RECT region;
            int shape = GetWindowRgnBox(source, out region);
            point.x = x - 5;
            bool inside = GetAncestor(WindowFromPoint(point), 2) == source;
            point.x = x + 5;
            bool outside = GetAncestor(WindowFromPoint(point), 2) == source;
            rows.Add(String.Join(",", watch.ElapsedMilliseconds, shape, region.left, region.right,
                                 inside ? 1 : 0, outside ? 1 : 0));
            Thread.Sleep(4);
        } while (watch.ElapsedMilliseconds < 380);
        File.WriteAllLines(Path.Combine(folder, "hit-area.csv"), rows);
    }
    void InspectExterior(string name)
    {
        RECT visible;
        if (Environment.UserName != "WDAGUtilityAccount" ||
            DwmGetWindowAttribute(Handle,9,out visible,16) != 0 || GetForegroundWindow() != Handle)
            throw new Exception("active test host required");
        var frame = Rectangle.FromLTRB(visible.left,visible.top,visible.right,visible.bottom);
        var area = Rectangle.Inflate(frame,80,80);
        if (!Screen.FromHandle(Handle).WorkingArea.Contains(area)) throw new Exception("test bounds");
        string reference = Path.Combine(folder,"exterior-before.png");
        int different = 0;
        using (var image = new Bitmap(area.Width,area.Height))
        using (var graphics = Graphics.FromImage(image))
        {
            graphics.CopyFromScreen(area.Location, Point.Empty, area.Size);
            image.Save(Path.Combine(folder,"exterior-"+name+".png"),System.Drawing.Imaging.ImageFormat.Png);
            using (var original = new Bitmap(reference))
            {
                for (int y=0; y<area.Height; y++)
                for (int x=0; x<area.Width; x++)
                {
                    if (frame.Contains(x+area.X,y+area.Y)) continue;
                    var a = original.GetPixel(x,y);
                    var b = image.GetPixel(x,y);
                    if (Math.Max(Math.Abs(a.R-b.R),Math.Max(Math.Abs(a.G-b.G),Math.Abs(a.B-b.B)))>2)
                        different++;
                }
            }
        }
        File.WriteAllText(Path.Combine(folder,"samples"),different.ToString());
    }
    // Read the host, two native documents and the minimap from the same
    // desktop frame. HWND positions alone do not include composition lag.
    static bool AlignedMap(Bitmap image, int leftEdge)
    {
        if (leftEdge < 0) return false;
        int right = 320 + (leftEdge - 65) / 4, bottom = 507 + (leftEdge - 65) / 8;
        Predicate<Color> accent = c => c.R > 110 && c.R < 190 && c.G > 173 && c.B > 197;
        Predicate<Color> preview = c => c.G > 160 && c.R < 80 && c.B < 205;
        return accent(image.GetPixel(225, 482)) && accent(image.GetPixel(248, 452)) &&
               (accent(image.GetPixel(right - 1, 482)) || accent(image.GetPixel(right - 2, 482))) &&
               (accent(image.GetPixel(248, bottom - 1)) || accent(image.GetPixel(248, bottom - 2))) &&
               preview(image.GetPixel(right - 66, 478)) && preview(image.GetPixel(right - 11, 478)) &&
               !preview(image.GetPixel(right - 71, 478)) && !preview(image.GetPixel(right - 6, 478));
    }
    static bool SelectionPixel(Color color)
    {
        return Math.Abs(color.R-152)<=12 && Math.Abs(color.G-205)<=12 && Math.Abs(color.B-233)<=12;
    }
    volatile bool samplingCenter;
    void SampleContainer(bool zoom, int helperPid, bool outlines)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var host = Handle;
        var origin = PointToScreen(Point.Empty);
        var p = PointToScreen(new Point(150,-14));
        var hit = new POINT { x=p.X, y=p.Y };
        if (!zoom && (GetAncestor(WindowFromPoint(hit),2)!=host || GetAsyncKeyState(1)<0 ||
            SendMessage(host,0x84,IntPtr.Zero,new IntPtr((p.Y<<16)|p.X)).ToInt32()!=2))
            throw new Exception("host-title-not-hittable");
        var first = FindStrip(helperPid,origin.X+400,origin.Y+81);
        var second = FindStrip(helperPid,origin.X+900,origin.Y+352);
        var file = Path.Combine(folder,zoom ? "center" : "host");
        samplingCenter = zoom;
        var sampler = new Thread(delegate() {
            var rows = new List<string>();
            var time = Stopwatch.StartNew();
            Predicate<Color> red = c => c.R>210 && c.G<95 && c.B<80;
            Predicate<Color> green = c => c.G>164 && c.R<75 && c.B<190;
            Predicate<Color> blue = c => c.B>241 && c.R<45 && c.G>73 && c.G<111;
            using (var image = new Bitmap(965,zoom ? 579 : 810))
            using (var graphics = Graphics.FromImage(image))
            {
                Func<int,int,int,Predicate<Color>,int> row = (x, y, end, color) => {
                    while (y<end && !color(image.GetPixel(x,y))) y++;
                    return y<end ? y : -1;
                };
                Func<int,int,int,Predicate<Color>,int> edge = (x,y,step,color) => {
                    while (x>=0 && x<image.Width) {
                        if (color(image.GetPixel(x,y))) return x+(step<0 ? 1 : 0);
                        x+=step;
                    }
                    return -1;
                };
                Func<int,int,bool> selectedEdge = (x,y) => {
                    if (x<0 || x>=image.Width) return false;
                    return SelectionPixel(image.GetPixel(x,y));
                };
                while (zoom ? samplingCenter && time.ElapsedMilliseconds < 15000 : time.ElapsedMilliseconds < 2400)
                {
                    // Read host, windows and caption glyphs at a composition boundary.
                    if (!zoom && SampleAtComposition) DwmFlush();
                    int a0,b0;
                    ReadStrips(first,second,out a0,out b0);
                    var src=GetDC(IntPtr.Zero);
                    var dst=graphics.GetHdc();
                    bool copied;
                    try { copied=BitBlt(dst,0,0,image.Width,image.Height,src,origin.X,origin.Y,0x40cc0020); }
                    finally { graphics.ReleaseHdc(dst); ReleaseDC(IntPtr.Zero,src); }
                    if (!copied) break;
                    int a1,b1;
                    ReadStrips(first,second,out a1,out b1);
                    int a=zoom ? edge(0,267,1,red) : row(29,0,261,blue);
                    int b=zoom ? edge(499,267,-1,red) : row(203,50,375,red);
                    int c=zoom ? edge(501,372,1,green) : row(630,320,626,green);
                    int d=zoom ? edge(964,372,-1,green) : row(86,553,810,green);
                    if (rows.Count==0 || rows.Count==19 || rows.Count==45)
                        image.Save(file+"-"+rows.Count+".png",System.Drawing.Imaging.ImageFormat.Png);
                    string sample = String.Join(",",time.ElapsedMilliseconds,a,b,c,d,a0,b0,a1,b1);
                    if (!zoom)
                    {
                        Predicate<Color> glyph = v => v.R>210 && v.G>210 && v.B>210;
                        int firstGlyph=row(354,Math.Max(0,b),Math.Max(0,b+34),glyph);
                        int secondGlyph=row(824,Math.Max(0,c),Math.Max(0,c+34),glyph);
                        sample += "," + firstGlyph + "," + secondGlyph;
                    }
                    else
                    {
                        int top0 = row(Math.Max(0,(a+b)/2),52,281,red);
                        int top1 = row(Math.Max(0,(c+d)/2),319,427,green);
                        int error1 = MinusError(image, b, top0);
                        int error2 = MinusError(image, d, top1);
                        // Once the document has cleared the old button, the
                        // blue field there must be free of the original strip.
                        bool duplicate = (top0 >= 100 && MinusError(image,465,70) >= 0) ||
                                         (d > 0 && d < 800 && MinusError(image,935,340) >= 0);
                        bool mapAligned = AlignedMap(image, a);
                        sample += "," + error1 + "," + error2 + "," + (duplicate ? 1 : 0) + "," + (mapAligned ? 0 : 1);
                        int missingEdges = (selectedEdge(a-1,267) ? 0 : 1) | (selectedEdge(b,267) ? 0 : 2) |
                            (selectedEdge(c-1,372) ? 0 : 4) | (selectedEdge(d,372) ? 0 : 8);
                        sample += "," + missingEdges;
                        if (!mapAligned || duplicate || error1 < 0 || error2 < 0 || error1 > 3 || error2 > 3 ||
                            (outlines && missingEdges != 0))
                            image.Save(file+"-strip-"+rows.Count+".png",System.Drawing.Imaging.ImageFormat.Png);
                    }
                    rows.Add(sample);
                    if (zoom || !SampleAtComposition) Thread.Sleep(5);
                }
            }
            File.WriteAllLines(file+".csv",rows);
        }) { IsBackground = true };
        sampler.Start();
        if (zoom) return;
        new Thread(delegate() {
            POINT cursor;
            GetCursorPos(out cursor);
            Thread.Sleep(145);
            if (GetAsyncKeyState(1)<0 || GetAncestor(WindowFromPoint(hit),2)!=host) return;
            SetCursorPos(hit.x,hit.y);
            mouse_event(2,0,0,0,UIntPtr.Zero);
            try
            {
                Thread.Sleep(95);
                for (int i=1;i<=50;i++)
                {
                    int step=i<=30 ? i : 60-i;
                    SetCursorPos(hit.x,hit.y+step*6);
                    Thread.Sleep(19);
                }
                // The move loop consumes coalesced positions. Hold the final point
                // for two refreshes before releasing and restoring the test cursor.
                Thread.Sleep(64);
            }
            finally
            {
                mouse_event(4,0,0,0,UIntPtr.Zero);
                Thread.Sleep(32);
                SetCursorPos(cursor.x,cursor.y);
            }
        }) { IsBackground = true }.Start();
    }
    static RECT ClientFrame(IntPtr host)
    {
        // DOM coordinates start at the client origin. The visible frame
        // includes a variable number of non-client pixels at fractional DPI.
        RECT client;
        var point = new POINT();
        if (!GetClientRect(host, out client) || !ClientToScreen(host, ref point))
            throw new Exception("host-not-found");
        client.left = point.x;
        client.top = point.y;
        client.right += point.x;
        client.bottom += point.y;
        return client;
    }
    void SampleWheel(string[] cmd)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var host = Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
        var r = ClientFrame(host);
        var region = new Rectangle(r.left+Int32.Parse(cmd[2]), r.top+Int32.Parse(cmd[3]),
                                   Int32.Parse(cmd[4]), Int32.Parse(cmd[5]));
        if (!Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom).Contains(region)) throw new Exception("outside test canvas");
        if (!Screen.FromHandle(host).Bounds.Contains(region)) throw new Exception("wheel sample crosses a display edge");
        bool handoff = cmd.Length > 8 && cmd[8] == "handoff";
        bool immediate = handoff && cmd.Length > 9 && cmd[9] == "immediate";
        int releasedAt = -1;
        var gestureTime = Stopwatch.StartNew();
        var anchor = new POINT { x = r.left+Int32.Parse(cmd[6]), y = r.top+Int32.Parse(cmd[7]) };
        var hit = GetAncestor(WindowFromPoint(anchor),2);
        if (!region.Contains(anchor.x,anchor.y) || GetAsyncKeyState(1)<0 || GetAsyncKeyState(0x5b)<0 ||
            (hit != host && hit != Handle && (splitDocument == null || hit != splitDocument.Handle)))
            throw new Exception("wheel target obscured");
        SetCursorPos(anchor.x,anchor.y);
        var sampler = new Thread(delegate() {
            var rows = new List<string>();
            using (var image = new Bitmap(region.Width,region.Height))
            using (var graphics = Graphics.FromImage(image))
            {
                Func<int,int,int> edge = (row,step) => {
                    for (int x=step>0 ? 0 : region.Width-1; x>=0 && x<region.Width; x+=step)
                    {
                        var c=image.GetPixel(x,row);
                        if (row==0 ? c.G>174 && c.R<74 && c.B<162 : c.R>194 && c.G<96 && c.B<90) return x;
                    }
                    return -1;
                };
                double ratio = 0;
                int deviations = 0;
                while(gestureTime.ElapsedMilliseconds < 8000)
                {
                    int end = Thread.VolatileRead(ref releasedAt);
                    // Input delivery also waits on the desktop. Sample the return from actual key-up.
                    if (end >= 0 && (!handoff || gestureTime.ElapsedMilliseconds >= Math.Max(3500, end + 1400))) break;
                    graphics.CopyFromScreen(region.Location, Point.Empty, region.Size);
                    int a=edge(0,1), b=edge(0,-1), c=edge(region.Height-1,1), d=edge(region.Height-1,-1);
                    if (rows.Count == 0 && d > c) ratio = (b-a)/(double)(d-c);
                    bool skew = a < 0 || c < 0 || Math.Abs(b-a-ratio*(d-c)) > 3;
                    if (rows.Count==0 || rows.Count==17 || (handoff && rows.Count==46) || (skew && deviations++ < 3))
                        image.Save(Path.Combine(folder,(handoff ? "handoff-" : "wheel-")+rows.Count+".png"),System.Drawing.Imaging.ImageFormat.Png);
                    rows.Add(String.Join(",",gestureTime.ElapsedMilliseconds,a,b,c,d));
                    Thread.Sleep(6);
                }
            }
            if (handoff) File.WriteAllText(Path.Combine(folder,"handoff-release"),Thread.VolatileRead(ref releasedAt).ToString());
            File.WriteAllLines(Path.Combine(folder,handoff ? "handoff.csv" : "wheel.csv"),rows);
        }) { IsBackground = true };
        sampler.Start();
        // Use the system gesture. Reverse at the same anchor before releasing
        // Win to measure a full round trip independent of nearest-card focus.
        new Thread(delegate() {
            Thread.Sleep(80);
            keybd_event(0x5b,0,1,UIntPtr.Zero);
            try
            {
                Thread.Sleep(immediate ? 2 : 40);
                for (int i=0; i<(handoff ? 24 : 18); i++)
                {
                    mouse_event(0x0800,0,0,handoff && i>=12 ? 19 : -19,UIntPtr.Zero);
                    Thread.Sleep(78);
                }
                if (!handoff) Thread.Sleep(150);
            }
            finally
            {
                keybd_event(0x5b,0,3,UIntPtr.Zero);
                Thread.VolatileWrite(ref releasedAt, (int)gestureTime.ElapsedMilliseconds);
            }
        }) { IsBackground = true }.Start();
    }
    // Sample the HTML card, projected clients, glass and map in a single
    // desktop read including layered windows. Bracket it with HWND positions.
    static bool ReadDisplay(Graphics graphics, Bitmap image, int x, int y)
    {
        var src = GetDC(IntPtr.Zero);
        var dst = graphics.GetHdc();
        try { return BitBlt(dst,0,0,image.Width,image.Height,src,x,y,0x40cc0020); }
        finally { graphics.ReleaseHdc(dst); ReleaseDC(IntPtr.Zero,src); }
    }
    volatile bool samplingBatch;
    void SampleBatch(bool live)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var origin = PointToScreen(Point.Empty);
        samplingBatch = true;
        new Thread(delegate() {
            var rows = new List<string>();
            var clock = Stopwatch.StartNew();
            using (var pixels = new Bitmap(980, 670))
            using (var graphics = Graphics.FromImage(pixels))
            {
                int saved = 0;
                while (samplingBatch && clock.ElapsedMilliseconds < 15000)
                {
                    if (!ReadDisplay(graphics,pixels,origin.X,origin.Y)) break;
                    int top=-1, bottom=-1, leaks=0;
                    for (int y=0;y<pixels.Height;y++)
                    {
                        var pixel = pixels.GetPixel(352,y);
                        if (pixel.R<75 && pixel.G>164 && pixel.B<190)
                        {
                            if (top<0) top=y;
                            bottom=y;
                        }
                        if (y>=58 && y<647) continue;
                        for (int x=42;x<950;x+=47)
                        {
                            var guard = pixels.GetPixel(x,y);
                            if ((guard.R>210 && guard.G<95 && guard.B<80) || SelectionPixel(guard)) leaks++;
                        }
                    }
                    bool edges=top>0 && bottom<669 && SelectionPixel(pixels.GetPixel(352,top-1)) &&
                        SelectionPixel(pixels.GetPixel(352,bottom+1));
                    bool stable = true;
                    if (live)
                    {
                        // The client nearest the host edge keeps its compositor backing at 1:1.
                        foreach (int x in new[] { 24, 117, 209, 494, 587, 679 })
                        {
                            var side = pixels.GetPixel(x, 345);
                            if (side.R < 210 || side.G > 95 || side.B > 80) stable = false;
                        }
                    }
                    if (rows.Count==0 || ((!edges || leaks>0 || !stable) && saved++<5))
                        pixels.Save(Path.Combine(folder,"batch-"+rows.Count+".png"),System.Drawing.Imaging.ImageFormat.Png);
                    rows.Add(String.Join(",",clock.ElapsedMilliseconds,top,bottom,leaks,edges?0:1,stable?0:1));
                    Thread.Sleep(4);
                }
            }
            var file = Path.Combine(folder,"batch.csv");
            File.WriteAllLines(file+".tmp",rows);
            File.Move(file+".tmp",file);
        }) { IsBackground = true }.Start();
    }
    volatile bool samplingCutouts;
    void SampleCutouts()
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var origin = PointToScreen(Point.Empty);
        samplingCutouts = true;
        new Thread(delegate() {
            var rows = new List<string>();
            var clock = Stopwatch.StartNew();
            using (var pixels = new Bitmap(440, 510))
            using (var graphics = Graphics.FromImage(pixels))
            {
                while (samplingCutouts && clock.ElapsedMilliseconds < 12000)
                {
                    if (!ReadDisplay(graphics, pixels, origin.X+80, origin.Y+80)) break;
                    var edge = pixels.GetPixel(10, 20);
                    int gaps = 0;
                    for (int y = 0; y < pixels.Height; y+=3)
                    {
                        var body = pixels.GetPixel(420, y);
                        if (body.R < 200 || body.B > 90) gaps++;
                    }
                    rows.Add(String.Join(",",clock.ElapsedMilliseconds,edge.B > 200 ? 1 : 0,gaps));
                    Thread.Sleep(4);
                }
            }
            var file = Path.Combine(folder, "cutouts.csv");
            File.WriteAllLines(file + ".tmp", rows);
            File.Move(file + ".tmp", file);
        }) { IsBackground = true }.Start();
    }
    volatile bool samplingWidgets;
    void SampleWidgets(string[] cmd)
    {
        if (Environment.UserName != "WDAGUtilityAccount" || cmd.Length != 12) throw new Exception("sandbox-only");
        var host = Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
        var box = ClientFrame(host);
        int[] points = Array.ConvertAll(cmd, s => s == cmd[0] ? 0 : Int32.Parse(s));
        samplingWidgets = true;
        new Thread(delegate() {
            var samples = new List<string>();
            var tones = new List<string>();
            bool moved = false;
            var clock = Stopwatch.StartNew();
            long finish = long.MaxValue;
            using (var image = new Bitmap(box.right-box.left,box.bottom-box.top))
            using (var graphics = Graphics.FromImage(image))
            {
                while (clock.ElapsedMilliseconds < 6000)
                {
                    // Include the released frame even when the driver coalesces
                    // moves or the compositor takes longer than the input loop.
                    if (!samplingWidgets && finish == long.MaxValue) finish = Math.Max(1650, clock.ElapsedMilliseconds+125);
                    if (!ReadDisplay(graphics,image,box.left,box.top)) return;
                    var ys = new List<int>();
                    for (int i = 2; i < points.Length; i += 2)
                    {
                        int found = -1;
                        for (int y = Math.Max(0,points[i+1]-18); y < Math.Min(image.Height,points[i+1]+115); y++)
                        {
                            var c = image.GetPixel(points[i],y);
                            if (i == 2 ? c.G>178 && c.R<70 && c.B<160 : c.B>230 && c.R<55 && c.G<118)
                            {
                                found = y;
                                break;
                            }
                        }
                        ys.Add(found);
                    }
                    if (ys.Contains(-1) && !File.Exists(Path.Combine(folder,"widget-missing.png")))
                        image.Save(Path.Combine(folder,"widget-missing.png"),System.Drawing.Imaging.ImageFormat.Png);
                    var row = new List<int>();
                    for (int i = 1; i < ys.Count; i++)
                    {
                        int x = points[2 + i*2];
                        int y = ys[i];
                        if (y < 0 || y + 24 >= image.Height || x < 5 || x+5 >= image.Width) { row.Add(-1); continue; }
                        int sum = 0;
                        for (int dy=16;dy<24;dy++) for (int dx=-5;dx<5;dx++)
                        {
                            var pixel = image.GetPixel(x+dx,y+dy);
                            sum += pixel.R+pixel.G+pixel.B;
                        }
                        row.Add(sum / 240);
                    }
                    tones.Add(String.Join(",",row));
                    if (!moved && ys[0]-points[3]>=28)
                    {
                        moved = true;
                        image.Save(Path.Combine(folder,"widget-drag.png"),System.Drawing.Imaging.ImageFormat.Png);
                    }
                    samples.Add(String.Join(",",ys));
                    if (clock.ElapsedMilliseconds >= finish) break;
                    Thread.Sleep(5);
                }
                image.Save(Path.Combine(folder,"widget-end.png"),System.Drawing.Imaging.ImageFormat.Png);
            }
            if (clock.ElapsedMilliseconds < finish) return;
            File.WriteAllLines(Path.Combine(folder,"widget-tones.csv"),tones);
            var file = Path.Combine(folder,"widgets.csv");
            File.WriteAllLines(file+".tmp",samples);
            File.Move(file+".tmp",file);
        }) { IsBackground = true }.Start();
    }
    void SampleScene(string[] cmd)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var host = Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
        var r = ClientFrame(host);
        string sample = cmd[0].Substring("sample-".Length);
        bool native = sample == "live";
        bool rapid = sample != "scene";
        int[] x = Array.ConvertAll(cmd, s => s == cmd[0] ? 0 : Int32.Parse(s));
        IntPtr left = FindStrip(x[16], r.left+x[7], r.top+x[14]), right = FindStrip(x[16], r.left+x[8], r.top+x[15]);
        RECT firstBar, secondBar;
        if (left == right || !GetWindowRect(left, out firstBar) || !GetWindowRect(right, out secondBar))
            throw new Exception("two-distinct-captions-required");
        var worker = new Thread(delegate() {
            var rows = new List<string>();
            const int range = 168;
            int height = Math.Min(r.bottom-r.top, Math.Max(Math.Max(x[3],x[12]),Math.Max(x[5],x[13]))+range);
            using (var image = new Bitmap(r.right-r.left,height))
            using (var graphics = Graphics.FromImage(image))
            {
                Predicate<Color> green = c => c.G>180 && c.R<70 && c.B<160;
                Predicate<Color> red = c => c.R>194 && c.G<96 && c.B<90;
                Func<int,int,Predicate<Color>,int> find = (column, first, test) => {
                    for (int y=Math.Max(0,first); y<Math.Min(first+range,image.Height); y++)
                        if (test(image.GetPixel(column,y))) return y;
                    return -1;
                };
                var time=Stopwatch.StartNew();
                var missing = false;
                int leftGap = 0, rightGap = 0, leftBarGap = 0, rightBarGap = 0;
                Bitmap mismatch = null;
                int lastY = 0;
                long lastTime = -100;
                int duration = native || sample == "title" || !rapid ? 2050 : 1370;
                if (SampleAtComposition && (native || sample == "title")) duration = 3100;
                while (time.ElapsedMilliseconds < duration)
                {
                    if (SampleAtComposition) DwmFlush();
                    int l0,r0;
                    ReadStrips(left,right,out l0,out r0);
                    // The rapid pass also samples between HWND moves so it can
                    // catch a renderer advancing before the native surfaces.
                    if (!rapid && l0 == lastY && time.ElapsedMilliseconds - lastTime < 100) { Thread.Sleep(2); continue; }
                    lastY = l0;
                    lastTime = time.ElapsedMilliseconds;
                    if (!ReadDisplay(graphics,image,r.left,r.top)) break;
                    int l1,r1;
                    ReadStrips(left,right,out l1,out r1);
                    int a=find(x[2],x[3],c=>c.B>230 && c.R<55 && c.G<118);
                    int b=find(x[4],x[5],green), c2=find(x[6],x[13],red);
                    int bar1=GlassTop(image,x[7],b,firstBar.bottom-firstBar.top);
                    int bar2=GlassTop(image,x[8],c2,secondBar.bottom-secondBar.top);
                    int mini1=find(x[9],x[12],green), mini2=find(x[10],x[12],red);
                    int view=find(x[11],x[12],c=>c.G>186 && c.B>202 && c.R<188);
                    rows.Add(String.Join(",",time.ElapsedMilliseconds,a,b,c2,bar1,bar2,mini1,mini2,view,l0,r0,l1,r1));
                    bool lost = a<0 || b<0 || c2<0 || bar1<0 || bar2<0 || mini1<0 || mini2<0 || view<0;
                    if (rows.Count == 1)
                    {
                        leftGap = b-a;
                        rightGap = c2-a;
                        leftBarGap = bar1-a;
                        rightBarGap = bar2-a;
                    }
                    if (!lost && mismatch == null &&
                        (Math.Abs(b-a-leftGap)>1 || Math.Abs(c2-a-rightGap)>1 ||
                         Math.Abs(bar1-a-leftBarGap)>1 || Math.Abs(bar2-a-rightBarGap)>1))
                        mismatch = (Bitmap)image.Clone();
                    if (rows.Count == 1 || (lost && !missing))
                        image.Save(Path.Combine(folder,sample+(lost ? "-missing.png" : "-sample.png")), System.Drawing.Imaging.ImageFormat.Png);
                    missing |= lost;
                    int idle = 6 - (int)(time.ElapsedMilliseconds - lastTime);
                    if (!SampleAtComposition && idle > 0) Thread.Sleep(idle);
                }
                if (mismatch != null) using (mismatch)
                    mismatch.Save(Path.Combine(folder, sample+"-drift.png"), System.Drawing.Imaging.ImageFormat.Png);
            }
            File.WriteAllLines(Path.Combine(folder,sample+".csv"),rows);
        });
        worker.IsBackground = true;
        worker.Start();
    }
    bool slowPlacement;
    protected override void OnLocationChanged(EventArgs e)
    {
        if (slowPlacement)
        {
            slowPlacement = false;
            Thread.Sleep(48);
        }
        base.OnLocationChanged(e);
    }
    void MoveCaption(int dx, int dy)
    {
        var start = PointToScreen(new Point(120, -15));
        var point = new POINT { x = start.X, y = start.Y };
        if (Environment.UserName != "WDAGUtilityAccount" || GetAsyncKeyState(1) < 0 ||
            GetAncestor(WindowFromPoint(point), 2) != Handle ||
            SendMessage(Handle, 0x84, IntPtr.Zero, new IntPtr((point.y << 16) | (point.x & 0xffff))).ToInt64() != 2)
            throw new Exception("editor-caption-unavailable");
        DragCaption(start, dx, dy);
    }
    void DragCaption(Point start, int dx, int dy)
    {
        SetCursorPos(start.X, start.Y);
        try
        {
            mouse_event(2, 0, 0, 0, UIntPtr.Zero);
            var drag = Stopwatch.StartNew();
            for (int i = 0; i <= 10; i++)
            {
                while (drag.ElapsedMilliseconds < 70 + 25 * i) { Application.DoEvents(); Thread.Sleep(3); }
                SetCursorPos(start.X + dx*i/10, start.Y + dy*i/10);
            }
        }
        finally { mouse_event(4, 0, 0, 0, UIntPtr.Zero); }
    }
    // CDP only captures the renderer. Collect the actual composited card too,
    // limited to the test editor and its title strip in the test host.
    bool IsCaption(IntPtr hwnd)
    {
        int pid;
        if (GetWindowThreadProcessId(hwnd, out pid) == 0) return false;
        using (var p = Process.GetProcessById(pid))
            return p.ProcessName == "mangoo-infinite-desktop" && NamedSurface(hwnd, pid, "窗口操作");
    }
    void CaptureHostedEditor(int hostPid, int controlsWidth, Rectangle? expected = null)
    {
        RECT raw, clip;
        if (!GetWindowRect(Handle, out raw)) throw new Exception("editor-region-pending");
        if (expected.HasValue)
        {
            // An interior system titlebar can regain its DWM frame on restore.
            // Compare its real visible edges to the actual canvas slot.
            RECT visible;
            if (DwmGetWindowAttribute(Handle, 9, out visible, 16) != 0) throw new Exception("editor-frame-pending");
            var frame = Rectangle.FromLTRB(visible.left, visible.top, visible.right, visible.bottom);
            var slot = expected.Value;
            if (Math.Abs(frame.Left-slot.Left)>1 || Math.Abs(frame.Right-slot.Right)>1 ||
                Math.Abs(frame.Top-slot.Top)>1 || Math.Abs(frame.Bottom-slot.Bottom)>1)
                throw new Exception("editor-frame " + frame + " slot " + slot);
            clip = new RECT { left=visible.left-raw.left, top=visible.top-raw.top,
                              right=visible.right-raw.left, bottom=visible.bottom-raw.top };
        }
        else if (GetWindowRgnBox(Handle, out clip) < 2) throw new Exception("editor-region-pending");
        var rect = Rectangle.FromLTRB(raw.left + clip.left - 8, raw.top + clip.top - 8,
                                      raw.left + clip.right + 8, raw.top + clip.bottom + 8);
        if (rect.Width < 350 || rect.Height < 220) throw new Exception("editor-too-small");
        for (int x = rect.Left; x < rect.Right; x += 28)
            for (int y = rect.Top; y < rect.Bottom; y += 19)
            {
                var h = GetAncestor(WindowFromPoint(new POINT { x = x, y = y }), 2);
                int actual;
                GetWindowThreadProcessId(h, out actual);
                if (h != Handle && actual != hostPid && !IsCaption(h))
                    throw new Exception("editor-obscured " + actual + " at " + x + "," + y);
            }
        var centers = new List<Point>();
        if (controlsWidth > 0)
        {
            var client = PointToScreen(new Point(16, 16));
            if (GetAncestor(WindowFromPoint(new POINT { x = client.X, y = client.Y }), 2) != Handle)
                throw new Exception("editor-content-pending");
            int height = PointToScreen(Point.Empty).Y - rect.Top - 8;
            for (int i = 0; i < 3; i++)
            {
                var center = new Point(rect.Width - 8 - (int)Math.Round((i + .5) * controlsWidth / 3), 8 + height/2);
                var point = new POINT { x = rect.Left + center.X, y = rect.Top + center.Y };
                if (!IsCaption(GetAncestor(WindowFromPoint(point), 2))) throw new Exception("editor-controls-pending");
                centers.Add(center);
            }
        }
        using (var bitmap = new Bitmap(rect.Width, rect.Height))
        using (var graphics = Graphics.FromImage(bitmap))
        {
            graphics.CopyFromScreen(rect.Location, Point.Empty, rect.Size);
            bitmap.Save(Path.Combine(folder, "live-card.png"), System.Drawing.Imaging.ImageFormat.Png);
            if (centers.Count > 0)
            {
                var contrasts = new List<int>();
                foreach (var center in centers)
                {
                    int low = 255, high = 0;
                    for (int x = center.X-10; x <= center.X+10; x++)
                    for (int y = center.Y-9; y <= center.Y+9; y++)
                    {
                        var color = bitmap.GetPixel(x, y);
                        int value = (color.R + color.G + color.B) / 3;
                        low = Math.Min(low, value);
                        high = Math.Max(high, value);
                    }
                    contrasts.Add(high-low);
                }
                File.WriteAllText(Path.Combine(folder, "control-contrast"), String.Join(",", contrasts));
            }
        }
    }
    void DragToStrip(int helperPid, bool direct = false, bool miss = false, IntPtr player = default(IntPtr))
    {
        IntPtr strip = FindSurface(helperPid, "拖入窗口");
        if (direct && strip != IntPtr.Zero) throw new Exception("unexpected-idle-strip");
        if (!direct)
        {
            if (strip == IntPtr.Zero) throw new Exception("strip-not-found");
            var root = AutomationElement.FromHandle(strip);
            if (root.FindFirst(TreeScope.Descendants, new AndCondition(
                new PropertyCondition(AutomationElement.NameProperty, "取消"),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button))) == null)
                throw new Exception("strip-not-found");
        }
        IntPtr source = player == IntPtr.Zero ? Handle : player;
        bool maximized = IsZoomed(source);
        RECT window, bar;
        GetWindowRect(source, out window);
        GetWindowRect(strip, out bar);
        // Window managers may extend the frame or add controls over part of the
        // caption. Start only where our actual fixture answers HTCAPTION.
        var start = new POINT();
        bool found = false;
        if (player != IntPtr.Zero)
        {
            start = maximized ? new POINT { x = (window.left + window.right) / 2, y = window.top + 41 } :
                new POINT { x = window.left + 300, y = window.top + 10 };
            if (GetAncestor(WindowFromPoint(start), 2) != source) throw new Exception("player-title-hit");
            found = true;
        }
        for (int y = window.top + 8; y < Math.Min(window.bottom, window.top + 68) && !found; y += 4)
            for (int x = window.left + 50; x < (window.left + window.right) / 2; x += 19)
            {
                var point = new POINT { x = x, y = y };
                if (GetAncestor(WindowFromPoint(point), 2) == source &&
                    SendMessage(source, 0x84, IntPtr.Zero, new IntPtr((y << 16) | (x & 0xffff))).ToInt64() == 2)
                {
                    start = point;
                    found = true;
                    break;
                }
            }
        if (!found) throw new Exception("fixture-caption-not-hittable");
        var end = new POINT { x = (bar.left + bar.right) / 2, y = (bar.top + bar.bottom) / 2 };
        if (GetAsyncKeyState(1) < 0) throw new Exception("fixture-mouse-in-use");
        if (!direct && GetAncestor(WindowFromPoint(end), 2) != strip) throw new Exception("strip-not-found");
        string receipt = Path.Combine(folder, "drag-result");
        File.Delete(receipt);
        // The fixture's message pump must keep processing the Windows move loop.
        new Thread(delegate() {
            POINT previous;
            GetCursorPos(out previous);
            SetCursorPos(start.x, start.y);
            POINT actual;
            if (!GetCursorPos(out actual) || actual.x != start.x || actual.y != start.y ||
                GetAncestor(WindowFromPoint(actual), 2) != source || GetAsyncKeyState(1) < 0)
            {
                File.WriteAllText(receipt, "fixture-caption-moved-before-drag");
                return;
            }
            mouse_event(2, 0, 0, 0, UIntPtr.Zero);
            string result = "ok";
            try
            {
                Thread.Sleep(130);
                if (direct)
                {
                    SetCursorPos(start.x + 14, start.y + (maximized ? 18 : 0));
                    if (player != IntPtr.Zero)
                    {
                        Thread.Sleep(60);
                        SetCursorPos(start.x + 32, start.y + (maximized ? 40 : 6));
                        if (maximized)
                        {
                            Thread.Sleep(110);
                            SetCursorPos(start.x + 50, start.y + 102);
                        }
                    }
                    AwaitPicker(() => {
                        strip = FindSurface(helperPid, "拖入窗口");
                        RECT placed;
                        if (strip == IntPtr.Zero || !GetWindowRect(strip, out placed) || placed.right <= placed.left) return false;
                        var center = new POINT { x=(placed.left + placed.right)/2, y=(placed.top + placed.bottom)/2 };
                        return GetAncestor(WindowFromPoint(center), 2) == strip;
                    }, "direct-strip-not-hittable");
                    Thread.Sleep(420);
                    GetWindowRect(strip, out bar);
                    end = new POINT { x = (bar.left + bar.right) / 2, y = (bar.top + bar.bottom) / 2 };
                    if (miss) end.y = bar.bottom + 125;
                    CaptureFixtureSurface(strip, "direct-ready");
                }
                else CaptureFixtureSurface(strip, "drag-receiver");
                for (int i = 1; i <= 25; i++)
                {
                    SetCursorPos(start.x + (end.x - start.x) * i / 25, start.y + (end.y - start.y) * i / 25);
                    Thread.Sleep(24);
                }
                if (direct && !miss) { Thread.Sleep(160); CaptureFixtureSurface(strip, "direct-accept"); }
            }
            catch (Exception error) { result = error.Message; }
            finally
            {
                mouse_event(4, 0, 0, 0, UIntPtr.Zero);
                Thread.Sleep(200);
                if (GetCursorPos(out actual) && actual.x == end.x && actual.y == end.y)
                    SetCursorPos(previous.x, previous.y);
                File.WriteAllText(receipt, result);
            }
        }) { IsBackground = true }
            .Start();
    }
    static AutomationElement PickerControl(AutomationElement root, string id)
    {
        var element = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, id));
        if (element == null) throw new Exception("missing-picker-control: " + id);
        return element;
    }
    static void InvokePickerControl(AutomationElement root, string id)
    {
        var element = PickerControl(root, id);
        ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
    }
    static void AwaitPicker(Func<bool> check, string message, int limit = 1200)
    {
        var timer = Stopwatch.StartNew();
        while (!check())
        {
            if (timer.ElapsedMilliseconds > limit) throw new Exception(message);
            Thread.Sleep(30);
        }
    }
    void ProbePicker(int pid, string prefix, string first, string second, string variant)
    {
        var hwnd = FindSurface(pid, "选择要添加的窗口");
        if (hwnd == IntPtr.Zero) throw new Exception("picker-not-found");
        var root = AutomationElement.FromHandle(hwnd);
        var search = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
        if (search == null) throw new Exception("picker-not-found");
        var query = (ValuePattern)search.GetCurrentPattern(ValuePattern.Pattern);
        query.SetValue(prefix);
        var rowFilter = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem);
        AwaitPicker(() => root.FindAll(TreeScope.Descendants, rowFilter).Count == 2, "expected-two-owned-window-rows");
        var rows = root.FindAll(TreeScope.Descendants, rowFilter);
        foreach (AutomationElement row in rows)
            if (row.Current.Name != first && row.Current.Name != second) throw new Exception("unexpected-window-row");

        RECT r;
        GetWindowRect(hwnd, out r);
        // Capture only the test-owned picker after filtering to our two fixtures.
        // View occlusion is a test failure rather than recording unrelated windows.
        foreach (var pos in new[] { new POINT { x = r.left + 12, y = r.top + 12 },
                                     new POINT { x = r.right - 13, y = r.top + 12 },
                                     new POINT { x = r.left + 12, y = r.bottom - 13 },
                                     new POINT { x = r.right - 13, y = r.bottom - 13 },
                                     new POINT { x = (r.right+r.left)/2, y = (r.bottom+r.top)/2 } })
            if (GetAncestor(WindowFromPoint(pos), 2) != hwnd) throw new Exception("picker-obscured");
        // UI Automation reports new rows before the compositor presents the filtered frame.
        Thread.Sleep(240);
        // The sidebar follows the query. Do not capture a foreign app label.
        var buttons = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
        string appId = "Application." + Process.GetCurrentProcess().ProcessName;
        foreach (AutomationElement button in root.FindAll(TreeScope.Descendants, buttons))
            if (button.Current.AutomationId.StartsWith("Application.") && !button.Current.IsOffscreen &&
                button.Current.AutomationId != appId) throw new Exception("unfiltered-app-label");
        CaptureFixtureSurface(hwnd, "picker-" + variant);
        var add = root.FindFirst(TreeScope.Descendants, new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
            new PropertyCondition(AutomationElement.NameProperty, "添加")));
        query.SetValue(prefix + ".missing");
        if (add.Current.IsEnabled || root.FindFirst(TreeScope.Descendants,
             new PropertyCondition(AutomationElement.NameProperty, "未找到匹配的窗口")) == null)
            throw new Exception("picker-empty-state");
        if (variant == "light") { Thread.Sleep(160); CaptureFixtureSurface(hwnd, "picker-empty"); }
        if (variant == "light" || variant == "shutdown")
        {
            InvokePickerControl(root, "ResetFilter");
            AwaitPicker(() => query.Current.Value == "" && search.Current.HasKeyboardFocus, "picker-reset-from-empty");
            query.SetValue(prefix);
            if (GetForegroundWindow() != hwnd) throw new Exception("picker-focus-lost");
            var searchBox = search.Current.BoundingRectangle;
            ClickOwnedPoint(new Point((int)(searchBox.Left+searchBox.Width/2),(int)(searchBox.Top+searchBox.Height/2)),hwnd);
            Thread.Sleep(80);
            SendKeys.SendWait("{DOWN}");
            SendKeys.SendWait("^a");
            var visible = root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.ListItem));
            foreach (AutomationElement row in visible)
                if (!((SelectionItemPattern)row.GetCurrentPattern(SelectionItemPattern.Pattern)).Current.IsSelected)
                    throw new Exception("picker-select-all");
            if (variant == "light") { Thread.Sleep(160); CaptureFixtureSurface(hwnd, "picker-selected"); }
            SendKeys.SendWait("^f");
            AwaitPicker(() => search.Current.HasKeyboardFocus, "picker-search-shortcut");
            string app = "Application." + Process.GetCurrentProcess().ProcessName;
            InvokePickerControl(root, app);
            AwaitPicker(() => PickerControl(root, app).Current.ItemStatus == "当前筛选", "picker-app-scope");
            var items = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem);
            query.SetValue(second);
            if (root.FindAll(TreeScope.Descendants, items).Count != 1) throw new Exception("picker-app-query");
            AwaitPicker(() => !PickerControl(root, "ReviewHidden").Current.IsOffscreen &&
                PickerControl(root, "ReviewHidden").Current.Name == "筛选外已选 1 项", "picker-disclose-hidden-selection");
            if (variant == "light") { Thread.Sleep(160); CaptureFixtureSurface(hwnd, "picker-hidden"); }
            InvokePickerControl(root, "ReviewHidden");
            AwaitPicker(() => query.Current.Value == "" && root.FindAll(TreeScope.Descendants, items).Count == 2, "picker-review");
            InvokePickerControl(root, "SelectedWindows");
            var selected = root.FindAll(TreeScope.Descendants, items);
            ((SelectionItemPattern)selected[0].GetCurrentPattern(SelectionItemPattern.Pattern)).RemoveFromSelection();
            AwaitPicker(() => root.FindAll(TreeScope.Descendants, items).Count == 1 && add.Current.IsEnabled, "picker-review-remove");
            query.SetValue(prefix + ".missing");
            InvokePickerControl(root, "ClearQuery");
            AwaitPicker(() => query.Current.Value == "" && search.Current.HasKeyboardFocus, "picker-clear-search");
            InvokePickerControl(root, "ClearSelection");
            AwaitPicker(() => !add.Current.IsEnabled && !PickerControl(root, "ClearSelection").Current.IsEnabled, "picker-clear-selection");
            query.SetValue(prefix);
            InvokePickerControl(root, "SelectMatches");
            AwaitPicker(() => add.Current.IsEnabled, "picker-select-after-clear");
            return;
        }
        query.SetValue(prefix);
        var item = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, first));
        ((SelectionItemPattern)item.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
        query.SetValue(second);
        if (!add.Current.IsEnabled) throw new Exception("selection-lost-while-filtering");
        if (!add.Current.HelpText.Contains("1 个不在当前列表")) throw new Exception("picker-hidden-count");
        var peer = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, second));
        ((SelectionItemPattern)peer.GetCurrentPattern(SelectionItemPattern.Pattern)).AddToSelection();
        var permission = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox));
        var toggle = (TogglePattern)permission.GetCurrentPattern(TogglePattern.Pattern);
        if (toggle.Current.ToggleState == ToggleState.On) toggle.Toggle();
        ((InvokePattern)add.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
    }
    void ClickOwnEditor()
    {
        ClickOwnedPoint(input.PointToScreen(new Point(35,35)),Handle);
    }
    void ProbeSavedLayout(int pid, string title, int expected)
    {
        var hwnd = FindSurface(pid, "选择要添加的窗口");
        if (hwnd == IntPtr.Zero) throw new Exception("picker-not-found");
        var root = AutomationElement.FromHandle(hwnd);
        var list = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem);
        var query = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
        if (query == null) throw new Exception("picker-not-found");
        ((ValuePattern)query.GetCurrentPattern(ValuePattern.Pattern)).SetValue(title);
        var rows = root.FindAll(TreeScope.Descendants, list);
        if (rows.Count != 2) throw new Exception("same-title-fixture-rows-missing");
        if (String.IsNullOrEmpty(rows[0].Current.HelpText) || rows[0].Current.HelpText == rows[1].Current.HelpText)
            throw new Exception("same-title-rows-indistinguishable");
        var control = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "SelectLayout"));
        var add = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "Add"));
        if (add.Current.IsEnabled) throw new Exception("layout-selection-without-user-action");
        if (expected == 0)
        {
            if (control != null && !control.Current.IsOffscreen) throw new Exception("unexpected-layout-action");
            var cancel = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "Cancel"));
            ((InvokePattern)cancel.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
            return;
        }
        if (control == null || control.Current.IsOffscreen || control.Current.Name != "选择布局中的窗口（1）")
            throw new Exception("exact-layout-action-missing");
        var choose = (InvokePattern)control.GetCurrentPattern(InvokePattern.Pattern);
        choose.Invoke();
        rows = root.FindAll(TreeScope.Descendants, list);
        SelectionItemPattern selectedItem = null;
        foreach (AutomationElement row in rows)
        {
            var item = (SelectionItemPattern)row.GetCurrentPattern(SelectionItemPattern.Pattern);
            if (!item.Current.IsSelected) continue;
            if (selectedItem != null) throw new Exception("ambiguous-layout-selection");
            selectedItem = item;
        }
        if (selectedItem == null) throw new Exception("no-layout-selection");
        selectedItem.RemoveFromSelection();
        if (add.Current.IsEnabled) throw new Exception("layout-choice-cannot-be-edited");
        choose.Invoke();
        ((InvokePattern)add.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
    }
    void SearchEnter(int pid, string mode, string queryText, string previous)
    {
        var hwnd = FindSurface(pid, "选择要添加的窗口");
        if (hwnd == IntPtr.Zero) throw new Exception("picker-not-found");
        var root = AutomationElement.FromHandle(hwnd);
        var search = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
        if (search == null) throw new Exception("picker-not-found");
        var value = (ValuePattern)search.GetCurrentPattern(ValuePattern.Pattern);
        if (mode == "preserve")
        {
            value.SetValue(previous);
            var item = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
            ((SelectionItemPattern)item.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
        }
        value.SetValue(queryText);
        if (mode == "single") {
            var confirm = PickerControl(root, "Add");
            if (!confirm.Current.IsEnabled || !confirm.Current.HelpText.Contains("唯一匹配")) throw new Exception("single-result-not-confirmable");
        }
        search.SetFocus();
        if (GetForegroundWindow() != hwnd || !search.Current.HasKeyboardFocus) throw new Exception("picker-focus-lost");
        SendKeys.SendWait("{ENTER}");
        if (mode == "multiple")
        {
            Thread.Sleep(180);
            if (FindSurface(pid, "选择要添加的窗口") != hwnd) throw new Exception("ambiguous-enter-submitted");
            var cancel = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "Cancel"));
            ((InvokePattern)cancel.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
        }
    }
    static void ClickOwnedPoint(Point center, IntPtr expected, int heldMs = 25)
    {
        var target = new POINT { x = center.X, y = center.Y };
        POINT original;
        GetCursorPos(out original);
        if (GetAncestor(WindowFromPoint(target), 2) != expected || GetAsyncKeyState(1) < 0)
            throw new Exception("fixture-editor-obstructed");
        if (!SetCursorPos(center.X, center.Y)) throw new Exception("fixture-editor-obstructed");
        try
        {
            POINT actual;
            GetCursorPos(out actual);
            if(actual.x!=target.x || actual.y!=target.y || GetAncestor(WindowFromPoint(actual),2)!=expected)
                throw new Exception("fixture-editor-obstructed");
            mouse_event(2, 0, 0, 0, UIntPtr.Zero);
            if (heldMs > 0) Thread.Sleep(heldMs);
            mouse_event(4, 0, 0, 0, UIntPtr.Zero);
        }
        finally {SetCursorPos(original.x, original.y);}
    }
    static void ActivateTestHost(int pid, POINT? fullscreenDragSpace)
    {
        IntPtr host = IntPtr.Zero;
        EnumWindows(delegate(IntPtr handle,IntPtr unused)
        {
            int actual;
            GetWindowThreadProcessId(handle,out actual);
            if(actual!=pid) return true;
            var name=new System.Text.StringBuilder(128);
            GetClassName(handle,name,name.Capacity);
            if(name.ToString()!="Chrome_WidgetWin_1" || !IsWindowVisible(handle)) return true;
            RECT bounds;
            if(!GetWindowRect(handle,out bounds) || bounds.right-bounds.left<400) return true;
            host=handle;
            return false;
        },IntPtr.Zero);
        if(host==IntPtr.Zero) throw new Exception("test-host-unavailable");
        if(GetForegroundWindow()==host) return;
        SetForegroundWindow(host);
        if(GetForegroundWindow()==host) return;
        // The packaged host can start behind the caller. Only raise the window
        // verified above, for the duration of aiming a real foreground click.
          if(GetAsyncKeyState(1)<0 || GetAsyncKeyState(2)<0) throw new Exception("mouse-in-use");
        bool raise = (GetWindowLong(host, -20) & 8) == 0;
        if (raise && !SetWindowPos(host,new IntPtr(-1),0,0,0,0,0x13))
            throw new Exception("test-host-unavailable");
        try { ClickTestTitlebar(host, fullscreenDragSpace); }
        finally { if (raise) SetWindowPos(host,new IntPtr(-2),0,0,0,0,0x13); }
    }
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")]
    static extern int GetWindowLong(IntPtr h,int index);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hwnd,IntPtr insertAfter,int x,int y,int w,int h,uint flags);
    static void ExerciseHost(string[] cmd, ManualResetEventSlim resume = null, IntPtr client = default(IntPtr), string samples = null)
    {
        if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
        var app = Process.GetProcessById(Int32.Parse(cmd[1]));
        var host = app.MainWindowHandle;
        RECT frame, raw;
        if (app.ProcessName != "Mangoo" || host == IntPtr.Zero || !GetWindowRect(host, out raw) ||
            DwmGetWindowAttribute(host, 9, out frame, 16) != 0) throw new Exception("test-host-missing");
        if (cmd[0] == "library-frame")
        {
            if (cmd.Length == 4 && cmd[3] == "display")
            {
                var display = Screen.FromHandle(host).Bounds;
                File.WriteAllText(cmd[2], String.Join(",", display.X, display.Y, display.Width, display.Height));
                return;
            }
            if (cmd.Length == 4 && cmd[3] == "client") raw = ClientFrame(host);
            if (cmd.Length == 7 && (!SetWindowPos(host, IntPtr.Zero, Int32.Parse(cmd[3]), Int32.Parse(cmd[4]),
                Int32.Parse(cmd[5]), Int32.Parse(cmd[6]), 0x0214) || !GetWindowRect(host, out raw)))
                throw new Exception("library-frame-refused");
            File.WriteAllText(cmd[2], String.Join(",", raw.left, raw.top, raw.right - raw.left, raw.bottom - raw.top));
            return;
        }
        if (cmd[0] == "size-workspace")
        {
            int borderX = raw.right - raw.left - (frame.right - frame.left);
            int borderY = raw.bottom - raw.top - (frame.bottom - frame.top);
            if (!SetWindowPos(host, IntPtr.Zero, 0, 0, borderX + Int32.Parse(cmd[2]),
                borderY + Int32.Parse(cmd[3]), 0x0216)) throw new Exception("resize-refused");
            return;
        }
        if (cmd[0] == "edge-workspace")
        {
            var work = Screen.FromHandle(host).WorkingArea;
            bool left = cmd[2] == "left";
            int x = left ? work.Left - 26 : raw.left;
            int y = left ? raw.top : work.Bottom - (raw.bottom - raw.top) - 42;
            if (!SetWindowPos(host, IntPtr.Zero, x, y, 0, 0, 0x0215) || !GetWindowRect(host, out raw) ||
                raw.left != x || raw.top != y) throw new Exception("edge-position-refused");
            return;
        }
        var start = new POINT();
        for (int i = 2; i < cmd.Length; i += 2)
        {
            var p = new POINT { x = frame.left + Int32.Parse(cmd[i]), y = frame.top + Int32.Parse(cmd[i+1]) };
            if (GetAncestor(WindowFromPoint(p),2) != host)
                throw new Exception("obstructed-titlebar at " + p.x + "," + p.y);
            if (i == 2) start = p;
            else if (SendMessage(host,0x84,IntPtr.Zero,new IntPtr((p.y << 16) | (p.x & 0xffff))).ToInt32() != 1)
                throw new Exception("titlebar-button-not-client at " + p.x + "," + p.y);
        }
        int direction = 1;
        Action sample = null;
        var timeline = new System.Text.StringBuilder();
        if (samples != null)
        {
            var work = Screen.FromHandle(host).WorkingArea;
            if (frame.left + frame.right > work.Left + work.Right) direction = -1;
            sample = () => {
                RECT before, other, after;
                if (!GetWindowRect(host, out before) || !GetWindowRect(client, out other) || !GetWindowRect(host, out after))
                    throw new Exception("missing-live-client");
                if (before.left == after.left && before.top == after.top)
                    timeline.AppendLine(String.Join(",", before.left, before.top, other.left, other.top, other.right, other.bottom));
            };
            sample();
        }
        bool hold = cmd[0] == "hold-workspace";
        bool sweep = hold || cmd[0] == "sweep-workspace";
        RECT release = new RECT();
        bool cancel = cmd[0] == "cancel-workspace", snap = cmd[0] == "snap-workspace";
        bool busy = cmd[0] == "busy-workspace" || resume != null;
        RECT document = new RECT();
        if (resume != null && !GetWindowRect(client, out document)) throw new Exception("missing-busy-client");
        bool move = sweep || cancel || snap || busy || cmd[0] == "drag-workspace";
        int hit = SendMessage(host,0x84,IntPtr.Zero,new IntPtr((start.y << 16) | (start.x & 0xffff))).ToInt32();
        POINT original;
        if (hit != (move ? 2 : 1) || GetAsyncKeyState(1) < 0 || !GetCursorPos(out original))
            throw new Exception("wrong-titlebar-target " + hit);
        try
        {
            // Let the workspace poll both clients while their UI thread is occupied.
            if (resume != null) Thread.Sleep(240);
            if (!SetCursorPos(start.x,start.y) || GetAncestor(WindowFromPoint(start),2) != host)
                throw new Exception("test-host-obscured");
            mouse_event(2,0,0,0,UIntPtr.Zero);
            Thread.Sleep(60);
            if (snap)
            {
                int edge = Screen.FromHandle(host).WorkingArea.Top;
                for (int i=1; i<=20; i++)
                {
                    SetCursorPos(start.x, start.y + (edge-start.y)*i/20);
                    Thread.Sleep(24);
                }
                Thread.Sleep(350);
            }
            else if (sweep)
            {
                for (int i = 1; i <= 32; i++)
                {
                    int y = i <= 13 ? i : i <= 24 ? 26-i : i-22;
                    SetCursorPos(start.x, start.y + 4*y);
                    // Sample single steps on the outward leg and coalesced
                    // positions during both quick direction changes.
                    Thread.Sleep(SampleAtComposition && i <= 13 ? 82 : 21);
                }
                if (hold) Thread.Sleep(330);
                if (!GetWindowRect(host, out release)) throw new Exception("missing-host-before-release");
            }
            else if (move)
            {
                for (int i = 1; i <= 20; i++)
                {
                    SetCursorPos(start.x + direction*5*i, start.y + (busy || cancel ? 0 : direction*2*i));
                    Thread.Sleep(sample == null ? 22 : 40);
                    if (sample != null) sample();
                }
                if (busy || cancel)
                {
                    Thread.Sleep(90);
                    RECT observed;
                    if (!GetWindowRect(host,out observed) || observed.left < raw.left + 80)
                        throw new Exception("host-stalled-during-drag " + cmd[0] + " " + (observed.left - raw.left));
                    if (resume != null)
                    {
                        RECT actual;
                        if (!GetWindowRect(client, out actual) || actual.left != document.left)
                            throw new Exception("client-was-not-busy");
                        resume.Set();
                        var wait = Stopwatch.StartNew();
                        int expected = document.left + observed.left - raw.left;
                        while (GetWindowRect(client, out actual) && actual.left != expected && wait.ElapsedMilliseconds < 950)
                            Thread.Sleep(12);
                        if (!GetWindowRect(client, out actual) || actual.left != expected || GetAsyncKeyState(1) >= 0)
                        {
                            RECT settled;
                            GetWindowRect(host, out settled);
                            throw new Exception(String.Join(" ", "client-did-not-recover-before-release",
                                document.left, actual.left, expected, raw.left, observed.left, settled.left, GetAsyncKeyState(1)));
                        }
                    }
                }
                if (cancel)
                {
                    keybd_event(0x1b,1,0,UIntPtr.Zero);
                    keybd_event(0x1b,1,2,UIntPtr.Zero);
                    Thread.Sleep(140);
                }
            }
        }
        finally
        {
            mouse_event(4,0,0,0,UIntPtr.Zero);
            SetCursorPos(original.x,original.y);
        }
        if (sweep)
        {
            // The final leg moves down. A stale placement can be replayed and
            // corrected between two compositor samples, even if all layers agree.
            var elapsed = Stopwatch.StartNew();
            int bottommost = release.top;
            do
            {
                RECT current;
                if (!GetWindowRect(host, out current)) throw new Exception("missing-host-after-release");
                if (current.top < bottommost - 1)
                    throw new Exception("host-reversed-on-release " + bottommost + " -> " + current.top);
                bottommost = Math.Max(bottommost, current.top);
                Thread.Sleep(1);
            }
            while (elapsed.ElapsedMilliseconds < 120);
        }
        if (sample != null)
        {
            Thread.Sleep(320);
            sample();
            File.WriteAllText(samples, timeline.ToString());
        }
    }
    static void ClickTestTitlebar(IntPtr host, POINT? fullscreenDragSpace = null)
    {
        RECT rect;
        DwmGetWindowAttribute(host,9,out rect,16);
        POINT original;
        GetCursorPos(out original);
        if(GetAsyncKeyState(1)<0) throw new Exception("mouse-in-use");
        // Electron reports HTCLIENT in fullscreen even over the verified
        // empty part of the titlebar. Only permit the exact DOM hit point.
        var begin = fullscreenDragSpace ?? new POINT { x = rect.left+(rect.right-rect.left)/2, y = rect.top+10 };
        for(int y=begin.y; y<(fullscreenDragSpace.HasValue ? begin.y+1 : rect.top+38); y+=6)
        {
            for(int x=begin.x; x<(fullscreenDragSpace.HasValue ? begin.x+1 : rect.right-160); x+=24)
            {
                var p=new POINT{x=x,y=y};
                  if(GetAncestor(WindowFromPoint(p),2)!=host) continue;
                  var hit = SendMessage(host,0x84,IntPtr.Zero,new IntPtr((y << 16) | (x & 0xffff))).ToInt64();
                  if (hit != 2 && !(fullscreenDragSpace.HasValue && hit == 1)) continue;
                  if(!SetCursorPos(p.x,p.y)) continue;
                try
                {
                      POINT actual;
                      GetCursorPos(out actual);
                      if(actual.x!=p.x || actual.y!=p.y || GetAncestor(WindowFromPoint(actual),2)!=host) continue;
                    mouse_event(2,0,0,0,UIntPtr.Zero);
                      Thread.Sleep(30);
                    mouse_event(4,0,0,0,UIntPtr.Zero);
                      for(int retry=0;retry<20;retry++)
                      {
                          if(GetForegroundWindow()==host) return;
                          Thread.Sleep(15);
                      }
                }
                finally { SetCursorPos(original.x,original.y); }
                throw new Exception("test-host-focus-refused");
            }
        }
        throw new Exception("test-host-obscured");
    }
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern int GetClassName(IntPtr h,System.Text.StringBuilder name,int length);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr h);
    Fixture(string title, string folder, bool host)
    {
        this.folder = folder;
        Directory.CreateDirectory(folder);
        Text = title;
        AutoScaleMode = AutoScaleMode.None;
        StartPosition = FormStartPosition.Manual;
        var area = Screen.PrimaryScreen.WorkingArea;
        Bounds = host ? new Rectangle(area.X + 18, area.Y + 42, Math.Min(1000, area.Width - 50),
                                      Math.Min(710, area.Height - 100))
                      : new Rectangle(area.X + 185, area.Y + 120, 450, 330);
        open.Click += (s, e) => Dialog();
        input.AccessibleName = "Fixture document editor";
        input.AllowDrop = true;
        input.DragEnter += (s,e) => { if (e.Data.GetDataPresent(DataFormats.FileDrop)) e.Effect = DragDropEffects.Copy; };
        input.DragDrop += (s,e) => {
            var files = e.Data.GetData(DataFormats.FileDrop) as string[];
            if (files != null) File.WriteAllLines(Path.Combine(folder,"dropped-files"), files);
        };
        Controls.Add(input);
        Controls.Add(open);
        Shown += (s, e) =>
        {
            poll.Start();
            input.Focus();
        };
        poll.Tick += (s, e) => Tick();
    }
    void Dialog()
    {
        if (modal != null)
            return;
        using (var form = new Form { Text = Text + " dialog", StartPosition = FormStartPosition.CenterParent,
                                     Size = new Size(250, 120) })
        {
            modal = form;
              var text = new TextBox { Text = "draft", Dock = DockStyle.Fill };
              text.TextChanged += (s,e) => File.WriteAllText(Path.Combine(folder,"modal-input"),text.Text);
              form.Controls.Add(text);
            form.ShowDialog(this);
            modal = null;
        }
    }
    void Status()
    {
        RECT r;
        DwmGetWindowAttribute(Handle, 9, out r, 16);
        var state =
            String.Join("\n", new[] { Handle.ToInt64().ToString(), Process.GetCurrentProcess().Id.ToString(),
                                      String.Join(",", r.left, r.top, r.right - r.left, r.bottom - r.top),
                                      WindowState.ToString(), modal == null ? "none" : "modal", input.Text,
                                      GetForegroundWindow() == Handle ? "foreground" : "background" });
        if (state != lastStatus)
        {
            string tmp = Path.Combine(folder, "status.tmp"), file = Path.Combine(folder, "status");
            File.WriteAllText(tmp, state);
            if (File.Exists(file))
                File.Replace(tmp, file, null);
            else
                File.Move(tmp, file);
            lastStatus = state;
        }
        string display = String.Join("\n", Screen.AllScreens.Length, Screen.FromHandle(Handle).DeviceName,
                                     GetDpiForWindow(Handle));
        if (display != lastDisplay)
        {
            File.WriteAllText(Path.Combine(folder, "display"), display);
            lastDisplay = display;
        }
    }
    string lastStatus, lastDisplay;
    POINT ChoosePreview(IntPtr taskbar, POINT button, string title)
    {
        // Clicking this two-window group opens real previews even when a
        // remote desktop suppresses single-item hover. Test-only group order
        // is the enrolled document, then a newly created unrelated sibling.
        RECT tray;
        int shellPid;
        if (!GetWindowRect(taskbar, out tray) || GetWindowThreadProcessId(taskbar, out shellPid) == 0)
            throw new Exception("fixture-taskbar-unavailable");
        SetCursorPos(button.x, button.y);
        mouse_event(2,0,0,0,UIntPtr.Zero);
        Thread.Sleep(55);
        mouse_event(4,0,0,0,UIntPtr.Zero);
        Thread.Sleep(630);
        // XAML hosts a small preview in a monitor-sized window, sometimes
        // with no accessible children. Aim inside the first thumbnail.
        double dpi = GetDpiForWindow(taskbar)/96.0;
        var point = new POINT { x=button.x-(int)(40*dpi), y=tray.top-(int)(56*dpi) };
        var name = new System.Text.StringBuilder(100);
        for (int i = 0; i < 18; i++)
        {
            Thread.Sleep(90);
            var popup = GetAncestor(WindowFromPoint(point), 2);
            int pid;
            GetClassName(popup, name, name.Capacity);
            if (popup == IntPtr.Zero || popup == taskbar || GetWindowThreadProcessId(popup, out pid) == 0 ||
                pid != shellPid || (name.ToString() != "XamlExplorerHostIslandWindow" && name.ToString() != "TaskListThumbnailWnd")) continue;
            var entry = AutomationElement.FromHandle(popup).FindFirst(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.NameProperty, title));
            if (entry != null)
            {
                var r = entry.Current.BoundingRectangle;
                if (!r.IsEmpty) point = new POINT { x=(int)(r.Left+r.Width/2), y=(int)(r.Top+r.Height/2) };
            }
            if (GetAncestor(WindowFromPoint(point),2) != popup) continue;
            var band = Rectangle.Intersect(Screen.PrimaryScreen.Bounds,
                new Rectangle(button.x-400, tray.top-310, 800, tray.bottom-tray.top+310));
            using (var image = new Bitmap(band.Width,band.Height))
            using (var graphics = Graphics.FromImage(image))
            {
                graphics.CopyFromScreen(band.Location, Point.Empty, band.Size);
                image.Save(Path.Combine(folder, "preview-surface.png"), System.Drawing.Imaging.ImageFormat.Png);
            }
            File.WriteAllText(Path.Combine(folder,"preview-surface"),name.ToString());
            return point;
        }
        throw new Exception("fixture-preview-not-found " + name);
    }
    DateTime releaseViewAt;
    void EndViewGesture()
    {
        if (releaseViewAt == default(DateTime)) return;
        releaseViewAt = default(DateTime);
        keybd_event(0x5b, 0, 3, UIntPtr.Zero);
    }
    async void Tick()
    {
        if (releaseViewAt != default(DateTime) && DateTime.UtcNow >= releaseViewAt) EndViewGesture();
        // An observer can briefly hold the previous status file during a
        // rename on Windows. The next tick publishes a fresh observation.
        // Only an actual command is allowed to produce a command receipt.
        try { Status(); }
        catch (IOException) { }
        try
        {
            string cmdFile = Path.Combine(folder, "command");
            if (!File.Exists(cmdFile))
                return;
            string[] cmd;
            try { cmd = File.ReadAllLines(cmdFile); File.Delete(cmdFile); }
            catch (IOException) { return; }
            switch (cmd[0])
            {
            case "window-kind":
                if (cmd[1] == "owned-tool")
                {
                    paletteOwner = new Form { Text = Text + " owner", StartPosition = FormStartPosition.Manual,
                                              Bounds = new Rectangle(36, 260, 170, 130) };
                    paletteOwner.Show();
                    Owner = paletteOwner;
                    FormBorderStyle = FormBorderStyle.SizableToolWindow;
                    ShowInTaskbar = false;
                }
                else if (cmd[1] == "untitled")
                {
                    FormBorderStyle = FormBorderStyle.None;
                    Text = "";
                }
                else if (cmd[1] == "topmost") TopMost = true;
                else if (cmd[1] == "maximized") WindowState = FormWindowState.Maximized;
                break;
            case "same-title-document":
                sibling = new Form { Text = Text, StartPosition = FormStartPosition.Manual, Bounds = new Rectangle(40, 290, 380, 260) };
                sibling.Show();
                break;
            case "preview-sibling":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("fixture-sandbox-required");
                sibling = new Form { Text = "Second preview", StartPosition = FormStartPosition.Manual, Bounds = new Rectangle(720, 80, 380, 260) };
                sibling.Show();
                break;
            case "saved-layout":
                ProbeSavedLayout(Int32.Parse(cmd[1]), cmd[2], Int32.Parse(cmd[3]));
                break;
            case "search-enter":
                SearchEnter(Int32.Parse(cmd[1]),cmd[2],cmd[3],cmd.Length > 4 ? cmd[4] : null);
                break;
            case "window-metadata":
                File.WriteAllLines(Path.Combine(folder, "metadata"), new [] {
                    Handle.ToInt64().ToString(), GetWindow(Handle,4).ToInt64().ToString(),
                    (GetWindowLong(Handle,-20) & (8 | 0x80 | 0x40000)).ToString(),
                    ClientSize.Width.ToString(), ClientSize.Height.ToString(), GetDpiForWindow(Handle).ToString(),
                    WindowState.ToString(), Bounds.ToString() });
                break;
            case "client-origin":
                var origin = PointToScreen(Point.Empty);
                File.WriteAllText(Path.Combine(folder,"client-origin"),origin.X+","+origin.Y);
                break;
            case "type":
                input.Focus();
                if (GetForegroundWindow() != Handle || !input.Focused)
                    throw new Exception("fixture-not-foreground");
                SendKeys.SendWait("428641");
                break;
            case "wheel-document":
                var paragraphs = new string[160];
                for (int line=0;line<paragraphs.Length;line++) paragraphs[line]="Canvas document line " + (line+1);
                input.Lines=paragraphs;
                input.SelectionStart=0; input.SelectionLength=0; input.ScrollToCaret();
                break;
            case "switch-last":
                var switchFrom = cmd.Length == 1 ? Handle : Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
                if (Environment.UserName != "WDAGUtilityAccount" || switchFrom == IntPtr.Zero || GetForegroundWindow() != switchFrom)
                    throw new Exception("fixture-foreground-in-sandbox-required");
                keybd_event(0xa4, 0x38, 0, UIntPtr.Zero);
                try
                {
                    Thread.Sleep(65);
                    keybd_event(9, 15, 0, UIntPtr.Zero);
                    keybd_event(9, 15, 2, UIntPtr.Zero);
                    Thread.Sleep(140);
                }
                finally { keybd_event(0xa4, 0x38, 2, UIntPtr.Zero); }
                break;
            case "win-click":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var click = new POINT { x = Int32.Parse(cmd[1]), y = Int32.Parse(cmd[2]) };
                var clickRoot = GetAncestor(WindowFromPoint(click),2);
                int clickPid;
                if (clickRoot != Handle && (cmd.Length < 6 || GetWindowThreadProcessId(clickRoot, out clickPid) == 0 ||
                    clickPid != Int32.Parse(cmd[5]))) throw new Exception("fixture-click-obscured");
                SetCursorPos(click.x,click.y);
                byte win = cmd[3] == "right" ? (byte)0x5c : (byte)0x5b;
                keybd_event(win,0,1,UIntPtr.Zero);
                try
                {
                    bool held = cmd.Length >= 6 && cmd[4] == "held";
                    Thread.Sleep(held ? 850 : 45);
                    if (held) CaptureFixtureSurface(Process.GetProcessById(Int32.Parse(cmd[5])).MainWindowHandle, "bulk-labels");
                    mouse_event(2,0,0,0,UIntPtr.Zero);
                    Thread.Sleep(45);
                    if (cmd.Length > 4 && cmd[4] == "drag")
                    {
                        SetCursorPos(click.x+18,click.y+14);
                        Thread.Sleep(50);
                    }
                }
                finally
                {
                    mouse_event(4,0,0,0,UIntPtr.Zero);
                    keybd_event(win,0,3,UIntPtr.Zero);
                }
                break;
            case "win-pan":
                if (Environment.UserName != "WDAGUtilityAccount" || GetForegroundWindow() != Handle)
                    throw new Exception("fixture-foreground-in-sandbox-required");
                var beginPan = input.PointToScreen(new Point(60,52));
                if (GetAncestor(WindowFromPoint(new POINT { x=beginPan.X, y=beginPan.Y }),2) != Handle)
                    throw new Exception("fixture-pan-obscured");
                SetCursorPos(beginPan.X,beginPan.Y);
                keybd_event(0x5b,0,1,UIntPtr.Zero);
                try
                {
                    Thread.Sleep(45);
                    mouse_event(0x0020,0,0,0,UIntPtr.Zero);
                    for (int tick=1; tick<=6; tick++)
                    {
                        Thread.Sleep(32);
                        SetCursorPos(beginPan.X+tick*Int32.Parse(cmd[1]),beginPan.Y+tick*Int32.Parse(cmd[2]));
                    }
                    Thread.Sleep(45);
                }
                finally
                {
                    mouse_event(0x0040,0,0,0,UIntPtr.Zero);
                    keybd_event(0x5b,0,3,UIntPtr.Zero);
                }
                break;
            case "view-context":
            case "view-select":
            {
                if (Environment.UserName != "WDAGUtilityAccount" || releaseViewAt == default(DateTime) ||
                    GetAsyncKeyState(0x5b) >= 0) throw new Exception("held-view-gesture-required");
                bool select = cmd[0] == "view-select";
                if (select)
                {
                    var host = Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
                    var box = ClientFrame(host);
                    SetCursorPos(box.left + Int32.Parse(cmd[2]), box.top + Int32.Parse(cmd[3]));
                    Thread.Sleep(50);
                }
                POINT p;
                int ownerPid;
                if (!GetCursorPos(out p) || GetWindowThreadProcessId(GetAncestor(WindowFromPoint(p),2),out ownerPid)==0 ||
                    ownerPid != Int32.Parse(cmd[1])) throw new Exception("projected-window-obscured");
                mouse_event(select ? 2 : 8,0,0,0,UIntPtr.Zero);
                Thread.Sleep(32);
                mouse_event(select ? 4 : 16,0,0,0,UIntPtr.Zero);
                break;
            }
            case "hold-view":
            case "view-wheel":
            case "end-view-wheel":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                if (cmd.Length >= 3) SetCursorPos(Int32.Parse(cmd[1]),Int32.Parse(cmd[2]));
                if (cmd[0] == "end-view-wheel") { EndViewGesture(); break; }
                if (releaseViewAt == default(DateTime)) keybd_event(0x5b,0,1,UIntPtr.Zero);
                releaseViewAt = DateTime.UtcNow.AddSeconds(30);
                Thread.Sleep(40);
                if (cmd[0] == "view-wheel") mouse_event(0x0800,0,0,-Int32.Parse(cmd[3]),UIntPtr.Zero);
                break;
            case "win-wheel":
            case "background-win-wheel":
                var expected = cmd[0] == "win-wheel" ? Handle : new IntPtr(Int64.Parse(cmd[1]));
                if (Environment.UserName != "WDAGUtilityAccount" || GetForegroundWindow() != expected)
                    throw new Exception("fixture-foreground-in-sandbox-required");
                int ticks = cmd[0] == "win-wheel" && cmd.Length > 1 ? Int32.Parse(cmd[1]) : 1;
                if (ticks < 1 || ticks > 8) throw new Exception("fixture-invalid-wheel-ticks");
                var anchor = input.PointToScreen(new Point(45,44));
                File.WriteAllText(Path.Combine(folder, "wheel-point"), anchor.X + "," + anchor.Y);
                if (GetAncestor(WindowFromPoint(new POINT { x = anchor.X, y = anchor.Y }), 2) != Handle)
                    throw new Exception("fixture-wheel-obscured");
                SetCursorPos(anchor.X, anchor.Y);
                byte modifier = cmd[0] == "win-wheel" ? (byte)0x5b : (byte)0x5c;
                keybd_event(modifier, 0, 1, UIntPtr.Zero);
                try
                {
                    Thread.Sleep(50);
                    for (int i = 0; i < ticks; i++)
                    {
                        mouse_event(0x0800, 0, 0, -120, UIntPtr.Zero);
                        if (cmd[0] == "win-wheel") Thread.Sleep(45);
                    }
                    if (cmd[0] == "win-wheel" && cmd.Length > 2 && cmd[2] == "hold")
                    {
                        // Keep painting the actual editor while Win is down.
                        var hold = Stopwatch.StartNew();
                        bool captured = false;
                        while (hold.ElapsedMilliseconds < 750)
                        {
                            Application.DoEvents();
                            if (cmd.Length > 3 && !captured && hold.ElapsedMilliseconds > 380)
                            {
                                CaptureFixtureSurface(Process.GetProcessById(Int32.Parse(cmd[3])).MainWindowHandle, "zoom-held");
                                captured = true;
                            }
                            Thread.Sleep(10);
                        }
                    }
                }
                finally { keybd_event(modifier, 0, 3, UIntPtr.Zero); }
                Thread.Sleep(120);
                if (GetAsyncKeyState(modifier) < 0) throw new Exception("fixture-win-stuck");
                break;
            case "foreground-info":
                var fg = GetForegroundWindow();
                int fgPid;
                GetWindowThreadProcessId(fg, out fgPid);
                File.WriteAllText(Path.Combine(folder,"foreground"),Process.GetProcessById(fgPid).ProcessName);
                break;
            case "taskbar":
            case "taskbar-preview":
                if (Environment.UserName != "WDAGUtilityAccount")
                    throw new Exception("fixture-sandbox-required");
                var taskbar = FindWindow("Shell_TrayWnd", null);
                var buttons = AutomationElement.FromHandle(taskbar).FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                bool invoked = false;
                var visible = new System.Collections.Generic.List<string>();
                foreach (AutomationElement button in buttons)
                {
                    string name = button.Current.Name;
                    visible.Add(name);
                    // Windows 11 can label a single running button with the
                    // executable name instead of its window caption.
                    var preview = cmd[0] == "taskbar-preview";
                    if (preview ? name != "CanvasSample - 2 running windows" :
                        name != Process.GetCurrentProcess().ProcessName + " - 1 running window" &&
                        (!name.StartsWith(Text, StringComparison.Ordinal) || name.StartsWith(Text + ".", StringComparison.Ordinal)))
                        continue;
                    var rect = button.Current.BoundingRectangle;
                    if (rect.IsEmpty) continue;
                    var where = new POINT { x = (int)(rect.Left + rect.Width/2), y = (int)(rect.Top + rect.Height/2) };
                    if (GetAncestor(WindowFromPoint(where),2) != taskbar)
                    {
                        // Win+T exposes the taskbar above a fullscreen app.
                        keybd_event(0x5b,0,1,UIntPtr.Zero);
                        try { keybd_event(0x54,0,0,UIntPtr.Zero); keybd_event(0x54,0,2,UIntPtr.Zero); }
                        finally { keybd_event(0x5b,0,3,UIntPtr.Zero); }
                        Thread.Sleep(350);
                    }
                    if (GetAncestor(WindowFromPoint(where),2) != taskbar) continue;
                    if (preview) where = ChoosePreview(taskbar,where,cmd[1]);
                    SetCursorPos(where.x, where.y);
                    mouse_event(2,0,0,0,UIntPtr.Zero);
                    Thread.Sleep(55);
                    mouse_event(4,0,0,0,UIntPtr.Zero);
                    invoked = true;
                    break;
                }
                if (!invoked) throw new Exception("fixture-taskbar-item-not-found " + String.Join("/",visible));
                break;
            case "selection-pixels":
            {
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var host = Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
                int x = Int32.Parse(cmd[2]), y = Int32.Parse(cmd[3]);
                if (GetAncestor(WindowFromPoint(new POINT { x = x, y = y }), 2) != host)
                    throw new Exception("selection-obscured");
                var accent = Color.FromArgb(Int32.Parse(cmd[4]), Int32.Parse(cmd[5]), Int32.Parse(cmd[6]));
                var counts = new List<int>();
                using (var image = new Bitmap(12, 12))
                using (var g = Graphics.FromImage(image))
                {
                    var watch = Stopwatch.StartNew();
                    while (watch.ElapsedMilliseconds < 350)
                    {
                        g.CopyFromScreen(x-6, y-6, 0, 0, image.Size);
                        int count = 0;
                        for (int i = 0; i < image.Width; i++)
                            for (int j = 0; j < image.Height; j++)
                            {
                                var c = image.GetPixel(i,j);
                                if (Math.Abs(c.R-accent.R)+Math.Abs(c.G-accent.G)+Math.Abs(c.B-accent.B) < 30) count++;
                            }
                        counts.Add(count);
                        Thread.Sleep(16);
                    }
                }
                File.WriteAllText(Path.Combine(folder,"selection-pixels"),String.Join(",",counts));
                break;
            }
            case "capture-workspace":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                CaptureFixtureSurface(Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle,
                                      Path.GetFileName(cmd[2]), true);
                break;
            case "slow-placement":
                if (Environment.UserName != "WDAGUtilityAccount" || (GetWindowLong(Handle,-20) & 0x80020) != 0x80020)
                    throw new Exception("expected-parked-fixture");
                // The next 1:1 presentation must reposition this parked editor.
                Left += 32;
                slowPlacement = true;
                break;
            case "move-caption":
                if (cmd.Length > 3) SampleMotion("motion", Int32.Parse(cmd[3]));
                MoveCaption(Int32.Parse(cmd[1]), Int32.Parse(cmd[2]));
                break;
            case "sample-zoom":
                SampleMotion("zoom", 0);
                break;
            case "sample-landing":
                SampleMotion("landing", Int32.Parse(cmd[1]));
                break;
            case "sample-wheel":
                SampleWheel(cmd);
                break;
            case "sample-pan":
                SampleMotion("pan", Int32.Parse(cmd[1]), Int32.Parse(cmd[2]));
                break;
            case "scene-colors":
            case "widget-colors":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                // CDP moves a virtual pointer. Park the sandbox pointer away
                // from controls so a system tooltip cannot mask a color probe.
                var screenArea = Screen.FromHandle(Handle).WorkingArea;
                if (GetAsyncKeyState(1) < 0 || !SetCursorPos(screenArea.Left+6, screenArea.Top+6))
                    throw new Exception("mouse-in-use");
                if (cmd[0] == "scene-colors") splitDocument.BackColor=Color.FromArgb(247,67,47);
                // The probe tracks the client edge. A TextBox's inset border
                // would itself shrink by two pixels over the wheel gesture.
                input.BorderStyle = BorderStyle.None;
                input.BackColor=Color.FromArgb(38,217,134);
                break;
            case "sample-widgets":
                SampleWidgets(cmd);
                break;
            case "end-widgets":
                samplingWidgets = false;
                break;
            case "sample-scene":
            case "sample-rapid":
            case "sample-upward":
            case "sample-reversal":
            case "sample-title":
            case "sample-live":
                SampleScene(cmd);
                break;
            case "sample-switches":
                SampleSwitches(Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle,
                               new Point(Int32.Parse(cmd[2]), Int32.Parse(cmd[3])),
                               cmd.Length > 4 ? Int32.Parse(cmd[4]) : (int?)null);
                break;
            case "activation-background":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                input.BackColor = Color.Indigo;
                var clientBounds = RectangleToScreen(ClientRectangle);
                File.WriteAllText(Path.Combine(folder, "client-bounds"), String.Join(",",
                    clientBounds.Left,clientBounds.Top,clientBounds.Width,clientBounds.Height));
                break;
            case "capture-hosted-editor":
                CaptureHostedEditor(Int32.Parse(cmd[1]), cmd.Length > 2 ? Int32.Parse(cmd[2]) : 0);
                break;
            case "check-restored-editor":
                CaptureHostedEditor(Int32.Parse(cmd[1]), Int32.Parse(cmd[2]),
                    new Rectangle(Int32.Parse(cmd[3]), Int32.Parse(cmd[4]), Int32.Parse(cmd[5]), Int32.Parse(cmd[6])));
                break;
            case "wheel-line":
                File.WriteAllText(Path.Combine(folder,"first-line"),SendMessage(input.Handle,0x00CE,IntPtr.Zero,IntPtr.Zero).ToInt64().ToString());
                break;
            case "clear-document":
                input.Clear();
                break;
            case "focus":
                SetForegroundWindow(Handle);
                input.Focus();
                break;
            case "expose-for-drag":
                // The two test forms start at the same bounds. Raise only this
                // owned fixture, then restore ordinary z-order before selection.
                TopMost = true;
                TopMost = false;
                Activate();
                break;
            case "click":
                ClickOwnEditor();
                break;
            case "quick-click":
                ClickOwnedPoint(input.PointToScreen(new Point(35,35)), Handle, 0);
                break;
            case "hide-player":
            case "reveal-player":
            case "maximize-player":
            case "restore-player":
            case "minimize-player":
            case "raise-player":
            case "drop-player":
            case "drag-player":
            case "focus-player":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var player = new IntPtr(Int64.Parse(cmd[1]));
                var playerTitle = new System.Text.StringBuilder(1024);
                GetWindowText(player,playerTitle,playerTitle.Capacity);
                if (playerTitle.ToString() != "Sign in to Steam" && playerTitle.ToString() != "网易云音乐")
                    throw new Exception("test-player-unavailable");
                if (cmd[0] == "hide-player" || cmd[0] == "reveal-player")
                {
                    if (playerTitle.ToString() != "网易云音乐") throw new Exception("test-player-unavailable");
                    bool hide = cmd[0] == "hide-player";
                    if (hide || !IsWindowVisible(player)) ShowWindow(player, hide ? 0 : 9);
                    AwaitPicker(() => IsWindowVisible(player) != hide, "test-player-visibility");
                    break;
                }
                if (cmd[0] == "maximize-player" || cmd[0] == "restore-player")
                {
                    bool maximizePlayer = cmd[0] == "maximize-player";
                    ShowWindow(player, maximizePlayer ? 3 : 9);
                    AwaitPicker(() => IsZoomed(player) == maximizePlayer && !IsIconic(player), "test-player-zoom");
                    RECT client;
                    if (!GetClientRect(player, out client)) throw new Exception("test-player-client");
                    File.WriteAllText(Path.Combine(folder,"player-size"),String.Join(",",client.right,client.bottom,GetDpiForWindow(player)));
                    break;
                }
                if (cmd[0] == "minimize-player")
                {
                    ShowWindow(player, 6);
                    AwaitPicker(() => IsIconic(player), "test-player-not-minimized");
                    break;
                }
                if (cmd[0] == "raise-player")
                {
                    if (GetForegroundWindow()!=Handle) throw new Exception("player-activation");
                    // A released player which was minimized on entry is restored
                    // to that state. Activate its visible caption before dragging.
                    if (IsIconic(player)) ShowWindow(player, 9);
                    if (GetForegroundWindow()!=player && !SetForegroundWindow(player)) throw new Exception("player-activation");
                    AwaitPicker(() => !IsIconic(player) && GetForegroundWindow()==player, "player-not-restored");
                    break;
                }
                if (cmd[0] == "drop-player")
                {
                    if (playerTitle.ToString() != "网易云音乐") throw new Exception("test-player-unavailable");
                    DragToStrip(Int32.Parse(cmd[2]), cmd.Length < 4 || cmd[3] != "manual", false, player);
                    break;
                }
                if (cmd[0] == "drag-player")
                {
                    var start = new Point(Int32.Parse(cmd[2])+300,Int32.Parse(cmd[3])+10);
                    if (GetAsyncKeyState(1) < 0 || GetAncestor(WindowFromPoint(new POINT { x = start.X, y = start.Y }),2) != player)
                        throw new Exception("player-caption-unavailable");
                    DragCaption(start, -32, 18);
                    break;
                }
                ClickOwnedPoint(new Point(Int32.Parse(cmd[2])+16,Int32.Parse(cmd[3])+150),player);
                for (int attempt=0; attempt<25 && GetForegroundWindow()!=player; ++attempt) Thread.Sleep(15);
                if (GetForegroundWindow()!=player) throw new Exception("test-player-focus-refused");
                break;
            case "activate-host":
                ActivateTestHost(Int32.Parse(cmd[1]), cmd.Length == 4
                    ? new POINT { x = Int32.Parse(cmd[2]), y = Int32.Parse(cmd[3]) } : (POINT?)null);
                break;
            case "size-workspace":
            case "edge-workspace":
            case "drag-workspace":
            case "sweep-workspace":
            case "hold-workspace":
            case "cancel-workspace":
            case "snap-workspace":
                await System.Threading.Tasks.Task.Run(() => ExerciseHost(cmd));
                break;
            case "drag-live-client":
                var targetClient = new IntPtr(Int64.Parse(cmd[cmd.Length-1]));
                var probe = new string[cmd.Length-1];
                Array.Copy(cmd,probe,probe.Length);
                probe[0] = "drag-workspace";
                await System.Threading.Tasks.Task.Run(() => ExerciseHost(probe, null, targetClient, Path.Combine(folder, "live-drag")));
                break;
            case "recover-workspace":
                using (var resume = new ManualResetEventSlim())
                {
                    var client = Handle;
                    var drag = System.Threading.Tasks.Task.Run(() => {
                        try { ExerciseHost(cmd, resume, client); }
                        finally { resume.Set(); }
                    });
                    var pause = Stopwatch.StartNew();
                    while (!resume.IsSet && pause.ElapsedMilliseconds < 3000) Thread.Sleep(10);
                    await drag;
                }
                break;
            // Keep both clients' UI thread busy throughout this gesture.
            case "busy-workspace":
            case "click-map":
                ExerciseHost(cmd);
                break;
            case "click-caption":
                ClickTestTitlebar(Handle);
                break;
            case "notice":
                new Notice { FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false,
                             Opacity = .85, StartPosition = FormStartPosition.Manual,
                             Bounds = new Rectangle(Left + 10, Top + 40, 90, 24) }.Show(this);
                break;
            case "group-tab":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                SetProp(Handle, "GP_LINK", open.Handle);
                SetProp(open.Handle, "GP_TAB", Handle);
                break;
            case "detach-tab":
                RemoveProp(Handle, "GP_LINK");
                RemoveProp(open.Handle, "GP_TAB");
                break;
            case "split-document":
                splitDocument = new Form { Text = Text + " split", StartPosition = FormStartPosition.Manual,
                    Bounds = new Rectangle(130,90,480,380) };
                splitDocument.Show();
                break;
            case "hide-document":
                splitDocument.Hide();
                break;
            case "show-document":
                splitDocument.Show();
                break;
            case "close-document":
                if (splitDocument != null) splitDocument.Close();
                break;
            case "dialog":
                BeginInvoke((Action)Dialog);
                break;
            case "open-dialog-button":
                ClickOwnedPoint(open.PointToScreen(new Point(open.Width/2,open.Height/2)),Handle);
                break;
            case "modal-input":
                if (modal == null || !modal.Visible) throw new Exception("dialog-missing");
                var field = (TextBox)modal.Controls[0];
                var point = field.PointToScreen(new Point(10,8));
                var hit = GetAncestor(WindowFromPoint(new POINT { x = point.X, y = point.Y }), 2);
                File.WriteAllText(Path.Combine(folder,"modal-hit"), String.Join(",",Handle,modal.Handle,hit,GetForegroundWindow(),point.X,point.Y));
                ClickOwnedPoint(point,modal.Handle);
                if (GetForegroundWindow()!=modal.Handle) throw new Exception("dialog-obscured");
                field.SelectAll();
                SendKeys.SendWait(cmd[1]);
                break;
            case "close-modal-key":
                if (modal == null || GetForegroundWindow()!=modal.Handle) throw new Exception("dialog-obscured");
                SendKeys.SendWait("%{F4}");
                break;
            case "end-dialog":
                if (modal != null)
                    modal.Close();
                break;
            case "move":
                Location = new Point(Location.X + 90, Location.Y + 18);
                break;
            case "maximize":
                WindowState = FormWindowState.Maximized;
                break;
            case "minimize":
                WindowState = FormWindowState.Minimized;
                break;
            case "empty-restore":
            {
                RECT emptyClient;
                if (Environment.UserName != "WDAGUtilityAccount" || SampleLayer(Handle) != 0 ||
                    !SetWindowPos(Handle,IntPtr.Zero,-32000,-32000,160,28,0x0614) || IsIconic(Handle) ||
                    !GetClientRect(Handle,out emptyClient) || emptyClient.bottom > 0)
                    throw new Exception("fixture-empty-client");
                Status();
                break;
            }
            case "hide-main":
                Hide();
                break;
            case "check-visible":
                if (!Visible) throw new Exception("main-window-hidden");
                break;
            case "decline-close":
                FormClosingEventHandler decline = null;
                decline = (sender, args) => {
                    FormClosing -= decline;
                    args.Cancel = true;
                    File.WriteAllText(Path.Combine(folder, "declined"), "kept");
                };
                FormClosing += decline;
                break;
            case "normal":
                WindowState = FormWindowState.Normal;
                break;
            case "fullscreen-host":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                FormBorderStyle = FormBorderStyle.None;
                Bounds = Screen.FromHandle(Handle).Bounds;
                break;
            case "taskbar-coverage":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var coverageHost = cmd.Length == 1 ? Handle : Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
                var monitor = Screen.FromHandle(coverageHost).Bounds;
                var trayHit = new POINT { x = monitor.Left + 100, y = monitor.Bottom - 18 };
                var hostHit = new POINT { x = monitor.Right - 100, y = monitor.Bottom - 18 };
                File.WriteAllText(Path.Combine(folder, "coverage"), String.Join(",",
                    GetAncestor(WindowFromPoint(trayHit),2), GetAncestor(WindowFromPoint(hostHit),2),
                    FindWindow("Shell_TrayWnd", null), GetForegroundWindow(), GetWindowLong(coverageHost,-20) & 8, coverageHost));
                break;
            case "restore":
                ShowWindow(Handle, 9);
                break;
            case "move-to-second":
                Location = Array.Find(Screen.AllScreens, s => !s.Primary).WorkingArea.Location + new Size(30, 80);
                break;
            case "screen":
                var screen = Array.Find(Screen.AllScreens, s => s.Primary == (cmd[1] == "primary"));
                if (screen == null)
                    throw new Exception("display-unavailable");
                Rectangle area = screen.WorkingArea;
                Bounds = new Rectangle(area.Left + 18, area.Top + 42, Math.Min(1000, area.Width - 50),
                                       Math.Min(710, area.Height - 100));
                break;
            case "outside-picker":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("isolated desktop only");
                var picker = FindSurface(Int32.Parse(cmd[1]), "选择要添加的窗口");
                var canvas = new IntPtr(Int64.Parse(cmd[2]));
                RECT ownerBounds, pickerBounds;
                if (picker == IntPtr.Zero || !IsWindowVisible(picker) || GetWindow(picker,4) != canvas ||
                    !GetWindowRect(canvas,out ownerBounds) || !GetWindowRect(picker,out pickerBounds))
                    throw new Exception("picker-not-found");
                if (cmd.Length > 3 && (cmd[3] == "capture" || cmd[3] == "fullscreen"))
                {
                    await Task.Run(() => {
                        var collector = AutomationElement.FromHandle(picker);
                        var edit = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit);
                        AwaitPicker(() => {
                            var searchField = collector.FindFirst(TreeScope.Descendants, edit);
                            return searchField != null && searchField.Current.HasKeyboardFocus;
                        }, "collector-not-ready");
                    });
                    await Task.Delay(300);
                    var taskbarPoint = new POINT { x = ownerBounds.right - 100, y = ownerBounds.bottom - 18 };
                    if (GetForegroundWindow() != picker || GetAncestor(WindowFromPoint(taskbarPoint), 2) != canvas)
                        throw new Exception("fullscreen-picker-coverage");
                    if (cmd[3] == "capture") CaptureFixtureSurface(canvas, "collector-centered", false, picker);
                    if (!GetWindowRect(picker, out pickerBounds)) throw new Exception("collector-dismissed");
                }
                File.WriteAllText(Path.Combine(folder, "picker-bounds"), String.Join(",",
                    pickerBounds.left,pickerBounds.top,pickerBounds.right,pickerBounds.bottom));
                int blankX = ownerBounds.left + 12, blankY = ownerBounds.top + 61;
                if (blankX >= pickerBounds.left && blankX < pickerBounds.right &&
                    blankY >= pickerBounds.top && blankY < pickerBounds.bottom) throw new Exception("picker-obscures-probe");
                SetCursorPos(blankX, blankY);
                mouse_event(2,0,0,0,UIntPtr.Zero);
                Thread.Sleep(50);
                mouse_event(4,0,0,0,UIntPtr.Zero);
                break;
            case "candidate-handles":
            {
                int sourcePid = Int32.Parse(cmd[3]);
                var handles = new List<string>();
                foreach (object c in Candidates(cmd[1], Int32.Parse(cmd[2])))
                    if ((int)c.GetType().GetField("Pid").GetValue(c) == sourcePid)
                        handles.Add(((IntPtr)c.GetType().GetField("Handle").GetValue(c)).ToInt64().ToString());
                File.WriteAllLines(Path.Combine(folder, "candidates"), handles);
                break;
            }
            case "pick":
                // UI Automation may call back into this window while filtering.
                // Keep its message pump available to the picker.
                await Task.Run(() => Pick(Int32.Parse(cmd[1]), cmd[2],
                    cmd.Length>3 ? cmd[3] : null, cmd.Length>4 ? Int32.Parse(cmd[4]) : 0));
                break;
            case "bulk-input":
            {
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                Hide();
                var sources = new List<string>();
                foreach (var item in Candidates(cmd[1], Int32.Parse(cmd[2])))
                {
                    var h = (IntPtr)item.GetType().GetField("Handle").GetValue(item);
                    int pid;
                    GetWindowThreadProcessId(h, out pid);
                    sources.Add(WindowStateRow(h, pid, (string)item.GetType().GetField("App").GetValue(item)));
                }
                File.WriteAllLines(Path.Combine(folder, "bulk-input.csv"), sources);
                break;
            }
            case "bulk-state":
            {
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var observations = new List<string>();
                foreach (string row in File.ReadAllLines(Path.Combine(folder, "bulk-input.csv")))
                {
                    var fields = row.Split(',');
                    var hwnd = new IntPtr(Int64.Parse(fields[0]));
                    int pid;
                    if (GetWindowThreadProcessId(hwnd, out pid) == 0 || pid != Int32.Parse(fields[1])) continue;
                    observations.Add(WindowStateRow(hwnd, pid, fields[2]));
                }
                File.WriteAllLines(Path.Combine(folder, "bulk-state.csv"), observations);
                File.WriteAllText(Path.Combine(folder, "bulk-focus"), GetForegroundWindow().ToInt64().ToString());
                break;
            }
            case "bulk-explorer":
            {
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var active = GetForegroundWindow();
                int pid;
                GetWindowThreadProcessId(active, out pid);
                var prefix = active.ToInt64() + "," + pid + ",explorer,";
                if (!Array.Exists(File.ReadAllLines(Path.Combine(folder, "bulk-input.csv")),
                      row => row.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))) throw new Exception("unexpected-editor");
                CaptureFixtureSurface(Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle,
                                      "bulk-explorer", activeEditor: active);
                break;
            }
            case "bulk-pick":
            {
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                int helper = Int32.Parse(cmd[1]);
                if (Process.GetProcessById(helper).ProcessName != "mangoo-infinite-desktop") throw new Exception("helper-only");
                await Task.Run(() => {
                    IntPtr hwnd = IntPtr.Zero;
                    AwaitPicker(() => (hwnd = FindSurface(helper, "选择要添加的窗口")) != IntPtr.Zero, "picker-not-found", 6000);
                    long opened = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    var root = AutomationElement.FromHandle(hwnd);
                    var matches = new PropertyCondition(AutomationElement.AutomationIdProperty, "SelectMatches");
                    AutomationElement all = null;
                    AwaitPicker(() => {
                        if (all == null) all = root.FindFirst(TreeScope.Descendants, matches);
                        return all != null && all.Current.IsEnabled;
                    }, "waiting-for-windows", 7000);
                    long ready = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    var select = (InvokePattern)all.GetCurrentPattern(InvokePattern.Pattern);
                    var status = PickerControl(root, "SelectedWindows");
                    var add = (InvokePattern)PickerControl(root, "Add").GetCurrentPattern(InvokePattern.Pattern);
                    var previous = status.Current.Name;
                    long begin = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    select.Invoke();
                    AwaitPicker(() => status.Current.Name != previous, "selection-not-acknowledged");
                    var count = status.Current.Name;
                    File.WriteAllText(Path.Combine(folder, "bulk-confirm"), String.Join(",", begin,
                        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), count, ready, opened));
                    add.Invoke();
                });
                break;
            }
            case "pick-many":
                var titles = new string[cmd.Length-2]; Array.Copy(cmd,2,titles,0,titles.Length);
                await Task.Run(() => PickMany(Int32.Parse(cmd[1]), titles));
                break;
            case "check-overview-controls":
            {
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var host = Process.GetProcessById(Int32.Parse(cmd[1])).MainWindowHandle;
                var hostBox = ClientFrame(host);
                var client = Rectangle.FromLTRB(hostBox.left, hostBox.top, hostBox.right, hostBox.bottom);
                var rows = new List<string>();
                using (var image = new Bitmap(client.Width, client.Height))
                using (var graphics = Graphics.FromImage(image))
                {
                    graphics.CopyFromScreen(client.Location, Point.Empty, client.Size);
                    for (int i = 2; i < cmd.Length; i++)
                    {
                        var rect = Array.ConvertAll(cmd[i].Split(','), Int32.Parse);
                        var bar = new Rectangle(rect[0], rect[1], rect[2], rect[3]);
                        if (!new Rectangle(Point.Empty, client.Size).Contains(bar) || bar.Width < 48 || bar.Height < 12)
                            throw new Exception("strip-outside-host");
                        var contrast = new List<int>();
                        for (int j = 0; j < 3; ++j)
                        {
                            int cx = bar.X + bar.Width * (2*j+1)/6, cy = bar.Y + bar.Height/2;
                            var probeAt = new POINT { x = client.X + cx, y = client.Y + cy };
                            if (GetAncestor(WindowFromPoint(probeAt), 2) != host) throw new Exception("strip-intercepted");
                            int low = 255, high = 0, radius = Math.Min(bar.Height/3, bar.Width/8);
                            for (int y = cy - radius; y <= cy + radius; y++)
                            for (int x = cx - radius; x <= cx + radius; x++)
                            {
                                int ink = image.GetPixel(x,y).G;
                                low = Math.Min(low, ink);
                                high = Math.Max(high, ink);
                            }
                            contrast.Add(high - low);
                        }
                        rows.Add(String.Join(",", contrast));
                    }
                }
                File.WriteAllLines(Path.Combine(folder,"overview-controls.csv"), rows);
                break;
            }
            case "sample-overview":
            {
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                int pid = Int32.Parse(cmd[1]);
                if (Process.GetProcessById(pid).ProcessName != "mangoo-infinite-desktop") throw new Exception("helper-only");
                var thread = new Thread(delegate() {
                    var samples = new List<string>();
                    var clock = Stopwatch.StartNew();
                    while (clock.ElapsedMilliseconds < 2000)
                    {
                        long stamp = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        samples.Add(stamp + "," + String.Join(",", CaptionBounds(pid, " ")));
                        Thread.Sleep(10);
                    }
                    File.WriteAllLines(Path.Combine(folder, "overview.csv"), samples);
                });
                thread.IsBackground = true;
                thread.Start();
                break;
            }
            case "caption-bounds":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                File.WriteAllLines(Path.Combine(folder, "caption-bounds"), CaptionBounds(Int32.Parse(cmd[1]), ","));
                break;
            case "caption-control":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var captionProbe = PointToScreen(new Point(400,81));
                var strip = cmd.Length > 3 && cmd[3] == "left"
                    ? FindStrip(Int32.Parse(cmd[1]), captionProbe.X, captionProbe.Y)
                    : FindSurface(Int32.Parse(cmd[1]), "窗口操作");
                RECT bounds;
                if (!IsCaption(strip) || !GetWindowRect(strip, out bounds)) throw new Exception("caption-missing");
                int index = Int32.Parse(cmd[2]);
                if (index < 0 || index >= 3) throw new Exception("caption-action");
                ClickOwnedPoint(new Point(bounds.left+(bounds.right-bounds.left)*(2*index+1)/6,(bounds.top+bounds.bottom)/2),strip);
                break;
            case "probe-clip":
                ProbeClientClip(new IntPtr(Int64.Parse(cmd[1])), Int32.Parse(cmd[2]), Int32.Parse(cmd[3]));
                break;
            case "root-at":
                var at = GetAncestor(WindowFromPoint(new POINT { x = Int32.Parse(cmd[1]), y = Int32.Parse(cmd[2]) }),2);
                File.WriteAllText(Path.Combine(folder,"root-at"), at.ToInt64().ToString());
                break;
            case "iconic-shape":
                if (WindowState != FormWindowState.Minimized) throw new Exception("expected iconic window");
                // Custom chrome can expose the minimized icon's HRGN.
                Region = new Region(new Rectangle(0,0,160,28));
                break;
            case "paint-quadrants":
                input.Visible = open.Visible = false;
                Paint += (sender, evt) => {
                    var g = evt.Graphics;
                    int midX = ClientSize.Width / 2, midY = ClientSize.Height / 2;
                    g.FillRectangle(Brushes.Red, 0, 0, midX, midY);
                    g.FillRectangle(Brushes.Lime, midX, 0, ClientSize.Width - midX, midY);
                    g.FillRectangle(Brushes.Blue, 0, midY, midX, ClientSize.Height - midY);
                    g.FillRectangle(Brushes.Yellow, midX, midY, ClientSize.Width - midX, ClientSize.Height - midY);
                };
                Refresh();
                break;
            case "guard-field":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                input.Visible = open.Visible = false;
                BackColor = Color.FromArgb(74, 41, 193);
                FormBorderStyle = FormBorderStyle.None;
                Bounds = Screen.FromHandle(Handle).WorkingArea;
                Refresh();
                break;
            case "host-box":
                Bounds = new Rectangle(Int32.Parse(cmd[1]), Int32.Parse(cmd[2]), Int32.Parse(cmd[3]), Int32.Parse(cmd[4]));
                break;
            case "mark-document":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                input.Visible = open.Visible = false;
                if (cmd[1] != "host") FormBorderStyle = FormBorderStyle.None;
                BackColor = cmd[1] == "host" ? Color.FromArgb(22,91,255) :
                    cmd[1] == "left" ? Color.FromArgb(247,67,47) : Color.FromArgb(38,217,134);
                Refresh();
                break;
            case "sample-batch":
                SampleBatch(cmd.Length > 1 && cmd[1] == "live");
                break;
            case "end-batch":
                samplingBatch = false;
                break;
            case "sample-cutouts":
                SampleCutouts();
                break;
            case "end-cutouts":
                samplingCutouts = false;
                break;
            case "end-center":
                samplingCenter = false;
                break;
            case "sample-host":
            case "sample-center":
                SampleContainer(cmd[0] == "sample-center", Int32.Parse(cmd[1]), cmd.Length > 2 && cmd[2] == "outline");
                break;
            case "replace-region":
                Region = new Region(new Rectangle(Point.Empty, Size));
                break;
            case "reset-region":
                Region = null;
                break;
            case "paint-guard":
                var band = RectangleToClient(new Rectangle(Int32.Parse(cmd[1]), Int32.Parse(cmd[2]),
                    Int32.Parse(cmd[3]), Int32.Parse(cmd[4])));
                if (!ClientRectangle.Contains(band)) throw new Exception("guard outside test host");
                var guard = new Panel { Bounds = band, BackColor = Color.FromArgb(74, 41, 193) };
                Controls.Add(guard);
                guard.BringToFront();
                guard.Refresh();
                break;
            case "exterior":
                InspectExterior(cmd[1]);
                break;
            case "inspect-guard":
            case "inspect-mirror":
                var sample = new Rectangle(Int32.Parse(cmd[1]), Int32.Parse(cmd[2]), Int32.Parse(cmd[3]), Int32.Parse(cmd[4]));
                if (!RectangleToScreen(ClientRectangle).Contains(sample)) throw new Exception("outside test host");
                using (var bitmap = new Bitmap(sample.Width, sample.Height))
                using (var graphics = Graphics.FromImage(bitmap))
                {
                    graphics.CopyFromScreen(sample.Location, Point.Empty, sample.Size);
                    var values = new System.Collections.Generic.List<string>();
                    foreach (int sy in new[] { 15, 85 })
                        foreach (int sx in new[] { 15, 85 })
                        {
                            int dx = sx * sample.Width / 100, dy = sy * sample.Height / 100;
                            var root = GetAncestor(WindowFromPoint(new POINT { x = sample.X + dx, y = sample.Y + dy }), 2);
                            var expectedRoot = cmd.Length > 6 ? new IntPtr(Int64.Parse(cmd[6])) : Handle;
                            if (root != expectedRoot) throw new Exception("unexpected-input-owner: " + root + " expected " + expectedRoot);
                            values.Add((bitmap.GetPixel(dx,dy).ToArgb() & 0xffffff).ToString("X6"));
                        }
                    bitmap.Save(Path.Combine(folder, cmd[5]+".png"), System.Drawing.Imaging.ImageFormat.Png);
                    if (cmd[0] == "inspect-guard")
                    {
                        int covered = 0;
                        for (int y = 0; y < bitmap.Height; y++)
                            for (int x = 0; x < bitmap.Width; x++)
                                if ((bitmap.GetPixel(x,y).ToArgb() & 0xffffff) != 0x4a29c1) covered++;
                        values.Add(covered.ToString());
                    }
                    else if (cmd.Length > 7 && cmd[7] == "colors")
                    {
                        var colors = new HashSet<int>();
                        for (int y = 8; y < bitmap.Height - 8; y += Math.Max(1, bitmap.Height / 60))
                            for (int x = 8; x < bitmap.Width - 8; x += Math.Max(1, bitmap.Width / 60))
                                colors.Add(bitmap.GetPixel(x,y).ToArgb() & 0xf8f8f8);
                        values.Add(colors.Count.ToString());
                    }
                    File.WriteAllText(Path.Combine(folder, "samples"), String.Join(",", values));
                }
                break;
            case "layer-of":
                var sampleOwner = new IntPtr(Int64.Parse(cmd[1]));
                File.WriteAllText(Path.Combine(folder,"layer"), String.Join(",",
                    GetWindowLong(sampleOwner,-20) & 0xc00a0, SampleLayer(sampleOwner)));
                break;
            case "region-of":
                RECT regionBounds;
                var regionType = GetWindowRgnBox(new IntPtr(Int64.Parse(cmd[1])),out regionBounds);
                File.WriteAllText(Path.Combine(folder,"region"),regionType.ToString());
                break;
            case "frame-of":
                if (Environment.UserName != "WDAGUtilityAccount") throw new Exception("sandbox-only");
                var frameHandle = new IntPtr(Int64.Parse(cmd[1]));
                var frame = new List<int>();
                foreach (var attribute in new[] { 1, 33, 38 })
                {
                    int value;
                    frame.Add(DwmGetWindowAttribute(frameHandle, attribute, out value, 4) == 0 ? value : -1);
                }
                File.WriteAllText(Path.Combine(folder,"frame"),String.Join(",",frame));
                break;
            case "probe-picker":
                ProbePicker(Int32.Parse(cmd[1]),cmd[2],cmd[3],cmd[4],cmd[5]);
                break;
            case "drag":
                DragToStrip(Int32.Parse(cmd[1]), cmd.Length > 2, cmd.Length > 2 && cmd[2] == "miss");
                break;
            case "cancel-confirmation":
                var confirmWindow = FindSurface(Int32.Parse(cmd[1]), "选择要添加的窗口");
                if (confirmWindow == IntPtr.Zero) throw new Exception("confirmation-not-ready");
                var cancel = AutomationElement.FromHandle(confirmWindow).FindFirst(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.AutomationIdProperty,"CancelConfirmation"));
                if (cancel == null || cancel.Current.IsOffscreen) throw new Exception("confirmation-not-ready");
                Thread.Sleep(180);
                CaptureFixtureSurface(confirmWindow, "drag-confirm");
                ((InvokePattern)cancel.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                break;
            case "exit":
                if (modal != null)
                    modal.Close();
                Close();
                break;
            }
            File.WriteAllText(Path.Combine(folder, "done"), "ok");
        }
        catch (Exception ex)
        {
            File.WriteAllText(Path.Combine(folder, "done"), ex is NullReferenceException ? ex.ToString() : ex.Message);
        }
    }
    [STAThread]
    static void Main(string[] args)
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        if (args.Length == 0)
        {
            if (Environment.UserName != "WDAGUtilityAccount") return;
            Application.EnableVisualStyles();
            using (var editor = new Form { Text = "Build log " + Process.GetCurrentProcess().Id,
                                           ClientSize = new Size(460,310) })
            {
                editor.Controls.Add(new TextBox { Multiline=true, Dock=DockStyle.Fill,
                    Text="Level review\r\n\r\nLighting built\r\nShaders compiled\r\nReady" });
                Application.Run(editor);
            }
            return;
        }
        if (args[0] == "library-frame")
        {
            try { ExerciseHost(args); }
            catch { Environment.ExitCode = 1; }
            return;
        }
        Application.EnableVisualStyles();
        Application.Run(new Fixture(args[0], args[1], args.Length > 2 && args[2] == "host"));
    }
}
