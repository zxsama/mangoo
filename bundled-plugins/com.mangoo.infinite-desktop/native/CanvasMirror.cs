using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// Selection checks and window names stay on the same projection as the application.
sealed class CanvasGlyph : NativeWindow, IDisposable
{
    public const int Side = 80;
    public Rectangle Bounds { get; private set; }
    readonly bool solid, strip;
    PickerTheme palette;
    public readonly Dictionary<string, CanvasLabel> Labels;
    public CanvasGlyph(IntPtr owner, PickerTheme theme, Size size, int corner, bool solid = false,
                       Dictionary<string, CanvasLabel> labels = null, bool strip = false)
    {
        palette = theme;
        Labels = labels;
        this.solid = solid;
        this.strip = strip;
        Bounds = new Rectangle(Point.Empty, size);
        try
        {
            CreateHandle(new CreateParams {
                Parent = owner, Style = unchecked((int)0x80000000), ExStyle = 0x080800a0,
                Width = size.Width, Height = size.Height
            });
            if (!CanvasWindow.SetLayeredWindowAttributes(Handle, 0, 0, 2))
                throw new InvalidOperationException("mark-unavailable");
            if (labels != null) CanvasWindow.ClipLabels(Handle, labels.Values);
            else if (!solid) CanvasWindow.RoundGlyph(Handle, size, corner);
            if (!Win.SetWindowPos(Handle, IntPtr.Zero, 0, 0, size.Width, size.Height, 0x0254))
                throw new InvalidOperationException("mark-unavailable");
            Recolor(theme);
        }
        catch { Dispose(); throw; }
    }
    public void Recolor(PickerTheme theme)
    {
        palette = theme;
        using (var graphics = Graphics.FromHwnd(Handle)) Paint(graphics);
    }
    void Paint(Graphics graphics)
    {
        if (strip)
        {
            CaptionGlass.PaintStrip(graphics, palette);
            return;
        }
        if (Labels != null)
        {
            foreach (var label in Labels.Values) label.Paint(graphics, palette);
            return;
        }
        var fill = palette.Accent;
        var ink = palette.OnAccent;
        graphics.Clear(Color.FromArgb(fill.R, fill.G, fill.B));
        if (solid) return;
        graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        using (var pen = new Pen(Color.FromArgb(ink.R, ink.G, ink.B), 4))
            graphics.DrawLines(pen, new[] { new Point(17, 41), new Point(32, 55), new Point(63, 25) });
    }
    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x0014 && m.WParam != IntPtr.Zero)
        {
            using (var graphics = Graphics.FromHdc(m.WParam)) Paint(graphics);
            m.Result = new IntPtr(1);
            return;
        }
        base.WndProc(ref m);
    }
    public void Dispose()
    {
        if (Handle != IntPtr.Zero) DestroyHandle();
    }
}

