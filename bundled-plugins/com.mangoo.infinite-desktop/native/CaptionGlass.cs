using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Shapes;
using System.Windows.Threading;
using Point = System.Drawing.Point;
using Rectangle = System.Drawing.Rectangle;

// Live clients never resize on a pan. A zoom can also resize their controls.
sealed class CanvasMoves
{
    [DllImport("user32.dll")] static extern IntPtr BeginDeferWindowPos(int count);
    [DllImport("user32.dll")] static extern IntPtr DeferWindowPos(IntPtr batch, IntPtr hwnd, IntPtr after,
        int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern bool EndDeferWindowPos(IntPtr batch);
    struct Placement
    {
        public IntPtr Handle;
        public Rectangle Bounds;
        public uint Flags;
    }
    readonly List<Placement> positions = new List<Placement>();
    public event Action Presented;
    public void Add(IntPtr handle, Rectangle bounds, bool resize = false)
    {
        positions.Add(new Placement { Handle = handle, Bounds = bounds, Flags = resize ? 0x0214u : 0x0215u });
    }
    public void ResizePlane(IntPtr handle, Rectangle bounds)
    {
        // DWM already has the thumbnails. Copying the old backing pixels
        // on a crop would serialize a moving edge with desktop capture.
        const uint noCopyBits = 0x0100u;
        positions.Add(new Placement { Handle = handle, Bounds = bounds, Flags = 0x0214u | noCopyBits });
    }
    public void Commit()
    {
        PlaceAll();
        if (Presented != null) Presented();
    }
    void PlaceAll()
    {
        if (positions.Count == 0) return;
        var batch = BeginDeferWindowPos(positions.Count);
        foreach (var move in positions)
        {
            if (batch == IntPtr.Zero) break;
            var r = move.Bounds;
            batch = DeferWindowPos(batch, move.Handle, IntPtr.Zero, r.X, r.Y, r.Width, r.Height, move.Flags);
        }
        if (batch != IntPtr.Zero && EndDeferWindowPos(batch)) return;
        foreach (var move in positions)
        {
            var r = move.Bounds;
            Win.SetWindowPos(move.Handle, IntPtr.Zero, r.X, r.Y, r.Width, r.Height, move.Flags);
        }
    }
}

sealed class CaptionGlass : PickerSurface
{
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetStyle(IntPtr hwnd, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongW")] static extern int SetStyle(IntPtr hwnd, int index, int style);
    public IntPtr Handle { get; private set; }
    public bool Showing { get; private set; }
    readonly UniformGrid controls = new UniformGrid { Rows = 1, Columns = 3, Background = Brushes.Transparent };
    readonly Action<string, Pt> send;
    readonly Button maximize;
    readonly Border backing = new Border { IsHitTestVisible = false, Visibility = Visibility.Hidden };
    CanvasMirror.Piece projection;
    bool projected, projectionUnavailable;
    bool maximized;
    Rectangle last, lastClip;
    Button Add(string icon, string name, string phase)
    {
        var path = new Path { Data = (Geometry)Resources["Icon" + icon], Fill = Foreground,
                              Stretch = Stretch.Uniform, Width = 14, Height = 14 };
        var button = new Button { Content = path, Style = (Style)Resources["QuietAction"], Focusable = false,
                                  MinHeight = 0, Padding = new Thickness(0), ToolTip = name };
        AutomationProperties.SetName(button, name);
        button.Click += (s, e) => {
            var point = button.PointToScreen(new System.Windows.Point(0, button.ActualHeight));
            send(phase, new Pt { X = (int)point.X, Y = (int)point.Y });
        };
        controls.Children.Add(button);
        return button;
    }
    public CaptionGlass(IntPtr host, PickerTheme theme, Action<string,Pt> action) : base(theme, "窗口操作", 130, 28, true)
    {
        send = action;
        WindowStartupLocation = WindowStartupLocation.Manual;
        ShowActivated = false;
        Focusable = false;
        // A thumbnail contains the glyphs but not the system backdrop.
        backing.Background = (Brush)Resources["PopupFill"];
        backing.Opacity = theme.Solid ? 1 : .68;
        Content = new Canvas { ClipToBounds = true, Children = { backing, controls } };
        Add("Minus", "最小化窗口", "collapse");
        maximize = Add("ArrowsOutSimple", "最大化窗口", "toggle");
        Add("DotsThree", "更多操作", "menu");
        // Windows raises the host and its owned projection planes as a unit
        // when a system move ends. Keep the controls in that same group.
        Handle = new WindowInteropHelper(this) { Owner = host }.EnsureHandle();
        Closed += (s, e) => EndProjection();
        SetStyle(Handle, -20, GetStyle(Handle, -20) | 0x08000080);
        HwndSource.FromHwnd(Handle).AddHook((IntPtr hwnd, int msg, IntPtr wp, IntPtr lp, ref bool handled) => {
            if (msg != 0x21) return IntPtr.Zero;
            handled = true;
            return new IntPtr(3);
        });
    }
    // Scale the whole strip in the same destination as the document. WPF
    // would otherwise redraw its icons one composition behind each resize.
    void CommitStrip()
    {
        if (projection == null) return;
        try { projection.Commit(); }
        catch (InvalidOperationException)
        {
            projectionUnavailable = true;
            EndProjection();
        }
    }
    public bool Project(CanvasPlane plane, CanvasItem item, Point offset, Rectangle clip, CanvasMoves moves)
    {
        if (projectionUnavailable || !Showing || lastClip.Size != last.Size || maximized != item.Maximized) return false;
        var area = item.Controls;
        var source = CanvasMirror.Crop(new Rectangle(Point.Empty, area.Size), clip, last.Size);
        clip.Offset(area.X + offset.X - plane.Bounds.X, area.Y + offset.Y - plane.Bounds.Y);
        try
        {
            if (projection == null) projection = new CanvasMirror.Piece(plane.Handle, Handle);
            projection.Position(clip, source, false, 255);
            if (projected && plane.Visible) moves.Presented += CommitStrip;
            else projection.Commit();
            if (!projected)
            {
                backing.Width = controls.Width;
                backing.Height = controls.Height;
                backing.CornerRadius = new CornerRadius(controls.Height * .34);
                backing.Visibility = Visibility.Visible;
                projected = CanvasWindow.CloakOverlay(Handle, true);
                if (!projected)
                {
                    projectionUnavailable = true;
                    EndProjection();
                }
            }
            return projected;
        }
        catch (InvalidOperationException)
        {
            projectionUnavailable = true;
            EndProjection();
            return false;
        }
    }
    void EndProjection()
    {
        if (projection == null) return;
        if (projected) CanvasWindow.CloakOverlay(Handle, false);
        projection.Dispose();
        projection = null;
        backing.Visibility = Visibility.Hidden;
        projected = false;
    }
    public void Suspend()
    {
        if (Showing) Hide();
        EndProjection();
        Showing = false;
    }
    public void Translate(int dx, int dy, CanvasMoves moves)
    {
        if (!Showing) return;
        last.Offset(dx, dy);
        var bounds = lastClip;
        bounds.Offset(last.Location);
        moves.Add(Handle, bounds);
    }
    // A native acrylic backdrop fills the physical window even across holes
    // in its input region. Partition only strips crossed by a higher surface.
    public static List<Rectangle> VisibleParts(CanvasItem item, Rectangle clip)
    {
        List<Rectangle> parts = null;
        foreach (var hole in item.Holes)
        {
            var cut = hole;
            cut.Offset(-item.Controls.Left, -item.Controls.Top);
            if (!clip.IntersectsWith(cut)) continue;
            if (parts == null) parts = new List<Rectangle> { clip };
            for (int i = parts.Count - 1; i >= 0; i--)
            {
                var r = parts[i];
                var overlap = Rectangle.Intersect(r, cut);
                if (overlap.Width <= 0 || overlap.Height <= 0) continue;
                parts.RemoveAt(i);
                if (r.Left < overlap.Left) parts.Add(Rectangle.FromLTRB(r.Left, r.Top, overlap.Left, r.Bottom));
                if (r.Right > overlap.Right) parts.Add(Rectangle.FromLTRB(overlap.Right, r.Top, r.Right, r.Bottom));
                if (r.Top < overlap.Top) parts.Add(Rectangle.FromLTRB(overlap.Left, r.Top, overlap.Right, overlap.Top));
                if (r.Bottom > overlap.Bottom) parts.Add(Rectangle.FromLTRB(overlap.Left, overlap.Bottom, overlap.Right, r.Bottom));
            }
            if (parts.Count == 0) break;
            // Bound the number of acrylic HWNDs even under many overlapping cards.
            if (parts.Count > 4)
            {
                parts.Sort((a,b) => (b.Width*b.Height).CompareTo(a.Width*a.Height));
                parts.RemoveRange(4, parts.Count - 4);
            }
        }
        return parts;
    }
    public void Place(IntPtr source, CanvasItem item, Point offset, Rectangle clip, CanvasMoves moves, HashSet<IntPtr> strips,
                      bool atEdge)
    {
        if (projected) moves.Presented += EndProjection;
        var area = item.Controls;
        area.Offset(offset);
        bool full = item.Maximized;
        if (maximized != full)
        {
            maximized = full;
            ((Path)maximize.Content).Data = (Geometry)Resources[full ? "IconArrowsInSimple" : "IconArrowsOutSimple"];
            var label = full ? "还原窗口大小" : "最大化窗口";
            AutomationProperties.SetName(maximize, label);
            maximize.ToolTip = label;
        }
        // Acrylic can paint the entire physical HWND even when its input
        // region is smaller. Crop the HWND and retain the original button grid.
        var bounds = new Rectangle(area.Left + clip.Left, area.Top + clip.Top, clip.Width, clip.Height);
        bool resize = !Showing || lastClip.Size != clip.Size;
        bool layout = resize || last.Size != area.Size || lastClip != clip;
        SetCompactEdge(Handle, atEdge);
        if (layout)
        {
            double dpi = Math.Max(96, GetDpiForWindow(source)) / 96.0;
            controls.Width = area.Width / dpi;
            controls.Height = area.Height / dpi;
            Canvas.SetLeft(controls, -clip.Left / dpi);
            Canvas.SetTop(controls, -clip.Top / dpi);
            double icon = Math.Max(1, Math.Round(Math.Min(area.Height * .50, area.Width * .14))) / dpi;
            foreach (Button button in controls.Children)
                ((Path)button.Content).Width = ((Path)button.Content).Height = icon;
            if (!Showing)
            {
                Left = bounds.X / dpi;
                Top = bounds.Y / dpi;
                Width = bounds.Width / dpi;
                Height = bounds.Height / dpi;
                Show();
                Showing = true;
            }
        }
        if (layout) CanvasWindow.ClipOverlay(Handle, item, clip);
        if (layout || last != area) moves.Add(Handle, bounds, resize);
        last = area;
        lastClip = clip;
        // Projected documents share the plane. Their disjoint captions can
        // stay in any relative order without chasing one another every frame.
        var previous = Win.GetWindow(source, 3);
        for (int i = 0; strips.Contains(previous) && i < strips.Count; i++)
        {
            if (previous == Handle) return;
            previous = Win.GetWindow(previous, 3);
        }
        if (previous != Handle && !Win.Topmost(source))
            Win.SetWindowPos(Handle, previous != IntPtr.Zero && !Win.Topmost(previous) ? previous : IntPtr.Zero,
                             0, 0, 0, 0, 0x0213);
    }
}

partial class Workspace
{
    readonly Dictionary<string,List<CaptionGlass>> captions = new Dictionary<string,List<CaptionGlass>>();
    IEnumerable<CaptionGlass> CaptionWindows { get { return captions.Values.SelectMany(group => group); } }
    PickerTheme captionTheme;
    string captionKey;
    DispatcherOperation captionWork;
    public void CaptionTheme(PickerTheme theme, string key)
    {
        if (captionTheme != null && captionKey == key) return;
        captionTheme = theme;
        plane.Theme = theme;
        captionKey = key;
        foreach (var id in captions.Keys.ToArray()) DropCaption(id);
        if (canvasItems.Length > 0) ApplyCanvas(true);
    }
    void DropCaption(string id)
    {
        List<CaptionGlass> group;
        if (!captions.TryGetValue(id, out group)) return;
        captions.Remove(id);
        foreach (var caption in group) caption.Close();
    }
    struct PendingCaption
    {
        public Record Record;
        public IntPtr Source;
        public CanvasItem Item;
        public Rectangle Clip;
        public bool AtEdge;
        public int Index;
    }
    Rectangle CaptionInterior(Rectangle inner)
    {
        int margin = CanvasWindow.ScaledMargin(Host, 8);
        inner.Inflate(-margin, -margin);
        inner.Height -= margin;
        return inner;
    }
    List<PendingCaption> UpdateCaptions(Rectangle allowed, Point offset, bool enabled, bool workspaceActive, CanvasMoves moves,
                                        HashSet<Record> handovers, Dictionary<string, Record> records)
    {
        // A new camera pose supersedes any parts still waiting to appear.
        if (captionWork != null)
        {
            captionWork.Abort();
            captionWork = null;
        }
        List<PendingCaption> pending = null;
        var visible = new HashSet<CaptionGlass>();
        var strips = new HashSet<IntPtr>(CaptionWindows.Select(c => c.Handle));
        var abovePlane = handovers == null ? null : AboveWindow(plane.Handle);
        var inner = CaptionInterior(allowed);
        if (enabled && CaptionInput != null)
        foreach (var slot in canvasItems)
        {
            if (!slot.Caption || slot.Controls.IsEmpty) continue;
            Record record;
            if (!records.TryGetValue(slot.Id, out record) || !Win.IsWindowEnabled(record.Handle)) continue;
            var item = slot;
            var source = record.Handle;
            if (!liveSlots.ContainsKey(slot.Id))
            {
                CanvasMirror mirror;
                if (!mirrors.TryGetValue(slot.Id, out mirror) || !mirror.Visible) continue;
                // Until the first projection is presented the original may
                // still cover it. Keep its controls above both surfaces.
                if (handovers == null || !handovers.Contains(record) || !abovePlane.Contains(source))
                    source = plane.Handle;
                // A client may enforce a minimum size or a fixed aspect ratio.
                // Track the rendered pixels even when the requested box is larger.
                item = slot.Fitted(mirror.Content);
            }
            var area = item.Controls;
            var clip = Rectangle.Intersect(area, item.Clip);
            clip.Offset(offset);
            clip.Intersect(allowed);
            if (clip.Width <= 0 || clip.Height <= 0) continue;
            bool edge = !inner.Contains(clip);
            clip.Offset(-area.X - offset.X, -area.Y - offset.Y);
            if (source == IntPtr.Zero) continue;
            try
            {
                var parts = CaptionGlass.VisibleParts(item, clip);
                int count = parts == null ? 1 : parts.Count;
                if (count == 0) continue;
                List<CaptionGlass> group;
                captions.TryGetValue(item.Id, out group);
                for (int index = 0; index < count; index++)
                {
                    var part = parts == null ? clip : parts[index];
                    if (group == null || index >= group.Count || !group[index].Showing)
                    {
                        if (pending == null) pending = new List<PendingCaption>();
                        pending.Add(new PendingCaption { Record = record, Source = source, Item = item, Clip = part,
                                                         AtEdge = edge, Index = index });
                        continue;
                    }
                    var overlay = group[index];
                    overlay.SetWorkspaceActive(workspaceActive);
                    if (!scalingProjection || !item.Moving || !item.Mirror || source != plane.Handle ||
                        !overlay.Project(plane, item, offset, part, moves))
                        overlay.Place(source, item, offset, part, moves, strips, edge);
                    visible.Add(overlay);
                }
            }
            catch (InvalidOperationException) { DropCaption(item.Id); }
        }
        foreach (var overlay in CaptionWindows)
            if (!visible.Contains(overlay)) overlay.Suspend();
        return pending;
    }
    void AttachCaptions(List<PendingCaption> pending, Point offset, bool workspaceActive, int start = 0)
    {
        var moves = new CanvasMoves();
        var strips = new HashSet<IntPtr>(CaptionWindows.Select(c => c.Handle));
        // Leave time for input and composition between batches on a cold overview.
        var deadline = StopwatchDeadline.Now + 8;
        for (int i = start; i < pending.Count; i++)
        {
            if (i > start && StopwatchDeadline.Now >= deadline)
            {
                int next = i;
                captionWork = Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => {
                    captionWork = null;
                    if (Permitted() && canvasVisible && Win.IsWindow(Host) && !Win.IsIconic(Host) && HostOrigin() == observedOrigin)
                        AttachCaptions(pending, liveOffset, workspaceActive, next);
                }));
                break;
            }
            var part = pending[i];
            var record = part.Record;
            if (start != 0 && (record.Canvas == null || !journal.Windows.Contains(record) || !Identity(record))) continue;
            List<CaptionGlass> group;
            if (!captions.TryGetValue(part.Item.Id, out group))
                captions.Add(part.Item.Id, group = new List<CaptionGlass>(1));
            if (part.Index > group.Count) continue;
            try
            {
                if (part.Index == group.Count)
                {
                    if (captionTheme == null) captionTheme = PickerTheme.FromRequest(new Dictionary<string,object>());
                    var pane = new CaptionGlass(Host, captionTheme, (phase, point) => {
                        if (!Permitted() || !Identity(record) || !canvasVisible) return;
                        if (phase == "menu") ActivateCanvasHost();
                        SendCaption(record, phase, point);
                    });
                    group.Add(pane);
                    strips.Add(pane.Handle);
                }
                var overlay = group[part.Index];
                overlay.SetWorkspaceActive(workspaceActive);
                overlay.Place(part.Source, part.Item, offset, part.Clip, moves, strips, part.AtEdge);
                if (start != 0) canvasBand.Add(overlay.Handle);
            }
            catch (InvalidOperationException) { DropCaption(part.Item.Id); }
        }
        moves.Commit();
    }
}
