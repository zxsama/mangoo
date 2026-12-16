using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

sealed class PanFrame
{
    public Point Delta;
    public Rectangle[] Areas, Blockers;
    public int[] BlockerRadii;
    public Rectangle Viewport, Marquee;
    public int Stroke;
    public double Factor;
    public bool MarkerOnly;
}

// Chromium and DWM can finish different poses on the same refresh. During a
// gesture, move the already painted widget pixels with the document HWNDs.
// Only the host client is sampled, once, and nothing leaves the helper.
sealed class WidgetPlane : NativeWindow, IDisposable
{
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr value);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr display, IntPtr point,
        ref Size extent, IntPtr dc, ref Point source, uint key, IntPtr blend, uint flags);
    readonly Size extent;
    readonly Color ink;
    Rectangle placed;
    public Size PlacedSize { get { return placed.Size; } }
    public readonly Rectangle[] Areas;
    Rectangle crop;
    Rectangle[] holes;
    int[] radii;
    int stroke;

    static Bitmap PaintClient(IntPtr host, Rectangle[] areas)
    {
        Box bounds;
        if (!Win.GetClientRect(host, out bounds) || !Win.IsWindowVisible(host) || Win.IsIconic(host) ||
            Win.CaptureRestricted(host) || Win.IsHungAppWindow(host) ||
            (long)bounds.Right * bounds.Bottom > 16000000 || areas.Any(r => !bounds.Rectangle.Contains(r))) return null;
        Bitmap surface = null;
        try
        {
            surface = new Bitmap(bounds.Right, bounds.Bottom, PixelFormat.Format32bppRgb);
            using (var graphics = Graphics.FromImage(surface))
            {
                var dc = graphics.GetHdc();
                try { if (!PrintWindow(host, dc, 3)) return null; }
                finally { graphics.ReleaseHdc(dc); }
            }
            // A successful print can still be blank on a protected or lost surface.
            foreach (var area in areas)
            {
                var color = surface.GetPixel(area.X, area.Y);
                for (int i = 1; i < 10; i++)
                {
                    if (surface.GetPixel(area.X + area.Width*i/10, area.Y + area.Height*i/10) == color) continue;
                    var result = surface;
                    surface = null;
                    return result;
                }
            }
            return null;
        }
        catch (ExternalException) { return null; }
        catch (OutOfMemoryException) { return null; }
        catch (ArgumentException) { return null; }
        finally { if (surface != null) surface.Dispose(); }
    }
    // A timed-out paint can still be waiting on the host. Do not queue
    // another full client bitmap behind it when the next drag starts.
    static int painting;
    public static async Task<Bitmap> Prepare(IntPtr host, Rectangle[] areas)
    {
        if (Interlocked.CompareExchange(ref painting, 1, 0) != 0) return null;
        var paint = Task.Run(() => {
            try { return PaintClient(host, areas); }
            finally { Interlocked.Exchange(ref painting, 0); }
        });
        if (await Task.WhenAny(paint, Task.Delay(105)) == paint) return await paint;
        Discard(paint);
        return null;
    }
    static async void Discard(Task<Bitmap> paint)
    {
        using (await paint) {}
    }
    bool Upload(Bitmap image)
    {
        var dc = CreateCompatibleDC(IntPtr.Zero);
        if (dc == IntPtr.Zero) return false;
        try
        {
            var pixels = image.GetHbitmap();
            var old = SelectObject(dc, pixels);
            try
            {
                var source = Point.Empty;
                var size = image.Size;
                return old != IntPtr.Zero && UpdateLayeredWindow(Handle, IntPtr.Zero, IntPtr.Zero, ref size,
                    dc, ref source, 0, IntPtr.Zero, 4);
            }
            finally { SelectObject(dc, old); DeleteObject(pixels); }
        }
        finally { DeleteDC(dc); }
    }
    public WidgetPlane(IntPtr owner, Rectangle[] areas, Bitmap bitmap, Color color)
    {
        Areas = areas;
        ink = color;
        extent = bitmap == null ? Size.Empty : bitmap.Size;
        CreateHandle(new CreateParams {
            Parent = owner, Style = unchecked((int)0x80000000), ExStyle = 0x080800a0,
            Width = bitmap == null ? 1 : bitmap.Width, Height = bitmap == null ? 1 : bitmap.Height
        });
        try
        {
            if (bitmap != null && !Upload(bitmap))
                throw new InvalidOperationException("widget-plane-unavailable");
        }
        catch { DestroyHandle(); throw; }
        int off = 1;
        DwmSetWindowAttribute(Handle, 3, ref off, 4);
    }
    readonly Dictionary<IntPtr,List<CanvasMirror.Piece>> scaled = new Dictionary<IntPtr,List<CanvasMirror.Piece>>();
    public void Project(PanFrame pan, Point origin, Rectangle allowed, CanvasPlane plane)
    {
        if (scaled.Count == 0)
        {
            // Only the cropped thumbnails may be visible, never the host bitmap.
            if (!CanvasWindow.CloakOverlay(Handle, true) ||
                !Win.SetWindowPos(Handle, IntPtr.Zero, origin.X, origin.Y, extent.Width, extent.Height, 0x0254))
                throw new InvalidOperationException("widget-plane-unavailable");
        }
        var destination = plane.Destination();
        List<CanvasMirror.Piece> pieces;
        if (!scaled.TryGetValue(destination, out pieces)) scaled.Add(destination, pieces = new List<CanvasMirror.Piece>());
        var current = new CanvasItem { Holes = pan.Blockers, HoleRadii = pan.BlockerRadii };
        var region = Rectangle.Intersect(allowed, plane.Bounds);
        int count = 0;
        int left = origin.X + pan.Delta.X, top = origin.Y + pan.Delta.Y;
        foreach (var area in Areas)
        {
            // Adjacent fragments must share exactly the same rounded pixel edge.
            var dest = Rectangle.FromLTRB(left + (int)Math.Round(area.Left * pan.Factor), top + (int)Math.Round(area.Top * pan.Factor),
                left + (int)Math.Round(area.Right * pan.Factor), top + (int)Math.Round(area.Bottom * pan.Factor));
            var clip = Rectangle.Intersect(region, dest);
            if (clip.Width < 1 || clip.Height < 1) continue;
            foreach (var cell in CanvasWindow.Pieces(dest, clip, current, origin))
            {
                if (count >= 128) throw new InvalidOperationException("widget-plane-fragmented");
                if (pieces.Count <= count) pieces.Add(new CanvasMirror.Piece(destination, Handle));
                var crop = CanvasMirror.Crop(dest, cell, area.Size);
                crop.Offset(area.Location);
                var local = cell;
                local.Offset(-plane.Bounds.X, -plane.Bounds.Y);
                pieces[count].Position(local, crop, true, 255);
                pieces[count++].Commit();
            }
        }
        while (count < pieces.Count)
        {
            pieces[count].Hide();
            pieces[count++].Commit();
        }
    }
    public void Place(PanFrame pan, Point origin, Rectangle allowed, CanvasMoves moves, WidgetPlane previous = null)
    {
        var position = Areas == null ? pan.Viewport : new Rectangle(pan.Delta, extent);
        position.Offset(origin);
        Rectangle view = Rectangle.Intersect(position, allowed);
        view.Offset(-position.X, -position.Y);
        if (Areas != null && Areas.All(view.Contains)) view = new Rectangle(Point.Empty, extent);
        if (Areas == null && placed.Size != position.Size)
        {
            // Paint the entire new outline before it is shown. A WM_ERASEBKGND
            // after a resize only covers the previous extent for one refresh.
            using (var image = new Bitmap(position.Width, position.Height, PixelFormat.Format32bppRgb))
            {
                using (var graphics = Graphics.FromImage(image)) graphics.Clear(ink);
                if (!Upload(image)) throw new InvalidOperationException("widget-plane-unavailable");
            }
        }
        Rectangle[] blocked = null;
        if (Areas != null)
        {
            blocked = new Rectangle[pan.Blockers.Length];
            for (int i = 0; i < blocked.Length; i++)
            {
                var cut = pan.Blockers[i];
                cut.Offset(-pan.Delta.X, -pan.Delta.Y);
                if (Areas.Any(a => a.IntersectsWith(cut))) blocked[i] = cut;
            }
        }
        if (placed.Size != position.Size || view != crop || stroke != pan.Stroke ||
            (blocked != null && (!blocked.SequenceEqual(holes) || !pan.BlockerRadii.SequenceEqual(radii))))
        {
            CanvasWindow.ClipWidgets(Handle, Areas, blocked, pan.BlockerRadii, view, position.Size, pan.Stroke);
            holes = blocked;
            radii = pan.BlockerRadii;
            crop = view;
            stroke = pan.Stroke;
        }
        if (previous != null) moves.ReplacePlane(previous.Handle, Handle, position);
        else if (placed.IsEmpty)
        {
            if (!Win.SetWindowPos(Handle, IntPtr.Zero, position.X, position.Y, position.Width, position.Height, 0x0254))
                throw new InvalidOperationException("widget-plane-unavailable");
        }
        else if (placed != position) moves.Add(Handle, position, placed.Size != position.Size);
        placed = position;
    }
    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x0084) { m.Result = new IntPtr(-1); return; }
        if (m.Msg == 0x0021) { m.Result = new IntPtr(3); return; }
        base.WndProc(ref m);
    }
    public void Dispose()
    {
        foreach (var list in scaled.Values) foreach (var piece in list) piece.Dispose();
        if (Handle != IntPtr.Zero) DestroyHandle();
    }
}