sealed class CanvasLabel
{
    public Rectangle Bounds;
    public int Radius;
    public string Text, Icon;
    static Bitmap Artwork(string png)
    {
        if (String.IsNullOrEmpty(png)) return null;
        using (var stream = new System.IO.MemoryStream(Convert.FromBase64String(png)))
        using (var image = Image.FromStream(stream)) return new Bitmap(image);
    }
    public void Paint(Graphics graphics, PickerTheme palette)
    {
        // A remote desktop can turn off font smoothing on the window DC.
        // Rasterize just the small label at double density, never the client.
        using (var bitmap = new Bitmap(Bounds.Width * 2, Bounds.Height * 2))
        {
            using (var g = Graphics.FromImage(bitmap))
            {
                g.ScaleTransform(2, 2);
                DrawLabel(g, palette);
            }
            graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            graphics.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.Half;
            graphics.DrawImage(bitmap, Bounds);
        }
    }
    void DrawLabel(Graphics graphics, PickerTheme palette)
    {
        var back = palette.Background;
        var front = palette.Foreground;
        graphics.Clear(Color.FromArgb(back.R, back.G, back.B));
        int height = Bounds.Height, pad = Math.Max(1, height / 6), side = height - 2 * pad;
        int x = Text.Length == 0 ? (Bounds.Width - side) / 2 : pad;
        using (var icon = Artwork(Icon))
        if (icon != null)
        {
            graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            graphics.DrawImage(icon, new Rectangle(x, pad, side, side));
        }
        else
        {
            var accent = palette.Accent;
            using (var pen = new Pen(Color.FromArgb(accent.R, accent.G, accent.B), Math.Max(1, height / 20f)))
            {
                var box = new Rectangle(x + 1, pad + side / 6, side - 2, side * 2 / 3);
                graphics.DrawRectangle(pen, box);
            }
        }
        if (Text.Length != 0 && Bounds.Width > height + pad)
        {
            var area = new RectangleF(height, 0, Bounds.Width - height - pad, height);
            graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            using (var system = SystemFonts.MessageBoxFont)
            using (var font = new Font(system.FontFamily, height * .44f, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var labelBrush = new SolidBrush(Color.FromArgb(front.R, front.G, front.B)))
            using (var format = StringFormat.GenericTypographic)
            {
                format.FormatFlags |= StringFormatFlags.NoWrap;
                format.LineAlignment = StringAlignment.Center;
                format.Trimming = StringTrimming.EllipsisCharacter;
                graphics.DrawString(Text, font, labelBrush, area, format);
            }
        }
    }
}

// Thumbnails and controls share the host's client coordinate space. The
// destination stays still while a zoom changes thumbnail bounds.
sealed class CanvasPlane : NativeWindow, IDisposable
{
    public readonly Dictionary<string,CanvasMirror> Mirrors = new Dictionary<string,CanvasMirror>();
    public readonly List<string> Outlines = new List<string>();
    IntPtr selection;
    Color selectionColor;
    [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("gdi32.dll")] static extern bool EqualRgn(IntPtr a, IntPtr b);
    [DllImport("gdi32.dll")] static extern int CombineRgn(IntPtr result, IntPtr a, IntPtr b, int mode);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr handle);
    CanvasGlyph selectionSource;
    CanvasMirror.Piece selectionImage;
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    void ClearSelection()
    {
        if (selectionImage != null) selectionImage.Dispose();
        if (selectionSource != null) selectionSource.Dispose();
        selectionImage = null;
        selectionSource = null;
        if (selection != IntPtr.Zero) DeleteObject(selection);
        selection = IntPtr.Zero;
    }
    // GDI backing pixels can lag DWM by a frame. Use one masked source for
    // all selected windows so each edge travels in the same composition.
    public void SelectWindows(CanvasItem[] items, HashSet<string> live, Point offset, Rectangle allowed, bool direct = false)
    {
        Outlines.Clear();
        var next = IntPtr.Zero;
        try
        {
            if (palette != null && live != null)
            {
                allowed.Intersect(Bounds);
                allowed.Offset(-Bounds.X, -Bounds.Y);
                offset.Offset(-Bounds.X, -Bounds.Y);
                foreach (var item in items)
                {
                    if (item.Outline == 0 || item.Maximized || live.Contains(item.Id) != direct) continue;
                    var rect = item.Rect;
                    if (!direct)
                    {
                        CanvasMirror mirror;
                        if (!Mirrors.TryGetValue(item.Id, out mirror) || !mirror.Visible) continue;
                        rect = mirror.Content;
                    }
                    var clip = Rectangle.Inflate(item.Clip, item.Outline, item.Outline);
                    clip.Offset(offset);
                    clip.Intersect(allowed);
                    if (clip.Width < 1 || clip.Height < 1) continue;
                    rect.Offset(offset);
                    if (next == IntPtr.Zero) next = CreateRectRgn(0, 0, 0, 0);
                    CanvasWindow.AddOutline(next, item, rect, clip, offset);
                    Outlines.Add(item.Id);
                }
            }
            if (next == IntPtr.Zero) { ClearSelection(); return; }
            var accent = palette.Accent;
            var color = Color.FromArgb(accent.R, accent.G, accent.B);
            if (selectionSource != null && (selectionSource.Bounds.Width < Bounds.Width ||
                selectionSource.Bounds.Height < Bounds.Height || selectionColor != color))
                ClearSelection();
            if (selection != IntPtr.Zero && EqualRgn(selection, next)) return;
            bool firstFrame = selectionSource == null;
            if (firstFrame)
            {
                selectionColor = color;
                // The mask clips unused pixels. Grow in blocks so an edge
                // entering the viewport does not allocate a source every frame.
                var capacity = new Size((Bounds.Width + 127) & ~127, (Bounds.Height + 127) & ~127);
                selectionSource = new CanvasGlyph(Owner, palette, capacity, 0, solid:true);
                selectionImage = new CanvasMirror.Piece(Destination(), selectionSource.Handle);
                selectionImage.Position(selectionSource.Bounds, selectionSource.Bounds, true, 255);
            }
            var copy = CreateRectRgn(0, 0, 0, 0);
            if (CombineRgn(copy, next, IntPtr.Zero, 5) == 0)
            {
                DeleteObject(copy);
                throw new InvalidOperationException("window-region-unavailable");
            }
            CanvasWindow.Transfer(selectionSource.Handle, copy, false);
            selectionImage.Commit();
            // A newly allocated source has no previous composition. Prime it
            // before exchanging the live client and its first zoom surface.
            if (firstFrame && !direct) DwmFlush();
            if (selection != IntPtr.Zero) DeleteObject(selection);
            selection = next;
            next = IntPtr.Zero;
        }
        catch (InvalidOperationException) { ClearSelection(); Outlines.Clear(); }
        catch (ExternalException) { ClearSelection(); Outlines.Clear(); }
        finally { if (next != IntPtr.Zero) DeleteObject(next); }
    }
    // The outline of a directly manipulated HWND must move in its placement
    // batch. Only a resize, clip or overlap changes the local mask.
    public void SelectClients(CanvasItem[] items, HashSet<string> live, Point offset, Rectangle allowed, CanvasMoves moves)
    {
        var bounds = Rectangle.Empty;
        if (live != null && live.Count != 0)
            foreach (var item in items)
            {
                if (item.Outline == 0 || item.Maximized || !live.Contains(item.Id)) continue;
                var box = Rectangle.Inflate(item.Clip, item.Outline, item.Outline);
                box.Offset(offset);
                box.Intersect(allowed);
                if (box.Width > 0 && box.Height > 0)
                    bounds = bounds.IsEmpty ? box : Rectangle.Union(bounds, box);
            }
        if (bounds.IsEmpty)
        {
            Outlines.Clear();
            if (!Visible && selectionSource == null) return;
            // Keep live edges until the projected edges take their place
            // in the same window-position batch. Reuse the mask on return.
            bool keep = live != null && Array.Exists(items, item => item.Mirror && item.Outline > 0);
            if (Visible)
            {
                moves.ReplacePlane(Handle, IntPtr.Zero, Rectangle.Empty);
                moves.Presented += () => {
                    visible = false;
                    if (!keep) ClearSelection();
                };
            }
            else if (!keep) ClearSelection();
            return;
        }
        Bounds = bounds;
        SelectWindows(items, live, offset, allowed, true);
        Present(Outlines.Count != 0, moves);
    }
    public IntPtr Owner { get; set; }
    CanvasGlyph glyph, strip;
    public CanvasGlyph Names { get; private set; }
    // A single sheet supplies all the independently positioned labels. Moving
    // a window within the overview does not create or redraw a label HWND.
    public void PrepareNames(CanvasItem[] items, Dictionary<string, Record> records)
    {
        Dictionary<string, CanvasLabel> labels = null;
        int x = 0, y = 0, row = 0, width = 0;
        bool reuse = Names != null;
        foreach (var item in items)
        {
            if (item.Waypoint == null || palette == null) continue;
            int index = item.Holes.Length - (item.Selection.IsEmpty ? 1 : 2);
            var size = item.Holes[index].Size;
            var radius = item.HoleRadii[index];
            Record record;
            var png = records.TryGetValue(item.Id, out record) ? record.CanvasIcon : null;
            if (labels == null) labels = new Dictionary<string, CanvasLabel>();
            if (x + size.Width > 2048) { x = 0; y += row + 1; row = 0; }
            if (y + size.Height > 2048) continue;
            CanvasLabel prior;
            if (reuse && (!Names.Labels.TryGetValue(item.Id, out prior) || prior.Text != item.Waypoint ||
                prior.Icon != png || prior.Radius != radius || prior.Bounds.Size != size)) reuse = false;
            labels[item.Id] = new CanvasLabel { Bounds = new Rectangle(new Point(x, y), size),
                Text = item.Waypoint, Icon = png, Radius = radius };
            width = Math.Max(width, x + size.Width);
            x += size.Width + 1;
            row = Math.Max(row, size.Height);
        }
        if (reuse && labels != null) return;
        if (Names != null)
        {
            foreach (var mirror in Mirrors.Values) mirror.DropLabel();
            Names.Dispose();
            Names = null;
        }
        if (labels == null) return;
        try { Names = new CanvasGlyph(Owner, palette, new Size(width, y + row), 0, labels:labels); }
        catch (InvalidOperationException) { }
        catch (ExternalException) { }
        catch (ArgumentException) { }
    }
    PickerTheme palette;
    public PickerTheme Theme
    {
        get { return palette; }
        set
        {
            palette = value;
            if (glyph != null) glyph.Recolor(value);
            if (strip != null) strip.Recolor(value);
            if (Names != null) Names.Recolor(value);
        }
    }
    CanvasGlyph ControlSource(bool controls)
    {
        if (controls)
        {
            if (strip == null) strip = new CanvasGlyph(Owner, palette, CaptionGlass.StripSize, 9, strip:true);
            return strip;
        }
        if (glyph == null) glyph = new CanvasGlyph(Owner, palette, new Size(CanvasGlyph.Side, CanvasGlyph.Side), CanvasGlyph.Side / 2);
        return glyph;
    }
    public CanvasMirror.Piece CreateMark(bool controls = false)
    {
        if (palette == null) return null;
        try { return new CanvasMirror.Piece(Handle, ControlSource(controls).Handle); }
        catch (System.ComponentModel.Win32Exception) { return null; }
        catch (InvalidOperationException) { return null; }
    }
    public void PrepareOverview(Rectangle initial)
    {
        if (initial.IsEmpty || !PrepareFrame(Bounds.IsEmpty ? initial : Bounds) || palette == null) return;
        try
        {
            ControlSource(false);
            ControlSource(true);
        }
        catch (System.ComponentModel.Win32Exception) { }
        catch (InvalidOperationException) { }
    }
    public Rectangle Bounds { get; set; }
    public bool NeedsCutoutSwap(CanvasItem[] items)
    {
        foreach (var item in items)
        {
            CanvasMirror mirror;
            if (Mirrors.TryGetValue(item.Id, out mirror) && mirror.NeedsCutoutSwap(item)) return true;
        }
        return false;
    }
    Rectangle placed;
    bool visible;
    public bool Visible { get { return visible; } }
    public IntPtr Destination()
    {
        if (Handle == IntPtr.Zero)
        {
            CreateHandle(new CreateParams {
                Parent = Owner,
                Style = unchecked((int)0x80000000), ExStyle = 0x080800a0, // NOACTIVATE | LAYERED | TOOLWINDOW | TRANSPARENT
                X = Bounds.X, Y = Bounds.Y, Width = Bounds.Width, Height = Bounds.Height
            });
            if (!CanvasWindow.SetLayeredWindowAttributes(Handle, 0, 255, 1))
            {
                DestroyHandle();
                throw new InvalidOperationException("mirror-unavailable");
            }
            int disableTransitions = 1;
            DwmSetWindowAttribute(Handle, 3, ref disableTransitions, 4);
            placed = Bounds;
        }
        return Handle;
    }
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
    public bool PrepareFrame(Rectangle area)
    {
        Bounds = area;
        try { Destination(); return true; }
        catch (System.ComponentModel.Win32Exception) { return false; }
        catch (InvalidOperationException) { return false; }
    }
    public void Replace(CanvasPlane previous, bool show, CanvasMoves moves)
    {
        moves.ReplacePlane(previous.Handle, show ? Handle : IntPtr.Zero, Bounds);
        moves.Presented += () => {
            previous.visible = false;
            visible = show;
            if (show) placed = Bounds;
        };
    }
    public void Present(bool show, CanvasMoves moves = null)
    {
        if (Handle == IntPtr.Zero || (show == visible && (!show || placed == Bounds))) return;
        if (moves != null && show && visible)
        {
            if (placed.Size != Bounds.Size) moves.ResizePlane(Handle, Bounds);
            else moves.Add(Handle, Bounds);
            placed = Bounds;
            return;
        }
        uint flags = 0x0214u | (show ? 0x40u : 0x80u);
        if (Win.SetWindowPos(Handle, IntPtr.Zero, Bounds.X, Bounds.Y, Bounds.Width, Bounds.Height, flags))
        {
            visible = show;
            placed = Bounds;
        }
    }
    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x0084) { m.Result = new IntPtr(-1); return; }
        if (m.Msg == 0x0021) { m.Result = new IntPtr(3); return; }
        if (m.Msg == 0x0014 && m.WParam != IntPtr.Zero)
        {
            using (var graphics = Graphics.FromHdc(m.WParam)) graphics.Clear(Color.Black);
            m.Result = new IntPtr(1);
            return;
        }
        base.WndProc(ref m);
    }
    public void Drop(string id)
    {
        CanvasMirror mirror;
        if (!Mirrors.TryGetValue(id, out mirror)) return;
        mirror.Dispose();
        Mirrors.Remove(id);
    }
    public void Clear()
    {
        foreach (var mirror in Mirrors.Values) mirror.Dispose();
        Mirrors.Clear();
        if (Names != null) Names.Dispose();
        Names = null;
        ClearSelection();
    }
    public void Dispose()
    {
        Clear();
        if (glyph != null) glyph.Dispose();
        if (strip != null) strip.Dispose();
        if (Handle != IntPtr.Zero) DestroyHandle();
    }
}