partial class Workspace
{
    WidgetPlane widgets, mapMarker, spareMarker;
    WidgetPlane[] selectionEdges;
    PanFrame widgetFrame;
    bool ProjectingWidgets { get { return widgets != null && widgetFrame.Factor > 0; } }

    void ClearMarker()
    {
        if (mapMarker != null) mapMarker.Dispose();
        if (spareMarker != null) spareMarker.Dispose();
        mapMarker = spareMarker = null;
    }
    void ClearSelectionEdges()
    {
        if (selectionEdges == null) return;
        foreach (var edge in selectionEdges) if (edge != null) edge.Dispose();
        selectionEdges = null;
    }
    Color MarkerColor()
    {
        var color = (captionTheme ?? PickerTheme.FromRequest(new Dictionary<string, object>())).Accent;
        return Color.FromArgb(color.R, color.G, color.B);
    }
    // Move four narrow, input-transparent strips. A pointer sample must
    // never change the window region or backdrop of every crossed document.
    void PlaceSelectionEdges(Point origin, Rectangle allowed, CanvasMoves moves)
    {
        var r = widgetFrame.Marquee;
        if (r.IsEmpty) { ClearSelectionEdges(); return; }
        if (selectionEdges == null) selectionEdges = new WidgetPlane[4];
        int w = Math.Min(Math.Min(r.Width, r.Height), Math.Max(1, (widgetFrame.Stroke + 1) / 2));
        var part = new PanFrame { Stroke = w };
        for (int i = 0; i < 4; i++)
        {
            if (selectionEdges[i] == null) selectionEdges[i] = new WidgetPlane(Host, null, null, MarkerColor());
            part.Viewport = i < 2 ? new Rectangle(r.Left, i == 0 ? r.Top : r.Bottom - w, r.Width, w)
                                  : new Rectangle(i == 2 ? r.Left : r.Right - w, r.Top, w, r.Height);
            selectionEdges[i].Place(part, origin, allowed, moves);
        }
    }
    void EndPan()
    {
        if (widgets != null) widgets.Dispose();
        widgets = null;
        ClearMarker();
        ClearSelectionEdges();
        widgetFrame = null;
    }
    void PanWidgets(PanFrame frame, Bitmap pixels)
    {
        if (frame == null) { EndPan(); return; }
        if (frame.MarkerOnly || frame.Areas != null)
        {
            if (widgets != null) widgets.Dispose();
            widgets = null;
        }
        if (pixels != null)
        {
            try { widgets = new WidgetPlane(Host, frame.Areas, pixels, Color.Empty); }
            catch (ExternalException) {}
            catch (InvalidOperationException) {}
            catch (OutOfMemoryException) {}
            finally { pixels.Dispose(); }
        }
        widgetFrame = frame;
    }
    void PositionWidgets(Point origin, Rectangle allowed, CanvasMoves moves)
    {
        if (widgetFrame == null) return;
        try
        {
            if (widgets != null)
            {
                if (widgetFrame.Factor > 0) widgets.Project(widgetFrame, origin, allowed, plane);
                else widgets.Place(widgetFrame, origin, allowed, moves);
            }
            PlaceSelectionEdges(origin, allowed, moves);
            if (widgetFrame.Viewport.IsEmpty) { ClearMarker(); return; }
            WidgetPlane previous = null;
            if (mapMarker != null && mapMarker.PlacedSize != widgetFrame.Viewport.Size)
            {
                previous = mapMarker;
                mapMarker = spareMarker;
                spareMarker = previous;
            }
            if (mapMarker == null) mapMarker = new WidgetPlane(Host, null, null, MarkerColor());
            mapMarker.Place(widgetFrame, origin, allowed, moves, previous);
        }
        catch (ExternalException) { EndPan(); }
        catch (OutOfMemoryException) { EndPan(); }
        catch (InvalidOperationException) { EndPan(); }
    }
}