// An HWND has no composited scale transform in USER32. A DWM thumbnail
// references the existing client surface without requesting a screen capture,
// changing the application's layout or forwarding synthetic input.
sealed class CanvasMirror : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    struct Properties
    {
        public int Flags;
        public Box Destination, Source;
        public byte Opacity;
        public int Visible, ClientOnly;
    }
    [DllImport("dwmapi.dll")]
    static extern int DwmRegisterThumbnail(IntPtr destination, IntPtr source, out IntPtr thumbnail);
    [DllImport("dwmapi.dll")]
    static extern int DwmQueryThumbnailSourceSize(IntPtr thumbnail, out Size size);
    [DllImport("dwmapi.dll")]
    static extern int DwmUpdateThumbnailProperties(IntPtr thumbnail, ref Properties properties);
    [DllImport("dwmapi.dll")]
    static extern int DwmUnregisterThumbnail(IntPtr thumbnail);

    internal sealed class Piece : IDisposable
    {
        IntPtr thumbnail;
        Rectangle oldBounds, oldSource;
        bool oldFrame;
        byte oldOpacity;
        Properties pending;
        public Piece(IntPtr destination, IntPtr source)
        {
            if (DwmRegisterThumbnail(destination, source, out thumbnail) != 0)
                throw new InvalidOperationException("mirror-unavailable");
        }
        public Size SourceSize()
        {
            Size size;
            if (DwmQueryThumbnailSourceSize(thumbnail, out size) != 0 || size.Width < 1 || size.Height < 1)
                throw new InvalidOperationException("mirror-unavailable");
            return size;
        }
        public void Position(Rectangle bounds, Rectangle source, bool frame, byte opacity)
        {
            bool newSource = oldBounds.IsEmpty || source != oldSource || frame != oldFrame || opacity != oldOpacity;
            if (newSource || bounds != oldBounds)
            {
                pending = new Properties {
                    Flags = newSource || pending.Flags != 0 ? 0x1f : 1, Opacity = opacity, Visible = 1, ClientOnly = frame ? 0 : 1,
                    Destination = new Box { Left = bounds.Left, Top = bounds.Top, Right = bounds.Right, Bottom = bounds.Bottom },
                    Source = new Box { Left = source.Left, Top = source.Top, Right = source.Right, Bottom = source.Bottom }
                };
            }
            oldBounds = bounds;
            oldSource = source;
            oldFrame = frame;
            oldOpacity = opacity;
        }
        public void Translate(int dx, int dy)
        {
            var moved = oldBounds;
            moved.Offset(dx, dy);
            Position(moved, oldSource, oldFrame, oldOpacity);
        }
        public void Hide()
        {
            if (oldBounds.IsEmpty) return;
            pending = new Properties { Flags = 8, Visible = 0 };
            oldBounds = Rectangle.Empty;
        }
        public void Commit()
        {
            if (pending.Flags == 0) return;
            if (DwmUpdateThumbnailProperties(thumbnail, ref pending) != 0)
                throw new InvalidOperationException("mirror-unavailable");
            pending.Flags = 0;
        }
        public void Dispose()
        {
            if (thumbnail != IntPtr.Zero) DwmUnregisterThumbnail(thumbnail);
            thumbnail = IntPtr.Zero;
        }
    }

    readonly List<Piece> pieces = new List<Piece>();
    readonly CanvasPlane plane;
    Piece mark, label, strip;
    public bool HasMark { get { return mark != null; } }
    public bool HasLabel { get { return label != null; } }
    public bool HasStrip { get { return strip != null; } }
    void DropStrip()
    {
        if (strip != null) strip.Dispose();
        strip = null;
    }
    void DropMark()
    {
        if (mark != null) mark.Dispose();
        mark = null;
    }
    public void DropLabel()
    {
        if (label != null) label.Dispose();
        label = null;
    }
    bool PlaceLabel(Rectangle guide, CanvasItem item)
    {
        if (guide.IsEmpty) return true;
        CanvasLabel tile;
        if (plane.Names == null || !plane.Names.Labels.TryGetValue(item.Id, out tile)) return false;
        try
        {
            if (label == null) label = new Piece(plane.Handle, plane.Names.Handle);
            guide.Offset(-plane.Bounds.X, -plane.Bounds.Y);
            label.Position(guide, tile.Bounds, true, 244);
            return true;
        }
        catch (InvalidOperationException) { }
        catch (ExternalException) { }
        catch (ArgumentException) { }
        return false;
    }
    int visible, prepared;
    public bool Visible { get { return visible != 0; } }
    public bool NeedsCutoutSwap(CanvasItem next)
    {
        return Visible && slot != null && slot.NeedsCutoutSwap(next, roundedSource);
    }
    public CanvasMirror(CanvasPlane destination) { plane = destination; }
    public Size Client { get; private set; }
    public int CaptionHeight { get { return frame ? Math.Max(0, sourceArea.Height - Client.Height) : 0; } }
    public Rectangle Content { get; private set; }
    CanvasItem slot;
    Rectangle previousClip;
    Point previousOrigin;
    Rectangle sourceArea;
    Rectangle sourceClient, sourceWindow;
    bool frame, roundedSource;
    static int MapEdge(int relative, int extent, int pixels)
    {
        return (int)Math.Round((double)relative * pixels / extent);
    }
    // Round common edges identically. Never scale the whole source into the
    // remaining strip when the card crosses a viewport or monitor boundary.
    internal static Rectangle Crop(Rectangle dest, Rectangle piece, Size client)
    {
        int l = Math.Min(client.Width - 1, MapEdge(piece.Left - dest.Left, dest.Width, client.Width));
        int t = Math.Min(client.Height - 1, MapEdge(piece.Top - dest.Top, dest.Height, client.Height));
        return Rectangle.FromLTRB(l, t,
            Math.Max(l + 1, MapEdge(piece.Right - dest.Left, dest.Width, client.Width)),
            Math.Max(t + 1, MapEdge(piece.Bottom - dest.Top, dest.Height, client.Height)));
    }
    public static Rectangle ProjectionClip(Rectangle clip, Rectangle surface, Rectangle dest)
    {
        if (clip.Right == surface.Right) clip.Width = dest.Right - clip.Left;
        if (clip.Bottom == surface.Bottom) clip.Height = dest.Bottom - clip.Top;
        return clip;
    }
    bool RoundSource(Record record, Rectangle surface, bool useFrame, CanvasItem item)
    {
        if (record == null || sourceClient.IsEmpty) return false;
        if (!useFrame) surface.Offset(sourceClient.Left - sourceWindow.Left, sourceClient.Top - sourceWindow.Top);
        return CanvasWindow.RoundSource(record, surface, sourceWindow.Size, item);
    }
    public bool PrepareSource(Record record)
    {
        return slot != null && slot.Moving && RoundSource(record, sourceArea, frame, slot);
    }
    public void Draw(IntPtr source, Rectangle dest, Rectangle clip, CanvasItem item, Point offset, bool navigating = false,
                     bool defer = false, Record projection = null)
    {
        Rectangle area;
        var info = Win.Bounds(source);
        bool useFrame = Win.IsIconic(source) || info.Client.Rectangle.Width < 1 || info.Client.Rectangle.Height < 1;
        if (useFrame)
        {
            // The last composed image is available without restoring the minimized app.
            sourceClient = Rectangle.Empty;
            if (pieces.Count == 0) pieces.Add(new Piece(plane.Destination(), source));
            Client = pieces[0].SourceSize();
            area = new Rectangle(Point.Empty, Client);
        }
        else if ((item.Moving || navigating) && slot != null && item.Caption == slot.Caption &&
                 info.Client.Rectangle == sourceClient && info.Window.Rectangle == sourceWindow)
        {
            // A pan needs no DWM frame query while both source bounds agree.
            area = sourceArea;
            useFrame = frame;
        }
        else
        {
            Client = info.Client.Rectangle.Size;
            area = Win.CanvasBounds(source, info, item.Caption);
            // The thumbnail source rectangle is measured from the HWND, including
            // invisible resize margins even when the app draws its own caption.
            useFrame = area != info.Window.Rectangle;
            if (useFrame) area.Offset(-info.Window.Left, -info.Window.Top);
            else area.Location = Point.Empty;
            sourceClient = info.Client.Rectangle;
            sourceWindow = info.Window.Rectangle;
        }
        var check = item.Selection;
        if (!check.IsEmpty)
        {
            check.Offset(offset);
            if (!clip.Contains(check)) check = Rectangle.Empty;
        }
        int last = item.Holes.Length - (item.Selection.IsEmpty ? 1 : 2);
        Rectangle guide = Rectangle.Empty;
        if (item.Waypoint != null && check.IsEmpty == item.Selection.IsEmpty)
        {
            guide = item.Holes[last];
            guide.Offset(offset);
            if (!clip.Contains(guide)) guide = Rectangle.Empty;
        }
        var controls = item.Strip;
        if (!controls.IsEmpty)
        {
            controls.Offset(offset);
            if (!clip.Contains(controls) || check.IsEmpty != item.Selection.IsEmpty ||
                guide.IsEmpty != (item.Waypoint == null)) controls = Rectangle.Empty;
        }
        // Keep the source crop stable at the right and bottom viewport edges.
        if (item.Moving) clip = ProjectionClip(clip, plane.Bounds, dest);
        var origin = new Point(plane.Bounds.X - offset.X, plane.Bounds.Y - offset.Y);
        var localClip = new Rectangle(clip.X - plane.Bounds.X, clip.Y - plane.Bounds.Y, clip.Width, clip.Height);
        bool rounded = RoundSource(projection, area, useFrame, item);
        if (slot != null && item.Minimap == slot.Minimap && useFrame == frame && area == sourceArea && rounded == roundedSource)
        {
            int dx = item.Rect.X - slot.Rect.X, dy = item.Rect.Y - slot.Rect.Y;
            int px = dx + previousOrigin.X - origin.X, py = dy + previousOrigin.Y - origin.Y;
            var moved = previousClip;
            moved.Offset(px, py);
            if (localClip == moved && HasMark == !check.IsEmpty && HasLabel == !guide.IsEmpty && HasStrip == !controls.IsEmpty &&
                slot.SameShape(item, dx, dy, compareClip: false))
            {
                // A pan reuses the whole set of rounded bands and source crops.
                if (px != 0 || py != 0)
                {
                    for (int i = 0; i < visible; i++) pieces[i].Translate(px, py);
                    if (mark != null) mark.Translate(px, py);
                    if (label != null) label.Translate(px, py);
                    if (strip != null) strip.Translate(px, py);
                    prepared = Math.Max(prepared, visible);
                }
                var content = Content;
                content.Offset(dx, dy);
                Content = content;
                slot = item;
                previousClip = localClip;
                previousOrigin = origin;
                if (!defer) Commit();
                return;
            }
        }
        sourceArea = area;
        frame = useFrame;
        roundedSource = rounded;
        dest = FitSource(dest, sourceArea.Size);
        Content = new Rectangle(dest.Left - offset.X, dest.Top - offset.Y, dest.Width, dest.Height);
        clip.Intersect(dest);
        int used = 0;
        if (clip.Width > 0 && clip.Height > 0)
        {
            // Let the map's moving viewport remain visible beneath real thumbnails.
            byte opacity = item.Dimmed ? (byte)115 : item.Minimap ? (byte)193 : (byte)255;
            int overlays = (check.IsEmpty ? 0 : 1) + (guide.IsEmpty ? 0 : 1) + (controls.IsEmpty ? 0 : 1);
            var bands = CanvasWindow.Pieces(dest, clip, item, offset, roundedSource, overlays);
            if (overlays != 0 && bands.Length != 0)
            {
                // DWM stacks in registration order. Reserve body pieces first.
                if (bands.Length > pieces.Count)
                {
                    DropMark();
                    DropLabel();
                    DropStrip();
                    while (pieces.Count < bands.Length) pieces.Add(new Piece(plane.Destination(), source));
                }
                if (!check.IsEmpty && mark == null) mark = plane.CreateMark();
                if (!controls.IsEmpty && strip == null) strip = plane.CreateMark(true);
                if ((!check.IsEmpty && mark == null) || (!controls.IsEmpty && strip == null) || !PlaceLabel(guide, item))
                {
                    DropLabel();
                    DropMark();
                    DropStrip();
                    bands = CanvasWindow.Pieces(dest, clip, item, offset, roundedSource);
                }
                else if (!check.IsEmpty)
                {
                    check.Offset(-plane.Bounds.X, -plane.Bounds.Y);
                    mark.Position(check, new Rectangle(0, 0, CanvasGlyph.Side, CanvasGlyph.Side), true, 255);
                }
                if (!controls.IsEmpty && strip != null)
                {
                    controls.Offset(-plane.Bounds.X, -plane.Bounds.Y);
                    strip.Position(controls, new Rectangle(Point.Empty, CaptionGlass.StripSize), true, 223);
                }
            }
            int body = BodyBand(bands);
            if (body >= 0) Place(source, dest, bands[body], used++, opacity);
            for (int i = 0; i < bands.Length; i++)
                if (i != body) Place(source, dest, bands[i], used++, opacity);
        }
        if (used == 0 || check.IsEmpty) DropMark();
        if (used == 0 || guide.IsEmpty) DropLabel();
        if (used == 0 || controls.IsEmpty) DropStrip();
        for (int i = used; i < visible; i++) pieces[i].Hide();
        prepared = Math.Max(used, visible);
        visible = used;
        slot = item;
        previousClip = localClip;
        previousOrigin = origin;
        if (!defer) Commit();
    }
    // A radius change can add or remove several corner bands. Keep the
    // largest visible area on the same DWM thumbnail throughout the zoom.
    internal static int BodyBand(Rectangle[] bands)
    {
        long largest = 0;
        int body = -1;
        for (int i = 0; i < bands.Length; i++)
        {
            long size = (long)bands[i].Width * bands[i].Height;
            if (size > largest) { largest = size; body = i; }
        }
        return body;
    }
    internal static Rectangle FitSource(Rectangle dest, Size source)
    {
        // Each projected span has two independently rounded edges. A one-pixel
        // height difference must not move a wide window several pixels sideways.
        long error = (long)dest.Width * source.Height - (long)dest.Height * source.Width;
        if (Math.Abs(error) <= source.Width + source.Height) return dest;
        double scale = Math.Min((double)dest.Width / source.Width, (double)dest.Height / source.Height);
        int width = Math.Max(1, (int)Math.Round(source.Width * scale));
        int height = Math.Max(1, (int)Math.Round(source.Height * scale));
        if (dest.Width - width <= 2 && dest.Height - height <= 2) return dest;
        return new Rectangle(dest.X + (dest.Width - width) / 2, dest.Y + (dest.Height - height) / 2, width, height);
    }
    public void Commit(bool bodyOnly = false)
    {
        if (prepared == 0) return;
        pieces[0].Commit();
        if (bodyOnly) return;
        if (mark != null) mark.Commit();
        if (label != null) label.Commit();
        if (strip != null) strip.Commit();
        for (int i = 1; i < prepared; i++) pieces[i].Commit();
        prepared = 0;
        Trim(visible + 12);
    }
    public void Suspend()
    {
        DropMark();
        DropLabel();
        DropStrip();
        for (int i = 0; i < visible; i++) pieces[i].Hide();
        prepared = visible;
        visible = 0;
        slot = null;
        Commit();
    }
    void Place(IntPtr source, Rectangle dest, Rectangle piece, int index, byte opacity)
    {
        if (index == pieces.Count) pieces.Add(new Piece(plane.Destination(), source));
        var area = Crop(dest, piece, sourceArea.Size);
        area.Offset(sourceArea.Location);
        piece.Offset(-plane.Bounds.X, -plane.Bounds.Y);
        pieces[index].Position(piece, area, frame, opacity);
    }
    void Trim(int count)
    {
        while (pieces.Count > count)
        {
            int last = pieces.Count - 1;
            pieces[last].Dispose();
            pieces.RemoveAt(last);
        }
    }
    public void Dispose() { DropLabel(); DropMark(); DropStrip(); Trim(0); }
}
