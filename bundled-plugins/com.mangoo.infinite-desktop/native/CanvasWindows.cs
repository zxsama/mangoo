using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;

// Keep the application's original top-level HWND, focus, DPI context and OLE
// target. Only the visible part of its client area belongs to the canvas.
class CanvasOriginal
{
    public int TaskbarStyle;
    public string Region;
    public int RegionWidth, RegionHeight;
    public Box SourceHome;
    public int LayerStyle;
    public uint LayerKey, LayerFlags;
    public byte LayerAlpha;
}

class CanvasItem
{
    public string Id, Waypoint;
    public bool Mirror, Maximized, ZoomPreview, Caption, Moving, Oversized, Minimap, Dimmed;
    public Rectangle Rect, Clip, Controls, Selection, Strip;
    public int Radius, Outline;
    public Size Content;
    public Rectangle[] Holes;
    public int[] HoleRadii;
    int Cutouts { get { return Holes.Length - (Selection.IsEmpty ? 0 : 1) - (Waypoint == null ? 0 : 1); } }
    public bool HitDocument(Point point)
    {
        if (!Clip.Contains(point) || Controls.Contains(point)) return false;
        // The document owns its validated navigation label and selection mark.
        for (int i = 0; i < Cutouts; ++i) if (Holes[i].Contains(point)) return false;
        return true;
    }
    public CanvasItem Projected(bool preview)
    {
        var copy = (CanvasItem)MemberwiseClone();
        copy.Moving = copy.Mirror = true;
        copy.ZoomPreview = preview;
        return copy;
    }
    public CanvasItem Fitted(Rectangle content)
    {
        if (Rect == content) return this;
        var result = (CanvasItem)MemberwiseClone();
        result.Rect = content;
        double sx = (double)content.Width / Rect.Width, sy = (double)content.Height / Rect.Height;
        result.Controls = new Rectangle(content.Left + (int)Math.Round((Controls.Left - Rect.Left) * sx),
            content.Top + (int)Math.Round((Controls.Top - Rect.Top) * sy),
            Math.Max(1, (int)Math.Round(Controls.Width * sx)), Math.Max(1, (int)Math.Round(Controls.Height * sy)));
        return result;
    }
    public bool SameSurface(CanvasItem next)
    {
        return Rect == next.Rect && Clip == next.Clip && Content == next.Content &&
            Maximized == next.Maximized && Caption == next.Caption;
    }
    public bool NeedsCutoutSwap(CanvasItem next, bool roundedSource)
    {
        if ((!Mirror && !next.Mirror) || !SameSurface(next)) return false;
        // Restoring the input region splits one rounded source into a body
        // and corner bands. Finish all bands before the full image leaves.
        if (roundedSource && Mirror && !next.Mirror && next.Radius > 0) return true;
        // A projected name or check sits on top of the same body. It does
        // not need a new set of thumbnails for the whole desktop.
        if (Mirror && next.Mirror && Radius == next.Radius && Dimmed == next.Dimmed && Controls == next.Controls &&
            Cutouts == next.Cutouts)
        {
            for (int i = 0; i < Cutouts; i++)
                if (Holes[i] != next.Holes[i] || HoleRadii[i] != next.HoleRadii[i]) return true;
            return false;
        }
        return (Holes.Length != 0 || next.Holes.Length != 0) && !SameShape(next, 0, 0);
    }
    public bool SameShape(CanvasItem next, int dx, int dy, bool compareClip = true)
    {
        if (Maximized != next.Maximized || Caption != next.Caption || Radius != next.Radius || Dimmed != next.Dimmed ||
            Waypoint != next.Waypoint || Strip.IsEmpty != next.Strip.IsEmpty || Holes.Length != next.Holes.Length) return false;
        if (Controls.IsEmpty ? !next.Controls.IsEmpty : !Translated(Controls, next.Controls, dx, dy)) return false;
        if (!Translated(Rect, next.Rect, dx, dy) || (compareClip && !Translated(Clip, next.Clip, dx, dy))) return false;
        for (int i = 0; i < Holes.Length; i++)
            if (HoleRadii[i] != next.HoleRadii[i] || !Translated(Holes[i], next.Holes[i], dx, dy)) return false;
        return true;
    }
    public bool SameProjection(CanvasItem next, int dx, int dy, bool compareClip = true)
    {
        return Id == next.Id && Outline == next.Outline && Selection.IsEmpty == next.Selection.IsEmpty &&
            Mirror == next.Mirror && Moving == next.Moving && ZoomPreview == next.ZoomPreview &&
            Content == next.Content && Minimap == next.Minimap && Oversized == next.Oversized &&
            SameShape(next, dx, dy, compareClip);
    }
    static bool Translated(Rectangle a, Rectangle b, int dx, int dy)
    {
        a.Offset(dx, dy);
        return a == b;
    }
}

sealed class ForegroundHandoff
{
    long missingSince = -1;
    public bool KeepShown(bool canRetain, IntPtr foreground, long now)
    {
        if (!canRetain || foreground != IntPtr.Zero)
        {
            missingSince = -1;
            return false;
        }
        if (missingSince < 0) missingSince = now;
        return now - missingSince < 120;
    }
}

static class CanvasWindow
{
    const int ExStyle = -20, Tool = 0x80, App = 0x40000, Layered = 0x80000, Transparent = 0x20;
    const int Mask = Layered | Transparent;
    [DllImport("user32.dll")]
    public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte opacity, uint flags);
    [DllImport("user32.dll")]
    static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte opacity, out uint flags);
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int Style(IntPtr h, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongW", SetLastError=true)] static extern int SetStyle(IntPtr h, int index, int style);
    [DllImport("user32.dll")] static extern int GetWindowRgn(IntPtr window, IntPtr region);
    [DllImport("user32.dll")] static extern int GetWindowRgnBox(IntPtr window, out Box box);
    [DllImport("gdi32.dll")] static extern int GetRgnBox(IntPtr region, out Box box);
    [DllImport("user32.dll")] static extern int SetWindowRgn(IntPtr window, IntPtr region, bool redraw);
    [DllImport("user32.dll")] static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);
    [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("gdi32.dll", EntryPoint = "ExtCreateRegion")] static extern IntPtr FromRows(IntPtr transform, uint count, int[] data);
    [DllImport("gdi32.dll")] static extern uint GetRegionData(IntPtr region, uint count, [Out] byte[] data);
    [DllImport("gdi32.dll")] static extern IntPtr ExtCreateRegion(IntPtr transform, uint count, byte[] data);
    [DllImport("gdi32.dll")] static extern int CombineRgn(IntPtr dest, IntPtr first, IntPtr second, int mode);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr handle);
    static IntPtr Region(Rectangle r) { return CreateRectRgn(r.Left, r.Top, r.Right, r.Bottom); }
    [ThreadStatic] static int[] cornerRows;
    static IntPtr Round(Rectangle r, int radius)
    {
        // USER32 regions are binary. Sample pixel centres symmetrically so
        // both sides follow the same arc as the underlying CSS surface.
        int rad = Math.Min(Math.Min(r.Width, r.Height) / 2, radius);
        if (rad < 2) return Region(r);
        int length = 8 + 4 * (2 * rad + 1);
        if (cornerRows == null || cornerRows.Length < length) cornerRows = new int[length];
        var data = cornerRows;
        data[0] = 32; data[1] = 1;
        data[4] = r.Left; data[5] = r.Top; data[6] = r.Right; data[7] = r.Bottom;
        int end = 8;
        for (int i = 0; i <= rad * 2; i++)
        {
            int y = i <= rad ? r.Top + i : r.Bottom - (rad * 2 + 1 - i);
            int bottom = i == rad ? r.Bottom - rad : y + 1;
            if (bottom <= y) continue;
            double dy = Math.Max(0, Math.Abs(i - rad) - .5);
            int inset = (int)Math.Round(rad - Math.Sqrt((double)rad * rad - dy * dy));
            if (end > 8 && data[end - 4] == r.Left + inset) data[end - 1] = bottom;
            else
            {
                data[end++] = r.Left + inset; data[end++] = y;
                data[end++] = r.Right - inset; data[end++] = bottom;
            }
        }
        data[2] = (end - 8) / 4;
        data[3] = (end - 8) * 4;
        return FromRows(IntPtr.Zero, (uint)(end * 4), data);
    }
    public static void RoundGlyph(IntPtr handle, Size size, int radius)
    {
        var region = Round(new Rectangle(Point.Empty, size), radius);
        if (region == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        Transfer(handle, region);
    }
    public static void ClipLabels(IntPtr handle, IEnumerable<CanvasLabel> labels)
    {
        var region = Region(Rectangle.Empty);
        if (region == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        try { foreach (var label in labels) Combine(region, Round(label.Bounds, label.Radius), 2); }
        catch { DeleteObject(region); throw; }
        Transfer(handle, region);
    }
    public static void ClipWidgets(IntPtr handle, Rectangle[] areas, Rectangle[] holes, int[] radii, Rectangle crop, Size size, int stroke)
    {
        var bounds = new Rectangle(Point.Empty, size);
        var visible = areas == null ? Round(bounds, stroke) : Region(Rectangle.Empty);
        if (visible == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        try
        {
            if (areas != null)
            {
                foreach (var area in areas) Combine(visible, Region(area), 2);
                for (int i = 0; i < holes.Length; i++)
                    if (!holes[i].IsEmpty) Combine(visible, Round(holes[i], radii[i]), 4);
            }
            else if (bounds.Width > stroke*2 && bounds.Height > stroke*2)
                Combine(visible, Region(Rectangle.Inflate(bounds, -stroke, -stroke)), 4);
            Combine(visible, Region(crop), 1);
        }
        catch { DeleteObject(visible); throw; }
        Transfer(handle, visible);
    }
    public static void ClipOverlay(IntPtr handle, CanvasItem item, Rectangle clip)
    {
        var area = item.Controls;
        var offset = new Point(-area.X - clip.X, -area.Y - clip.Y);
        var bounds = item.Rect;
        bounds.Offset(offset);
        var visible = Shape(bounds, new Rectangle(Point.Empty, clip.Size), item, offset);
        try
        {
            Combine(visible, ControlRegion(area, offset), 1);
        }
        catch { DeleteObject(visible); throw; }
        Transfer(handle, visible);
    }
    static IntPtr ControlRegion(Rectangle area, Point offset)
    {
        area.Offset(offset);
        return Round(area, Math.Max(3, (int)Math.Round(area.Height * .34)));
    }
    static IntPtr Shape(Rectangle surface, Rectangle clip, CanvasItem item, Point offset, bool roundedSource = false,
                        int overlays = 0, int holeRadiusLimit = Int32.MaxValue)
    {
        // Round the whole card before clipping. The viewport edge is a cut, not a new corner.
        var visible = Round(surface, roundedSource ? 0 : item.Radius);
        if (visible == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        try
        {
            if (!clip.Contains(surface)) Combine(visible, Region(clip), 1);
            int count = item.Holes.Length - overlays;
            for (int i = 0; i < count; i++)
            {
                var cut = item.Holes[i];
                cut.Offset(offset);
                Combine(visible, Round(cut, Math.Min(item.HoleRadii[i], holeRadiusLimit)), 4);
            }
            return visible;
        }
        catch { DeleteObject(visible); throw; }
    }
    public static void AddOutline(IntPtr region, CanvasItem item, Rectangle surface, Rectangle clip, Point offset)
    {
        int padding = item.Outline;
        var edge = Round(Rectangle.Inflate(surface, padding, padding), item.Radius + padding);
        if (edge == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        try
        {
            Combine(edge, Region(clip), 1);
            Combine(edge, Round(surface, item.Radius), 4);
            for (int i = 0; i < item.Holes.Length; ++i)
            {
                var hole = item.Holes[i];
                hole.Offset(offset);
                if (!surface.Contains(hole)) Combine(edge, Round(hole, item.HoleRadii[i]), 4);
            }
            if (CombineRgn(region, region, edge, 2) == 0) throw new InvalidOperationException("window-region-unavailable");
        }
        finally { DeleteObject(edge); }
    }
    // DWM thumbnails ignore destination window regions. Use the very same
    // region as the live HWND and feed its visible bands to the compositor.
    public static Rectangle[] Pieces(Rectangle surface, Rectangle clip, CanvasItem item, Point offset,
                                     bool roundedSource = false, int overlays = 0)
    {
        if ((roundedSource || item.Radius == 0) && item.Holes.Length == overlays) return new[] { clip };
        var region = Shape(surface, clip, item, offset, roundedSource, overlays);
        try
        {
            const int limit = 32 + 256 * 16;
            uint bytes = GetRegionData(region, 0, null);
            // Keep the document's own outline intact. On a crowded canvas
            // simplify only the cutouts before exhausting the thumbnail budget.
            for (int radius = 3; bytes > limit && radius >= 0; radius -= 3)
            {
                var simpler = Shape(surface, clip, item, offset, roundedSource, overlays, radius);
                DeleteObject(region);
                region = simpler;
                bytes = GetRegionData(region, 0, null);
            }
            if (bytes < 32 || bytes > limit) throw new InvalidOperationException("mirror-too-fragmented");
            var data = new byte[bytes];
            if (GetRegionData(region, bytes, data) != bytes) throw new InvalidOperationException("window-region-unavailable");
            var result = new Rectangle[BitConverter.ToInt32(data, 8)];
            for (int i = 0; i < result.Length; i++)
            {
                int pos = 32 + i * 16;
                result[i] = Rectangle.FromLTRB(BitConverter.ToInt32(data, pos), BitConverter.ToInt32(data, pos + 4),
                    BitConverter.ToInt32(data, pos + 8), BitConverter.ToInt32(data, pos + 12));
            }
            return result;
        }
        finally { DeleteObject(region); }
    }
    static IntPtr OriginalRegion(string original)
    {
        if (original == null) return IntPtr.Zero;
        var data = Convert.FromBase64String(original);
        var region = ExtCreateRegion(IntPtr.Zero, (uint)data.Length, data);
        if (region == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        return region;
    }
    public static CanvasOriginal Snapshot(IntPtr h)
    {
        int style = Style(h, ExStyle);
        var original = new CanvasOriginal { TaskbarStyle = style & (App | Tool), LayerStyle = style & Mask };
        if ((style & Layered) != 0)
            GetLayeredWindowAttributes(h, out original.LayerKey, out original.LayerAlpha, out original.LayerFlags);
        // An iconic HWND has a temporary 160 x 28 shape. Applying it to a
        // restored browser leaves only a tiny strip of its client visible.
        if (Win.IsIconic(h)) return original;
        Box raw;
        if (!Win.GetWindowRect(h, out raw)) throw new InvalidOperationException("window-region-unavailable");
        if (!Win.IsZoomed(h)) original.SourceHome = raw;
        original.RegionWidth = raw.Rectangle.Width;
        original.RegionHeight = raw.Rectangle.Height;
        var region = Region(Rectangle.Empty);
        if (region == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        try
        {
            if (GetWindowRgn(h, region) > 1)
            {
                uint size = GetRegionData(region, 0, null);
                if (size == 0 || size > 65536) throw new InvalidOperationException("window-region-unavailable");
                var data = new byte[size];
                if (GetRegionData(region, size, data) != size) throw new InvalidOperationException("window-region-unavailable");
                original.Region = Convert.ToBase64String(data);
            }
            return original;
        }
        finally { DeleteObject(region); }
    }
    public static void Taskbar(IntPtr h, int bits)
    {
        int style = Style(h, ExStyle);
        if ((style & (App | Tool)) == bits) return;
        SetStyle(h, ExStyle, (style & ~(App | Tool)) | bits);
        if ((Style(h, ExStyle) & (App | Tool)) != bits) throw new InvalidOperationException("window-style-unavailable");
    }
    // Applications can rebuild their rounded region in WM_SIZE. A saved
    // region describes just one window size, never the bounds of a new size.
    static bool RegionMatches(Record r, Size size)
    {
        var original = r.Canvas;
        return original.Region != null && original.RegionWidth == size.Width && original.RegionHeight == size.Height;
    }
    static IntPtr SourceRegion(Record r)
    {
        Box raw;
        return r.Canvas.Region != null && Win.GetWindowRect(r.Handle, out raw) && RegionMatches(r, raw.Rectangle.Size)
            ? OriginalRegion(r.Canvas.Region) : IntPtr.Zero;
    }
    // A layered source retains its own shape in a DWM thumbnail. Round it
    // once at native size so the corners and body scale as a single image.
    public static bool RoundSource(Record r, Rectangle surface, Size window, CanvasItem item)
    {
        if (item.Radius <= 0 || surface.Width < 1 || surface.Height < 1 || item.Rect.Width < 1) return false;
        if (r.RoundedSource == surface) return true;
        // At overview scale, a couple of destination bands cost much less
        // than forcing every application to repaint a newly rounded region.
        if (item.Radius <= 2 && r.RoundedSource.IsEmpty) return false;
        if (r.Canvas == null || Win.GetProp(r.Handle, r.Tag + ".Layer") == IntPtr.Zero || !Parked(r)) return false;
        int radius = Math.Max(1, (int)Math.Round((double)item.Radius * surface.Width / item.Rect.Width));
        var region = Round(surface, radius);
        if (region == IntPtr.Zero) return false;
        try
        {
            if (RegionMatches(r, window)) Combine(region, OriginalRegion(r.Canvas.Region), 1);
            // A forced non-client repaint while parked can flash the system
            // caption over client-drawn controls. Hide and Reveal refresh the client.
            if (SetWindowRgn(r.Handle, region, !r.ClientCaption) == 0) return false;
            region = IntPtr.Zero;
            r.RoundedSource = surface;
            return true;
        }
        finally { if (region != IntPtr.Zero) DeleteObject(region); }
    }
    public static void Transfer(IntPtr h, IntPtr region, bool redraw = true)
    {
        // USER32 takes ownership of a successfully assigned region.
        if (SetWindowRgn(h, region, redraw) != 0) return;
        if (region != IntPtr.Zero) DeleteObject(region);
        throw new InvalidOperationException("window-region-unavailable");
    }
    const int SystemBackdropType = 38, CornerPreference = 33, NoBackdrop = 1;
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr h, int attribute, ref int value, int size);
    public static bool CloakOverlay(IntPtr handle, bool hide)
    {
        const int cloak = 13;
        int value = hide ? 1 : 0;
        return DwmSetWindowAttribute(handle, cloak, ref value, 4) == 0;
    }

    // DWM may paint a material outside the hit-test region when an application
    // refuses its requested size. Keep the prior value on the tagged HWND so
    // a recovery helper can undo our change even after the session process exits.
    static bool ClipBackdrop(Record r, bool clipped, int attribute = SystemBackdropType)
    {
        var h = r.Handle;
        string key = r.Tag + (attribute == SystemBackdropType ? ".Backdrop" : ".Corner");
        long saved = Win.GetProp(h, key).ToInt64();
        bool owned = saved >= 2 && saved <= 4;
        if (!clipped && !owned) return true;
        int current;
        if (Win.DwmInt(h, attribute, out current, 4) != 0) return !owned;
        if (owned)
        {
            if (current == NoBackdrop)
            {
                if (clipped) return true;
                int restore = (int)saved;
                if (DwmSetWindowAttribute(h, attribute, ref restore, 4) != 0) return false;
            }
            // Leave a material changed by the application itself untouched.
            Win.RemoveProp(h, key);
            return true;
        }
        if (current < 2 || current > 4 || !Win.SetProp(h, key, new IntPtr(current))) return true;
        int none = NoBackdrop;
        if (DwmSetWindowAttribute(h, attribute, ref none, 4) != 0) Win.RemoveProp(h, key);
        return true;
    }
    // Only suppress the system frame for a completely cropped caption or
    // when Windows has actually discarded a required input region.
    static bool ClipFrame(Record r, bool hidden)
    {
        const int enabled = 1, policy = 2;
        var h = r.Handle;
        string key = r.Tag + ".Frame";
        bool owned = Win.GetProp(h, key) != IntPtr.Zero;
        if (!hidden && !owned) return true;
        int active;
        if (Win.DwmInt(h, enabled, out active, 4) != 0) return !owned;
        if (hidden)
        {
            if (active == 0 || (!owned && !Win.SetProp(h, key, new IntPtr(1)))) return true;
            int disable = 1;
            if (DwmSetWindowAttribute(h, policy, ref disable, 4) != 0 && !owned) Win.RemoveProp(h, key);
            return true;
        }
        if (active == 0)
        {
            int style = 0;
            if (DwmSetWindowAttribute(h, policy, ref style, 4) != 0) return false;
            if (Win.DwmInt(h, enabled, out active, 4) == 0 && active == 0)
            {
                int enable = 2;
                if (DwmSetWindowAttribute(h, policy, ref enable, 4) != 0) return false;
            }
        }
        Win.RemoveProp(h, key);
        return true;
    }
    public static void Restore(Record r)
    {
        r.RoundedSource = Rectangle.Empty;
        try
        {
            ReturnSource(r);
            Box box;
            if (r.Canvas.Region != null || GetWindowRgnBox(r.Handle, out box) != 0)
                Transfer(r.Handle, OriginalRegion(r.Canvas.Region));
            Taskbar(r.Handle, r.Canvas.TaskbarStyle);
        }
        finally { Reveal(r); }
    }
    public static void RestoreBackdrop(Record r)
    {
        bool restored = ClipFrame(r, false);
        restored &= ClipBackdrop(r, false, CornerPreference);
        restored &= ClipBackdrop(r, false);
        if (!restored) throw new InvalidOperationException("window-backdrop-unconfirmed");
    }
    // The property survives a helper crash. The journal contains the original
    // layer bits and opacity before any modification to this instance.
    static void Reveal(Record r)
    {
        var h = r.Handle;
        string key = r.Tag + ".Layer";
        if (Win.GetProp(h, key) == IntPtr.Zero) return;
        var saved = r.Canvas;
        int style = Style(h, ExStyle);
        if ((style & Layered) != 0)
        {
            if ((saved.LayerStyle & Layered) != 0)
            {
                if (!SetLayeredWindowAttributes(h, saved.LayerKey, saved.LayerAlpha, saved.LayerFlags))
                    throw new InvalidOperationException("window-layer-unconfirmed");
            }
            // Removing our temporary layer reveals the original surface.
            // Showing an opaque copy just before removal flashes a stale frame.
        }
        SetStyle(h, ExStyle, (style & ~Mask) | saved.LayerStyle);
        if ((Style(h, ExStyle) & Mask) != saved.LayerStyle) throw new InvalidOperationException("window-layer-unconfirmed");
        Win.RemoveProp(h, key);
        // Removing a temporary layer can reset a restored non-client frame.
        // Validate its hit region once before accepting the system shape.
        r.AllowSystemFrame = false;
        InvalidateClient(h);
    }
    public static void InvalidateClient(IntPtr h)
    {
        // Ask embedded CEF children to paint without clearing the surface.
        RedrawWindow(h, IntPtr.Zero, IntPtr.Zero, 0x0081); // INVALIDATE | ALLCHILDREN
    }
    public static bool Parked(Record r)
    {
        if (r.ParkByPosition) return OutsideDesktop(r);
        uint key, flags;
        byte alpha;
        return (Style(r.Handle, ExStyle) & Mask) == Mask &&
               GetLayeredWindowAttributes(r.Handle, out key, out alpha, out flags) && (flags & 2) != 0 && alpha == 0;
    }
    static bool OutsideDesktop(Record r)
    {
        Box box;
        return Win.GetProp(r.Handle, r.Tag + ".Park") != IntPtr.Zero &&
               Win.IsIconic(r.Handle) == r.IconParked && Win.GetWindowRect(r.Handle, out box) &&
               !SystemInformation.VirtualScreen.IntersectsWith(box.Rectangle);
    }
    public static void ReturnSource(Record r, bool undo = false)
    {
        var key = r.Tag + ".Park";
        if (Win.GetProp(r.Handle, key) == IntPtr.Zero) return;
        var home = r.Canvas.SourceHome.Rectangle;
        if (Win.IsIconic(r.Handle) && r.Original.Show == 1)
        {
            var original = r.Original;
            original.Flags = 1;
            original.Show = 4;
            if (!Win.SetWindowPlacement(r.Handle, ref original)) throw new InvalidOperationException("window-position-unconfirmed");
        }
        else if (!home.IsEmpty && (undo || OutsideDesktop(r)) &&
            !Win.SetWindowPos(r.Handle, IntPtr.Zero, home.X, home.Y, home.Width, home.Height, 0x0214))
            throw new InvalidOperationException("window-position-unconfirmed");
        r.IconParked = false;
        Win.RemoveProp(r.Handle, key);
    }
    // Per-pixel windows and clients that reject WS_EX_LAYERED need their
    // original alpha and region for DWM. An owned palette is a separate
    // top-level surface. Never move its owner or change their stacking order.
    static bool ParkSource(Record r)
    {
        var h = r.Handle;
        if (OutsideDesktop(r)) return true;
        var home = r.Canvas.SourceHome.Rectangle;
        if (home.IsEmpty || Win.IsIconic(h) || Win.IsZoomed(h) || Win.IsHungAppWindow(h)) return false;
        var desktop = SystemInformation.VirtualScreen;
        int margin = ScaledMargin(h, 96);
        int x = desktop.Right + margin;
        if (x + home.Width > 32767) x = desktop.Left - margin - home.Width;
        if (x < -32767 || !Win.SetProp(h, r.Tag + ".Park", new IntPtr(1))) return false;
        // Some per-pixel tool palettes continually snap back to their owner.
        // Keep DWM's last composed frame instead of fighting their position
        // every tick. Leave the owner and the user's dock state untouched.
        var owner = Win.GetWindow(h, 4);
        if (r.ParkByPosition && (r.Canvas.TaskbarStyle & Tool) != 0 && (r.Canvas.LayerStyle & Layered) != 0 &&
            r.Canvas.LayerFlags == 0 && owner != IntPtr.Zero && Win.IsWindowEnabled(owner) && r.Original.Show == 1)
        {
            var icon = r.Original;
            icon.Flags = 1; // WPF_SETMINPOSITION
            icon.Show = 7;  // SW_SHOWMINNOACTIVE
            icon.Min = new Pt { X = x, Y = home.Y };
            r.IconParked = Win.SetWindowPlacement(h, ref icon) && Win.IsIconic(h);
            if (r.IconParked && OutsideDesktop(r)) return true;
            if (r.IconParked) ReturnSource(r, true);
            if (!Win.SetProp(h, r.Tag + ".Park", new IntPtr(1))) return false;
        }
        if (Win.SetWindowPos(h, IntPtr.Zero, x, home.Y, 0, 0, 0x0215) && OutsideDesktop(r))
        {
            r.ParkByPosition = true;
            Transfer(h, SourceRegion(r), false);
            return true;
        }
        ReturnSource(r, true);
        return false;
    }
    static bool SetOpacity(IntPtr h, byte opacity)
    {
        uint key, flags;
        byte current;
        return (GetLayeredWindowAttributes(h, out key, out current, out flags) && flags == 2 && current == opacity) ||
            SetLayeredWindowAttributes(h, 0, opacity, 2);
    }
    public static bool BeginLiveResize(Record r, CanvasItem previous)
    {
        var h = r.Handle;
        if (Win.GetProp(h, r.Tag + ".Layer") == IntPtr.Zero) return true;
        return previous.Holes.Length == 0 && previous.Clip.Contains(previous.Rect) &&
            r.Canvas.LayerStyle == 0 && (Style(h, ExStyle) & Mask) == Layered && SetOpacity(h, 255);
    }
    public static bool ProjectInput(Record r)
    {
        if (r.Canvas.LayerStyle != 0) return false;
        var h = r.Handle;
        string key = r.Tag + ".Layer";
        int style = Style(h, ExStyle);
        bool owned = Win.GetProp(h, key) != IntPtr.Zero;
        if (owned && (style & Mask) == Layered && SetOpacity(h, 1)) return true;
        if (!owned && ((style & Mask) != 0 || !Win.SetProp(h, key, new IntPtr(1)))) return false;
        SetStyle(h, ExStyle, (style | Layered) & ~Transparent);
        return (Style(h, ExStyle) & Mask) == Layered && SetLayeredWindowAttributes(h, 0, 1, 2);
    }
    // Extended system frames can paint over holes even when USER32 routes
    // input correctly. Let the clipped DWM visual supply the pixels. Keep
    // the original hit region, focus and drag target with nonzero opacity.
    public static void PresentLive(Record r, CanvasItem item, CanvasMirror mirror, Rectangle target, Rectangle clip)
    {
        var h = r.Handle;
        bool cut = item.Holes.Length != 0 || !clip.Contains(target);
        // A direct drag needs the HWND and its glass in one placement batch.
        // Keep its existing redirection surface to avoid a blank first paint.
        if (item.Moving && !cut && !r.FrameGuarded && r.Canvas.LayerStyle == 0 && Win.GetProp(h, r.Tag + ".Layer") != IntPtr.Zero &&
            (Style(h, ExStyle) & Mask) == Layered && SetOpacity(h, 255)) return;
        bool project = r.SlowPlacement || r.FrameGuarded || (cut && mirror != null &&
            (Win.GetProp(h, r.Tag + ".Backdrop") != IntPtr.Zero || CaptionCut(item, mirror.CaptionHeight, target, clip)));
        if (mirror != null && project && ProjectInput(r)) return;
        Reveal(r);
    }
    static bool CaptionCut(CanvasItem item, int height, Rectangle target, Rectangle clip)
    {
        if (height <= 0) return false;
        target.Height = height;
        if (!clip.Contains(target)) return true;
        foreach (var hole in item.Holes) if (hole.Top < item.Rect.Top + height) return true;
        return false;
    }
    // Unlike an empty region, an invisible layered source continues painting
    // its full client into DWM. TRANSPARENT also removes the original hit area.
    public static bool Hide(Record r, bool projecting = false, CanvasMirror pending = null)
    {
        var h = r.Handle;
        if (r.ParkByPosition && ParkSource(r)) return true;
        string key = r.Tag + ".Layer";
        bool owned = Win.GetProp(h, key) != IntPtr.Zero;
        if (owned && Parked(r))
        {
            if (!projecting && !r.RoundedSource.IsEmpty)
            {
                Transfer(h, SourceRegion(r), !r.ClientCaption);
                r.RoundedSource = Rectangle.Empty;
            }
            return true;
        }
        r.RoundedSource = Rectangle.Empty;
        int style = Style(h, ExStyle);
        // Never replace a per-pixel UpdateLayeredWindow surface or change
        // transparency an application enabled independently after enrollment.
        bool supported = (r.Canvas.LayerStyle & Layered) != 0
            ? r.Canvas.LayerFlags != 0
            : owned || (style & Layered) == 0;
        if (!r.ParkByPosition && supported && (owned || Win.SetProp(h, key, new IntPtr(1))))
        {
            // Leave the source's taskbar identity intact. Its icon is also a
            // way back to an offscreen, collapsed or zoomed-out document.
            SetStyle(h, ExStyle, style | Mask);
            if (SetLayeredWindowAttributes(h, 0, 0, 2) && Parked(r))
            {
                ClipFrame(r, false);
                ClipBackdrop(r, true);
                // Install the final source shape during handoff to avoid two region changes on the first frame.
                Box box;
                if ((pending == null || !pending.PrepareSource(r)) &&
                    (r.Canvas.Region != null || GetWindowRgnBox(h, out box) != 0))
                    Transfer(h, SourceRegion(r), !r.ClientCaption);
                if (!Win.IsIconic(h)) InvalidateClient(h);
                return true;
            }
            Reveal(r);
        }
        if (!r.ParkByPosition && ParkSource(r)) return true;
        // A window class may forbid layering. Keep it out of both the desktop
        // and the hit-test path, and allow explicit 1:1 native interaction.
        ClipBackdrop(r, true);
        var empty = Region(Rectangle.Empty);
        if (empty == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        Transfer(h, empty);
        return false;
    }
    static void Combine(IntPtr result, IntPtr other, int operation)
    {
        if (other == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        try { if (CombineRgn(result, result, other, operation) == 0) throw new InvalidOperationException("window-region-unavailable"); }
        finally { DeleteObject(other); }
    }
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    public static int ScaledMargin(IntPtr host, int dip)
    {
        return (int)Math.Ceiling(dip * Math.Max(96, GetDpiForWindow(host)) / 96.0);
    }
    public static Rectangle ShadowArea(IntPtr host, Rectangle allowed)
    {
        // Non-client shadows extend beyond the HWND even before its edge
        // reaches the viewport. Reserve space for the entire system shadow.
        int margin = ScaledMargin(host, 64);
        allowed.Inflate(-margin, -margin);
        return allowed;
    }
    // Both projection planes resize the same client. Remember even rejected
    // sizes on that client to avoid fighting an application's minimum size.
    public static void ResizeProjectedClient(Record r, CanvasItem item, bool post = false)
    {
        var content = item.Content;
        if (content.IsEmpty || content == r.ProjectedClientRequest || r.ParkByPosition || !Win.IsWindowEnabled(r.Handle)) return;
        var bounds = Win.Bounds(r.Handle);
        var client = Win.CanvasBounds(r.Handle, bounds, item.Caption);
        int dw = content.Width - client.Width, dh = content.Height - client.Height;
        if ((Math.Abs(dw) > 1 || Math.Abs(dh) > 1) && !Win.IsZoomed(r.Handle) && !Win.FixedSize(bounds))
        {
            var window = bounds.Window.Rectangle;
            const uint flags = 0x0216; // NOMOVE | NOZORDER | NOACTIVATE | NOOWNERZORDER
            if (!Win.SetWindowPos(r.Handle, IntPtr.Zero, 0, 0, window.Width + dw, window.Height + dh,
                                  post ? flags | 0x4000u : flags))
                return;
        }
        r.ProjectedClientRequest = content;
    }
    public static Rectangle Layout(Record r, CanvasItem item, Point offset, Rectangle allowed, Rectangle shadowArea,
                                   CanvasMoves resize = null)
    {
        r.ProjectedClientRequest = Size.Empty;
        var h = r.Handle;
        // Give the visible top-level window its native activation semantics.
        // A Chromium document left as WS_EX_TOOLWINDOW can hand a click to
        // the last active ordinary document in the same browser process.
        Taskbar(h, r.Canvas.TaskbarStyle);
        var bounds = Win.Bounds(h);
        var raw = bounds.Window;
        var client = Win.CanvasBounds(h, bounds, item.Caption);
        var target = item.Rect;
        target.Offset(offset);
        var clip = item.Clip;
        clip.Offset(offset);
        clip.Intersect(allowed);
        if (Win.FixedSize(bounds))
        {
            if (Math.Abs(target.Width - client.Width) > 1 || Math.Abs(target.Height - client.Height) > 1)
                return Rectangle.Empty;
            target.Size = client.Size;
        }
        int x = target.X - (client.Left - raw.Left), y = target.Y - (client.Top - raw.Top);
        int width = target.Width + raw.Rectangle.Width - client.Width;
        int height = target.Height + raw.Rectangle.Height - client.Height;
        var desired = new Rectangle(x, y, width, height);
        if (resize != null)
        {
            // On expansion the old window region would cut the first full
            // frame back to the size of the previous card.
            if (item.Maximized && target.Contains(client) && clip.Contains(target))
                ClipSurface(r, item, desired, target, clip, offset, shadowArea);
            resize.Add(h, desired, true);
            resize.Commit();
        }
        else if (raw.Rectangle != desired && !Win.SetWindowPos(h, IntPtr.Zero, x, y, width, height, 0x0014))
            throw new InvalidOperationException("window-position-unconfirmed");
        var placed = Win.Bounds(h);
        raw = placed.Window;
        var coverage = clip;
        coverage.Inflate(1, 1); // Ignore independent rounding at fractional DPI.
        var surface = Win.CanvasBounds(h, placed, item.Caption);
        if ((!item.Oversized && !coverage.Contains(surface)) || !NearClient(surface, target))
            return Rectangle.Empty;
        r.ClientCaption = Win.ClientCaption(placed);
        ClipSurface(r, item, raw.Rectangle, surface, clip, offset, shadowArea);
        return raw.Rectangle;
    }
    public static bool GuardFrame(Record r, CanvasItem item, Rectangle surface, Rectangle clip, Rectangle shadowArea)
    {
        // Keep the same frame through translations across the shadow margin.
        // A resize (including restore from maximize) needs fresh frame metrics.
        return (r.FrameGuarded && r.AppliedClip.Size == clip.Size && item.Caption && !r.ClientCaption) ||
            !clip.Contains(surface) || !shadowArea.Contains(surface);
    }
    public static void ClipSurface(Record r, CanvasItem item, Rectangle raw, Rectangle surface, Rectangle clip, Point offset,
                                   Rectangle shadowArea)
    {
        bool cropped = !clip.Contains(surface);
        r.FrameGuarded = GuardFrame(r, item, surface, clip, shadowArea);
        bool masked = cropped || item.Holes.Length != 0;
        r.AllowSystemFrame = item.Caption && !r.ClientCaption && !masked && r.Canvas.Region == null;
        bool hiddenTitle = false;
        if (item.Caption && clip.Top > surface.Top)
        {
            // Extended frames can still tint the toolbar through a clipped
            // input window. Keep the native caption until it is above the cut.
            int height = r.ClientCaption
                ? (item.Controls.IsEmpty ? SystemInformation.CaptionHeight : item.Controls.Bottom - item.Rect.Top)
                : Win.Bounds(r.Handle).Client.Top - surface.Top;
            hiddenTitle = height > 0 && clip.Top - surface.Top >= height;
        }
        r.RequiresFrameClip &= masked;
        ClipFrame(r, hiddenTitle || r.RequiresFrameClip);
        ClipBackdrop(r, r.FrameGuarded, CornerPreference);
        // A system backdrop fills the raw HWND outside the client region too.
        // Keep it suppressed while those invisible resize margins are clipped.
        ClipBackdrop(r, masked || raw != surface);
        clip.Offset(-raw.Left, -raw.Top);
        surface.Offset(-raw.Left, -raw.Top);
        var local = new Point(offset.X - raw.Left, offset.Y - raw.Top);
        ClipInput(r, item, raw.Size, surface, clip, local);
        // Some themed windows clear the HRGN inside SetWindowRgn. A missing
        // cutout would let this client intercept a menu or the host titlebar.
        if (masked && !hiddenTitle && !r.RequiresFrameClip && !RegionIntact(r))
        {
            r.RequiresFrameClip = true;
            ClipFrame(r, true);
            ClipInput(r, item, raw.Size, surface, clip, local);
        }
        r.RoundedSource = Rectangle.Empty;
    }
    static void ClipInput(Record r, CanvasItem item, Size size, Rectangle surface, Rectangle clip, Point local)
    {
        var visible = Shape(surface, clip, item, local);
        try
        {
            // The glass strip stays above either source. Its backdrop must
            // contain the same pixels in direct input and in overview.
            if (RegionMatches(r, size)) Combine(visible, OriginalRegion(r.Canvas.Region), 1);
            Box bounds;
            if (GetRgnBox(visible, out bounds) == 0) throw new InvalidOperationException("window-region-unavailable");
            r.AppliedClip = clip;
            r.AppliedRegion = bounds.Rectangle;
        }
        catch { DeleteObject(visible); throw; }
        Transfer(r.Handle, visible, !r.ClientCaption || !Parked(r));
    }
    public static bool RegionIntact(Record r)
    {
        Box bounds;
        // Windows may restore its default title frame after SetWindowRgn.
        // A complete interior document needs no cutout in that case.
        return GetWindowRgnBox(r.Handle, out bounds) == 0 ? r.AllowSystemFrame : bounds.Rectangle == r.AppliedRegion;
    }
    static bool NearClient(Rectangle a, Rectangle b)
    {
        return Math.Abs(a.Left - b.Left) <= 1 && Math.Abs(a.Top - b.Top) <= 1 &&
               Math.Abs(a.Right - b.Right) <= 1 && Math.Abs(a.Bottom - b.Bottom) <= 1;
    }
}

partial class Workspace
{
    delegate IntPtr MouseCallback(int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll", EntryPoint="SetWindowsHookExW")]
    static extern IntPtr SetMouseHook(int kind, MouseCallback callback, IntPtr module, uint thread);
    [DllImport("user32.dll")]
    static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")]
    static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr GetModuleHandle(string name);
    MouseCallback mouseCallback;
    IntPtr mouseHook;
    Action<IntPtr, Pt> dropPress;
    Action<Pt> pickerPress;
    CanvasItem[] canvasItems = new CanvasItem[0];
    CanvasItem[] mapItems = new CanvasItem[0];
    CanvasItem[] displayedMap = new CanvasItem[0];
    Point syncOrigin, observedOrigin;
    IntPtr lastFocus;
    bool canvasVisible;
    bool nativeDrag;
    readonly ForegroundHandoff handoff = new ForegroundHandoff();
    HashSet<string> canvasShown = new HashSet<string>();
    readonly Dictionary<string,Rectangle> canvasFrames = new Dictionary<string,Rectangle>();
    Dictionary<string,CanvasItem> liveSlots = new Dictionary<string,CanvasItem>();
    Point liveOffset;
    bool hostEnabled;
    Dictionary<string,CanvasMirror> mirrors { get { return plane.Mirrors; } }
    Dictionary<string,CanvasMirror> miniatures { get { return mapPlane.Mirrors; } }
    readonly List<string> restoring = new List<string>();
    CanvasPlane plane = new CanvasPlane(), sparePlane;
    readonly CanvasPlane clientEdges = new CanvasPlane();
    CanvasPlane mapPlane = new CanvasPlane(), spareMap;
    Rectangle projectionFrame;
    bool translatedProjection, scalingProjection;
    long lastMotion;
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    readonly HashSet<string> reflected = new HashSet<string>();
    void DropMirror(string id)
    {
        plane.Drop(id);
        reflected.Remove(id);
    }
    void CommitMirrors(HashSet<string> scaled, List<string> missing, bool bodyOnly)
    {
        foreach (var id in scaled)
        {
            CanvasMirror mirror;
            if (!mirrors.TryGetValue(id, out mirror)) continue;
            try { mirror.Commit(bodyOnly); }
            catch (InvalidOperationException) { DropMirror(id); missing.Add(id); }
        }
    }
    static bool CanMirror(Record r)
    {
        return (r.AllowPreview || r.CanvasOnly) && !Win.CaptureRestricted(r.Handle);
    }
    CanvasMoves PrepareMaximize(Record r, CanvasItem item, Point offset, out bool grow)
    {
        grow = false;
        CanvasItem old;
        if (!liveSlots.TryGetValue(item.Id, out old) || old.Maximized == item.Maximized) return null;
        CanvasMirror displayed;
        grow = item.Maximized && plane.Visible && mirrors.TryGetValue(item.Id, out displayed) &&
            displayed.Visible && CanvasWindow.ProjectInput(r);
        if (!grow && !CanvasWindow.BeginLiveResize(r, old)) return null;
        var swap = new CanvasMoves();
        if (!grow) swap.Projecting += () => {
            CanvasMirror backup;
            if (mirrors.TryGetValue(item.Id, out backup) && backup.Visible)
            {
                try { backup.Suspend(); }
                catch (InvalidOperationException) { DropMirror(item.Id); }
            }
        };
        swap.Projecting += () => {
            List<CaptionGlass> group;
            if (!captions.TryGetValue(item.Id, out group) || old.Controls.IsEmpty || item.Controls.IsEmpty) return;
            int dx = item.Controls.X - old.Controls.X + offset.X - liveOffset.X;
            int dy = item.Controls.Y - old.Controls.Y + offset.Y - liveOffset.Y;
            foreach (var caption in group) caption.Translate(dx, dy, swap);
        };
        return swap;
    }
    // Windows briefly raises the shell above its editors on activation. Keep
    // the same clipped DWM visual behind the input window during that frame.
    CanvasMirror BackLiveSurface(Record r, CanvasItem item, Rectangle target, Rectangle clip, Point offset,
                                 bool shapeChanged, bool reveal = true, CanvasMoves growth = null, bool defer = false)
    {
        CanvasMirror mirror = null;
        // Keep the backing warm when it travels with the HWND. Otherwise a
        // second copy under a moving window can advance before the input layer.
        if (item.Moving && projectionFrame.IsEmpty && !r.FrameGuarded && item.Holes.Length == 0 && clip.Contains(target))
        {
            CanvasWindow.PresentLive(r, item, null, target, clip);
            if (mirrors.TryGetValue(item.Id, out mirror) && mirror.Visible)
            {
                try { mirror.Suspend(); }
                catch (InvalidOperationException) { DropMirror(item.Id); }
            }
            return null;
        }
        if (CanMirror(r))
        {
            if (!mirrors.TryGetValue(item.Id, out mirror))
            {
                mirrors.Add(item.Id, mirror = new CanvasMirror(plane));
                shapeChanged = true;
            }
            try
            {
                mirror.Draw(r.Handle, target, clip, item, offset, defer: growth != null || defer);
                if (growth != null)
                {
                    // Keep the previous crop and controls together until the
                    // larger client and all destination bands are ready.
                    DwmFlush();
                    mirror.Commit(true);
                    growth.Commit();
                    mirror.Commit();
                }
                if (!mirror.Visible) mirror = null;
            }
            catch (InvalidOperationException) { mirror = null; }
        }
        if (mirror == null) DropMirror(item.Id);
        if (mirror == null || (shapeChanged && reveal && !defer)) CanvasWindow.PresentLive(r, item, mirror, target, clip);
        return mirror;
    }
    void ResumeClient(Record r, CanvasItem item, CanvasMirror cover, Rectangle target, Rectangle clip, List<string> missing)
    {
        try
        {
            if (!Identity(r)) return;
            cover.Commit();
            CanvasWindow.PresentLive(r, item, cover, target, clip);
        }
        catch (InvalidOperationException) { missing.Add(item.Id); }
    }
    void DropMiniature(string id) { mapPlane.Drop(id); }
    // A secondary DWM destination never changes the source placement, input,
    // visibility or show state. No frame bytes leave the Windows compositor.
    void UpdateMiniatures(bool active, Rectangle allowed, Point offset, Dictionary<string, Record> records, bool navigating = false)
    {
        if (!active || mapItems.Length == 0)
        {
            foreach (var id in miniatures.Keys.ToArray()) DropMiniature(id);
            return;
        }
        var visible = new HashSet<string>();
        foreach (var item in mapItems)
        {
            Record r;
            if (!records.TryGetValue(item.Id, out r) || r.Canvas == null || !Win.IsWindowVisible(r.Handle) ||
                !Identity(r) || !CanMirror(r)) continue;
            var dest = item.Rect;
            var clip = item.Clip;
            dest.Offset(offset);
            clip.Offset(offset);
            clip.Intersect(allowed);
            clip.Intersect(dest);
            if (clip.Width < 2 || clip.Height < 2) continue;
            try
            {
                CanvasMirror preview;
                if (!miniatures.TryGetValue(item.Id, out preview))
                    miniatures.Add(item.Id, preview = new CanvasMirror(mapPlane));
                preview.Draw(r.Handle, dest, clip, item, offset, navigating);
                visible.Add(item.Id);
            }
            catch (InvalidOperationException) { DropMiniature(item.Id); }
        }
        foreach (var id in miniatures.Keys.Where(id => !visible.Contains(id)).ToArray()) DropMiniature(id);
    }
    public void WatchDropPress(Action<IntPtr, Pt> handler)
    {
        WatchCanvasClicks(handler != null || zoomWheel != null || journal.Windows.Any(r => r.Canvas != null));
        if (handler != null && mouseHook == IntPtr.Zero) throw new InvalidOperationException("drop-unavailable");
        dropPress = handler;
    }
    public void WatchPicker(Action<Pt> handler)
    {
        pickerPress = handler;
        WatchCanvasClicks(zoomWheel != null || dropPress != null || journal.Windows.Any(r => r.Canvas != null));
    }
    void WatchCanvasClicks(bool enable)
    {
        WatchSwitches(enable && (zoomWheel != null || journal.Windows.Any(r => r.Canvas != null)));
        enable |= pickerPress != null;
        if (enable && mouseHook == IntPtr.Zero)
        {
            mouseCallback = OnCanvasMouse;
            mouseHook = SetMouseHook(14, mouseCallback, GetModuleHandle(null), 0);
        }
        else if (!enable && mouseHook != IntPtr.Zero)
        {
            captionSource = lastCaptionClick = entrySource = null;
            UnhookWindowsHookEx(mouseHook);
            mouseHook = IntPtr.Zero;
        }
    }
    bool hostTitlePressed, hostMoveCanceled;
    Point hostGrip;
    Rectangle hostAtPress, hostAtRelease;
    Rectangle AtPointer(Point cursor)
    {
        return new Rectangle(cursor.X - hostGrip.X, cursor.Y - hostGrip.Y, hostAtPress.Width, hostAtPress.Height);
    }
    IntPtr OnCanvasMouse(int code, IntPtr message, IntPtr data)
    {
        if (code == 0 && message.ToInt32() == 0x0201)
        {
            hostTitlePressed = hostMoveCanceled = false;
            hostAtPress = hostAtRelease = Rectangle.Empty;
            dragBefore = dragFrom = dragTo = dragStart = Rectangle.Empty;
            hostDragEnd = null;
            dragReleaseUntil = 0;
        }
        if (code == 0 && message.ToInt32() == 0x0200 && !navigating && zoomWheel != null &&
            WinModifier() != 0 && Permitted()) SetNavigation(true);
        if (code == 0 && message.ToInt32() == 0x0202)
        {
            if (pendingInput && DispatchCanvas != null)
                DispatchCanvas(FinishInputPositions);
            if (hostTitlePressed || !dragFrom.IsEmpty) dragReleaseUntil = StopwatchDeadline.Now + 150;
            if (hostTitlePressed && !hostMoveCanceled && !dragFrom.IsEmpty)
            {
                var up = (Pt)Marshal.PtrToStructure(data, typeof(Pt));
                hostAtRelease = AtPointer(new Point(up.X, up.Y));
                hostDragEnd = new TaskCompletionSource<bool>();
            }
            hostTitlePressed = false;
        }
        if (code == 0 && entrySource != null && ContinueWindowEntry(message.ToInt32(), data))
            return new IntPtr(1);
        if (code == 0 && captionSource != null && ContinueCaption(message.ToInt32(), data))
            return new IntPtr(1);
        if (code == 0 && zoomWheel != null &&
            (middlePan || message.ToInt32() == 0x0207 || message.ToInt32() == 0x020a) &&
            Permitted() && RouteCanvasGesture(message.ToInt32(), data))
            return new IntPtr(1);
        if (code == 0 && zoomEditor != null && (message.ToInt32() == 0x0201 || message.ToInt32() == 0x0204 ||
            message.ToInt32() == 0x0207 || message.ToInt32() == 0x020b))
        {
            var at = (Pt)Marshal.PtrToStructure(data, typeof(Pt));
            var recipient = Win.GetAncestor(Win.WindowFromPoint(at), 2);
            if (recipient == Host || canvasBand.Contains(recipient)) zoomEditor = null;
        }
        // USER32 is about to route a primary press from the host to another
        // process. Activate the exact visible document the user pressed before
        // that process can activate its previously focused sibling instead.
        if (code == 0 && (message.ToInt32() == 0x0201 || message.ToInt32() == 0x0204) && Permitted())
        {
            bool right = message.ToInt32() == 0x0204;
            var point = (Pt)Marshal.PtrToStructure(data, typeof(Pt));
            if (pickerPress != null)
            {
                if (!right) pickerPress(point);
                return CallNextHookEx(IntPtr.Zero, code, message, data);
            }
            var h = Win.GetAncestor(Win.WindowFromPoint(point), 2);
            if (h == Host && !right && canvasVisible && point.Y < observedOrigin.Y + CanvasTop)
            {
                hostTitlePressed = true;
                Box raw;
                if (!Win.IsZoomed(Host) && Win.GetWindowRect(Host, out raw))
                {
                    hostAtPress = raw.Rectangle;
                    hostGrip = new Point(point.X - raw.Left, point.Y - raw.Top);
                }
            }
            var r = journal.Windows.Find(w => w.Handle == h && canvasShown.Contains(w.ObjectId));
            if (!right && BeginWindowEntry(h, r, point)) return new IntPtr(1);
            if (h == Host && canvasVisible && canvasBand.Contains(Win.GetForegroundWindow()))
                CheckHostActivation();
            if (!right) NoteTaskbarPress(h);
            // A press inside an already hosted document cannot start an
            // incoming drag. Clear the previous candidate without measuring it.
            if (!right && dropPress != null) dropPress(r == null ? h : IntPtr.Zero, point);
            if (r != null && canvasVisible && BeginCaption(r, point, right)) return new IntPtr(1);
            if (!right && r != null && canvasVisible && Win.GetForegroundWindow() == Host &&
                Win.GetProp(h, r.Tag) == new IntPtr(1) && Win.CanActivate(h))
                Win.SetForegroundWindow(h);
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }
    static HashSet<IntPtr> AboveWindow(IntPtr handle)
    {
        var above = new HashSet<IntPtr>();
        for (var h = Win.GetWindow(handle,3); h != IntPtr.Zero && above.Add(h); h = Win.GetWindow(h,3)) { }
        return above;
    }
    // Zero-opacity sources for checks and labels are WS_VISIBLE but never
    // occlude a sibling. Raising the host over them would cover its editors.
    static bool VisibleSibling(IntPtr window)
    {
        return Win.IsWindowVisible(window) && !(System.Windows.Forms.NativeWindow.FromHandle(window) is CanvasGlyph);
    }
    void BringWorkspaceBehind(IntPtr editor)
    {
        if (!Win.IsWindowEnabled(Host) || Win.Topmost(editor) || Win.Topmost(Host)) return;
        // Activating an exposed editor can leave a different application
        // between it and the canvas. Keep already adjacent siblings in place.
        var last = editor;
        var seen = new HashSet<IntPtr>();
        for (var h = Win.GetWindow(editor, 2); h != IntPtr.Zero && seen.Add(h); h = Win.GetWindow(h, 2))
        {
            if (h == Host) return;
            // The outgoing frame is still on screen when the incoming
            // selection plane first appears. Keep both above the host.
            if (canvasBand.Contains(h) || h == clientEdges.Handle || h == plane.Handle || h == mapPlane.Handle ||
                (widgets != null && h == widgets.Handle)) last = h;
            else if (VisibleSibling(h) && !Win.IsIconic(h) && !Win.ShellCloaked(h))
            {
                if (Win.GetForegroundWindow() == editor)
                    Win.SetWindowPos(Host, last, 0, 0, 0, 0, 0x0213);
                return;
            }
        }
    }
    void PlaceAboveHost(IntPtr handle)
    {
        const uint keepGeometryAndFocus = 0x0213;
        // Insert in place, behind unrelated foreground applications. Never
        // cycle an already visible window under the acrylic shell and back.
        var previous = Win.GetWindow(Host, 3);
        if (previous == handle) return;
        // HWND_TOP keeps a normal window in its own band under topmost overlays.
        var after = previous != IntPtr.Zero && !Win.Topmost(previous) ? previous : IntPtr.Zero;
        Win.SetWindowPos(handle, after, 0, 0, 0, 0, keepGeometryAndFocus);
        if (Win.GetWindow(Host, 3) == handle) return;
        // USER32 can reject promotion by a background process when the host
        // itself is foreground. Exchange adjacent siblings without activating.
        if (Win.SetWindowPos(handle, Host, 0, 0, 0, 0, keepGeometryAndFocus))
            Win.SetWindowPos(Host, handle, 0, 0, 0, 0, keepGeometryAndFocus);
    }
    void ExposeModalDialogs(HashSet<string> shown)
    {
        // A modal dialog retains its original HWND while its disabled document
        // is parked. Returning to the host must also uncover that dialog.
        foreach (var r in journal.Windows)
        {
            if (!shown.Contains(r.ObjectId) || Win.IsWindowEnabled(r.Handle)) continue;
            var popup = Win.GetWindow(r.Handle, 6); // GW_ENABLEDPOPUP
            int pid;
            if (popup == IntPtr.Zero || popup == r.Handle || !Win.IsWindowVisible(popup) ||
                Win.GetWindowThreadProcessId(popup, out pid) == 0 || pid != r.Pid || !Win.Current(popup)) continue;
            if (IsLinked(popup)) continue;
            Win.SetWindowPos(popup,IntPtr.Zero,0,0,0,0,0x0213);
            // Preserve the native topmost band of both windows.
            if (!Win.Topmost(popup) && !AboveWindow(Host).Contains(popup))
                Win.SetWindowPos(Host,popup,0,0,0,0,0x0213);
        }
    }
    public async Task<IEnumerable<Candidate>> PickerChoices(HashSet<string> layoutKeys, bool canvas,
        System.Threading.CancellationToken cancellation)
    {
        var candidates = await Task.Run(() => ReadChoices(canvas, h => !cancellation.IsCancellationRequested), cancellation);
        cancellation.ThrowIfCancellationRequested();
        return MergeChoices(layoutKeys, candidates);
    }
    public IEnumerable<Candidate> SavedChoices(HashSet<string> layoutKeys)
    {
        // Reopening a layout only needs exact instances. Avoid a process and
        // Shell-folder lookup for every unrelated application on the desktop.
        Func<IntPtr,bool> matches = delegate(IntPtr h) {
            int pid;
            long started;
            return Permitted() && Win.IsExternalFrame(h, HostPid, out pid) &&
                   Win.ProcessStarted(pid, out started) && layoutKeys.Contains(InstanceKey(started, pid, h.ToInt64()));
        };
        return MergeChoices(layoutKeys, ReadChoices(true, matches));
    }
    Dictionary<IntPtr,Candidate> ReadChoices(bool canvas, Func<IntPtr,bool> matches)
    {
        var candidates = Win.Candidates(HostPid, canvas, matches).ToDictionary(c => c.Handle);
        if (canvas) ResolveGroupedFolders(candidates);
        return candidates;
    }
    IEnumerable<Candidate> MergeChoices(HashSet<string> layoutKeys, Dictionary<IntPtr,Candidate> candidates)
    {
        foreach (var r in journal.Windows.Where(w => w.Canvas != null && Identity(w) && Win.Current(w.Handle)))
        {
            Candidate candidate;
            if (candidates.TryGetValue(r.Handle, out candidate)) candidate.Collected = true;
            else if (Win.IsWindowVisible(r.Handle))
                candidates.Add(r.Handle, new Candidate { Handle=r.Handle, Pid=r.Pid, Started=r.Started,
                                                        Title=r.Title, App=r.App, Collected=true });
        }
        foreach (var c in candidates.Values.Where(c => c.GroupedExplorer).ToArray())
        {
            var existing = journal.Windows.Find(w => SameGroupSource(w,c) && Identity(w));
            if (existing == null) continue;
            candidates.Remove(existing.Handle);
            c.Collected = true;
        }
        if (layoutKeys.Count != 0)
            foreach (var c in candidates.Values)
                c.InSavedLayout = !c.Collected && layoutKeys.Contains(InstanceKey(c.Started, c.Pid, c.Handle.ToInt64()));
        return candidates.Values;
    }
    public void EnrollCanvas(IntPtr hwnd, bool measure = true)
    {
        var r = journal.Windows.First(w => w.Handle == hwnd && Identity(w));
        if (r.Canvas != null) return;
        RequireLive(r);
        if (Win.IsHungAppWindow(r.Handle)) throw new InvalidOperationException("window-unavailable");
        r.Canvas = CanvasWindow.Snapshot(r.Handle);
        r.State = "canvas";
        Save();
        SettleCanvas(r, measure);
    }
    static void RequestNormal(IntPtr h)
    {
        var placement = Win.Position(h);
        // Clear RESTORETOMAXIMIZED on the canvas copy. Keep the original
        // placement intact in the recovery journal, including its show state.
        placement.Flags = 4; // WPF_ASYNCWINDOWPLACEMENT
        placement.Show = 4;  // SW_SHOWNOACTIVATE
        if (!Win.SetWindowPlacement(h, ref placement)) Win.ShowWindowAsync(h, 4);
    }
    static bool BeginCanvas(Record r, bool measure)
    {
        if (!Win.IsIconic(r.Handle)) r.ClientCaption = Win.ClientCaption(Win.Bounds(r.Handle));
        CanvasWindow.Hide(r);
        if (!Win.IsZoomed(r.Handle) && (!measure || !Win.IsIconic(r.Handle))) return false;
        // The UI thread may still be restoring other windows when measurement
        // times out. Prefer its saved normal bounds to a generic launch size.
        r.OriginalContentSize = Win.OriginalContentSize(Win.MonitorFromWindow(r.Handle, 2), r.Original.Normal.Rectangle.Size);
        return true;
    }
    bool Measured(Record r, ref Rectangle previous)
    {
        if (!Identity(r)) return true;
        if (Win.IsIconic(r.Handle) || Win.IsZoomed(r.Handle)) return false;
        var bounds = Win.Bounds(r.Handle);
        var client = bounds.Client.Rectangle;
        if (client.Width <= 0 || client.Height <= 0 ||
            !Screen.AllScreens.Any(s => s.Bounds.IntersectsWith(bounds.Window.Rectangle))) return false;
        r.ClientCaption = Win.ClientCaption(bounds);
        r.OriginalContentSize = Win.OriginalContentSize(Win.MonitorFromWindow(r.Handle, 2), client.Size) ?? r.OriginalContentSize;
        if (client == previous) return true;
        previous = client;
        return false;
    }
    void SettleCanvas(Record r, bool measure)
    {
        if (!BeginCanvas(r, measure)) return;
        RequestNormal(r.Handle);
        var previous = Rectangle.Empty;
        Wait(() => Measured(r, ref previous));
    }
    public async Task<bool> FocusCanvas(Record r)
    {
        RequireLive(r);
        if (r.Canvas == null || !canvasVisible || Win.IsIconic(Host))
            throw new InvalidOperationException("window-outside-workspace");
        if (!canvasShown.Contains(r.ObjectId) && !await ResumeForInput(r)) return false;
        if (FocusedCanvas(Win.GetForegroundWindow()) == r) return true;
        if (!Win.SetForegroundWindow(r.Handle)) return false;
        // The other application processes activation on its own input queue.
        // Never block the window thread or retry after the user has moved on.
        for (int i = 0; i < 6; i++)
        {
            if (FocusedCanvas(Win.GetForegroundWindow()) == r) return true;
            await Task.Delay(16);
            if (!Permitted() || !canvasShown.Contains(r.ObjectId) || !Identity(r)) return false;
        }
        return FocusedCanvas(Win.GetForegroundWindow()) == r;
    }
    Record FocusedCanvas(IntPtr foreground)
    {
        // A selected palette can have its own owner and its own child dialog.
        // Prefer the nearest collected HWND in that chain.
        var seen = new HashSet<IntPtr>();
        for (var h = Win.GetAncestor(foreground, 2); h != IntPtr.Zero && seen.Add(h); h = Win.GetWindow(h, 4))
        {
            var r = journal.Windows.Find(w => w.Canvas != null && w.Handle == h && Identity(w));
            if (r != null) return r;
        }
        return null;
    }
    public bool CanvasSurface(IntPtr hwnd)
    {
        return hwnd == Host || (canvasVisible && canvasBand.Contains(hwnd));
    }
    Point HostOrigin() { var p = new Pt(); Win.ClientToScreen(Host, ref p); return new Point(p.X, p.Y); }
    Rectangle displayArea;
    internal static bool Covered(Rectangle area, IEnumerable<Rectangle> workAreas)
    {
        long remaining = (long)area.Width * area.Height;
        foreach (var work in workAreas)
        {
            var visible = Rectangle.Intersect(area, work);
            remaining -= (long)visible.Width * visible.Height;
        }
        return remaining == 0;
    }
    bool SharedDesktop(Rectangle area)
    {
        if (fullscreen || SystemInformation.MonitorCount < 2) return false;
        return Covered(area, Screen.AllScreens.Select(screen => screen.WorkingArea)
            .Where(work => area.IntersectsWith(work) && Win.SameScale(Host, work)));
    }
    Rectangle PlaneBounds(Point origin, bool translating = false)
    {
        Box client;
        if (!Win.GetClientRect(Host, out client)) return Rectangle.Empty;
        var area = new Rectangle(origin, client.Rectangle.Size);
        // In windowed mode the canvas ends inside the host's thin border.
        // Match that edge exactly so DWM can clip a moving thumbnail without
        // recropping every rounded band. Ignore stale viewports during resize.
        if (!fullscreen && !zoomViewport.IsEmpty)
        {
            int margin = Math.Max(0, zoomViewport.Left) + 1;
            if (Math.Abs(area.Width - zoomViewport.Right) <= margin && Math.Abs(area.Height - zoomViewport.Bottom) <= margin)
                area.Size = new Size(Math.Min(area.Width, zoomViewport.Right), Math.Min(area.Height, zoomViewport.Bottom));
        }
        if (translating && displayArea.Contains(area)) return area;
        var display = Screen.FromHandle(Host);
        displayArea = fullscreen ? display.Bounds : display.WorkingArea;
        if (!displayArea.Contains(area) && SharedDesktop(area)) return area;
        return Rectangle.Intersect(area, displayArea);
    }
    bool presenting;
    long translatedAt;
    Rectangle dragStart, dragBefore, dragFrom, dragTo;
    TaskCompletionSource<bool> hostDragEnd;
    long dragReleaseUntil;
    // WM_MOVING starts after the system drag threshold, which may include
    // several coalesced pointer events. Keep the original grab point for
    // translations within one work area. Windows owns snaps and DPI changes.
    Rectangle DragPosition(Rectangle negotiated, bool released)
    {
        if (hostAtPress.Size != negotiated.Size || !displayArea.Contains(hostAtPress) ||
            !displayArea.Contains(negotiated) || (!released && !hostTitlePressed)) return negotiated;
        var current = released ? hostAtRelease : AtPointer(System.Windows.Forms.Cursor.Position);
        return current.Size == negotiated.Size && displayArea.Contains(current) ? current : negotiated;
    }
    public bool EndHostDrag(Rectangle? pending)
    {
        var end = hostDragEnd;
        if (end == null || end.Task.IsCompleted) return false;
        var last = DragPosition(pending ?? dragTo, true);
        bool replace = (pending.HasValue || last != dragTo) && StopwatchDeadline.Now < dragReleaseUntil &&
                       Permitted() && canvasVisible && !hostMoveCanceled;
        // An older placement can still be waiting for this exact release.
        // Acknowledge it without replaying that intermediate position.
        end.TrySetResult(replace);
        return replace && PlaceHost(last, true);
    }
    public async Task<bool> MoveHost(Rectangle target)
    {
        // WM_MOVING can still have one placement in transit at button-up.
        // Let Windows finish the move loop before committing that last batch.
        var end = StopwatchDeadline.Now < dragReleaseUntil ? hostDragEnd : null;
        if (end != null)
        {
            if (!end.Task.IsCompleted) await Task.WhenAny(end.Task, Task.Delay(80));
            if (end != hostDragEnd || !Permitted() || StopwatchDeadline.Now >= dragReleaseUntil ||
                !canvasVisible || Win.IsIconic(Host)) return false;
            if (end.Task.IsCompleted && end.Task.Result) return true;
        }
        return PlaceHost(target, end != null);
    }
    bool PlaceHost(Rectangle target, bool released)
    {
        Box raw;
        int pid;
        if (hostMoveCanceled || fullscreen || hostLocationHook == IntPtr.Zero || Win.GetForegroundWindow() != Host ||
            Win.GetWindowThreadProcessId(Host, out pid) == 0 || pid != HostPid || Win.IsZoomed(Host) ||
            !Win.IsWindowEnabled(Host) || !Win.GetWindowRect(Host, out raw) ||
            (released && raw.Rectangle != dragTo) ||
            Math.Abs(raw.Rectangle.Width - target.Width) > 1 || Math.Abs(raw.Rectangle.Height - target.Height) > 1 ||
            (!displayArea.IntersectsWith(target) && !SharedDesktop(target)))
            return false;
        target.Size = raw.Rectangle.Size;
        target = DragPosition(target, released);
        bool pressed = hostTitlePressed;
        if (!TranslateHost(target)) return false;
        if (pressed && dragStart.IsEmpty) dragStart = raw.Rectangle;
        // A duplicate request can arrive while the last physical move is
        // being acknowledged. It must not erase the release correction.
        if (target != raw.Rectangle)
        {
            // The coalesced pointer position may have been negotiated while
            // the preceding translation was still in flight.
            dragBefore = raw.Rectangle == dragTo ? dragFrom : Rectangle.Empty;
            dragFrom = raw.Rectangle;
        }
        else if (target != dragTo) dragFrom = Rectangle.Empty;
        dragTo = target;
        // The last placement can complete after Windows released capture
        // and before Electron received the acknowledgement.
        if (!hostTitlePressed) FinishHostMove();
        return true;
    }
    // Windows can replay the preceding rectangle after a drag. Only correct
    // a known move, preserving the press position on Escape and any OS snap.
    public bool FinishHostMove()
    {
        Box raw;
        if (presenting || !canvasVisible || fullscreen || (dragFrom.IsEmpty && !hostMoveCanceled) ||
            StopwatchDeadline.Now >= dragReleaseUntil ||
            Win.GetForegroundWindow() != Host || Win.IsZoomed(Host) || Win.IsIconic(Host) ||
            !Win.GetWindowRect(Host, out raw)) return false;
        var destination = hostMoveCanceled ? dragStart : dragTo;
        bool echo = raw.Rectangle == dragFrom || raw.Rectangle == dragBefore || (hostMoveCanceled && raw.Rectangle == dragTo);
        if (!echo || destination.IsEmpty || raw.Rectangle.Size != destination.Size || raw.Rectangle == destination)
            return false;
        if (!RestoreHostPosition(destination)) return false;
        if (!hostMoveCanceled) dragFrom = Rectangle.Empty;
        return true;
    }
    bool RestoreHostPosition(Rectangle destination)
    {
        // Only correct an already negotiated move. Asking the host again
        // can block behind its move loop and expose a stale frame.
        const uint restorePosition = 0x0215u | 0x0400u; // SWP_NOSENDCHANGING
        return Win.SetWindowPos(Host, IntPtr.Zero, destination.X, destination.Y, 0, 0, restorePosition);
    }
    // EndDeferWindowPos waits for every recipient. Probe once per busy
    // thread per retry interval, including when several windows share it.
    readonly Dictionary<uint,long> retryMove = new Dictionary<uint,long>();
    bool ReadyToMove(Record r, HashSet<uint> ready = null, long deadline = 0)
    {
        int pid;
        var thread = Win.GetWindowThreadProcessId(r.Handle, out pid);
        if (thread == 0 || pid != r.Pid) return false;
        if (ready != null && ready.Contains(thread)) return true;
        long retry;
        bool delayed = retryMove.TryGetValue(thread, out retry);
        if (delayed && StopwatchDeadline.Now < retry) return false;
        IntPtr reply;
        const int blockAndAbortIfHung = 3;
        int timeout = delayed ? 2 : deadline == 0 ? 4 : (int)Math.Max(1, deadline - StopwatchDeadline.Now);
        if (Win.SendMessageTimeout(r.Handle, 0, IntPtr.Zero, IntPtr.Zero, blockAndAbortIfHung, timeout, out reply) != IntPtr.Zero)
        {
            retryMove.Remove(thread);
            if (ready != null) ready.Add(thread);
            return true;
        }
        // A single slow paint should not cost several display frames.
        retryMove[thread] = StopwatchDeadline.Now + (delayed ? 40 : 8);
        return false;
    }
    // The visible surface joins the host batch. Keep only one outstanding
    // position for the input window, plus the final drop on release.
    bool pendingInput;
    void MoveInput(Record r, Rectangle frame, bool dragging)
    {
        Box current;
        if (dragging && !r.QueuedMove.IsEmpty)
        {
            if (!Win.GetWindowRect(r.Handle, out current) || current.Rectangle.Location != r.QueuedMove.Location)
            {
                pendingInput = true;
                return;
            }
            r.QueuedMove = Rectangle.Empty;
            if (current.Rectangle.Location == frame.Location) return;
        }
        const uint moveAsync = 0x4215; // ASYNCWINDOWPOS | NOOWNERZORDER | NOACTIVATE | NOZORDER | NOSIZE
        if (frame != r.QueuedMove && !Win.SetWindowPos(r.Handle, IntPtr.Zero, frame.X, frame.Y, 0, 0, moveAsync)) return;
        r.QueuedMove = dragging ? frame : Rectangle.Empty;
        if (dragging) pendingInput = true;
    }
    void FinishInputPositions()
    {
        if (!Permitted() || hostTitlePressed) return;
        pendingInput = false;
        foreach (var r in journal.Windows)
        {
            if (r.QueuedMove.IsEmpty) continue;
            Rectangle frame;
            if (canvasVisible && canvasShown.Contains(r.ObjectId) && canvasFrames.TryGetValue(r.ObjectId, out frame) &&
                Identity(r) && !Win.IsIconic(r.Handle))
                MoveInput(r, frame, false);
            r.QueuedMove = Rectangle.Empty;
        }
    }
    bool TranslateHost(Rectangle? target = null)
    {
        if (presenting || !canvasVisible || Win.IsIconic(Host) || !Win.IsWindowVisible(Host)) return false;
        var origin = HostOrigin();
        bool replay = false;
        if (target.HasValue)
        {
            Box frame;
            if (!Win.GetWindowRect(Host, out frame)) return false;
            if (origin != observedOrigin)
            {
                // A cancelled WM_MOVING may have put just the host back at the
                // previous position. Keep the surfaces' committed origin and
                // rejoin the host at the next negotiated point in the same batch.
                var raw = frame.Rectangle;
                if (!hostTitlePressed || hostMoveCanceled || dragTo.IsEmpty ||
                    (raw != dragFrom && raw != dragBefore) || raw.Size != dragTo.Size ||
                    origin.X - raw.X != observedOrigin.X - dragTo.X ||
                    origin.Y - raw.Y != observedOrigin.Y - dragTo.Y) return false;
                replay = true;
            }
            origin.Offset(target.Value.X - frame.Left, target.Value.Y - frame.Top);
        }
        int dx = origin.X - observedOrigin.X, dy = origin.Y - observedOrigin.Y;
        var area = PlaneBounds(origin, true);
        var translated = mapPlane.Bounds;
        translated.Offset(dx, dy);
        // Resizes and crossing work areas need a new clip. A pure translation
        // never changes a thumbnail's local coordinates.
        if (area != translated)
        {
            // The display already clips this move. Its own location event
            // must not immediately tear down the batch for a smaller crop.
            bool following = hostTitlePressed && !dragFrom.IsEmpty && !hostMoveCanceled &&
                translated.Contains(area);
            if ((!target.HasValue && !following) || SystemInformation.MonitorCount != 1) return false;
            area = translated;
        }
        // A paused drag still has to catch up both skipped threads and slow
        // input windows whose last asynchronous position was acknowledged.
        bool stationary = dx == 0 && dy == 0;
        if (stationary && replay) return RestoreHostPosition(dragTo);
        if (stationary && (target.HasValue || !hostTitlePressed || (retryMove.Count == 0 && !pendingInput))) return true;
        var skipped = stationary && retryMove.Count != 0 ? new HashSet<uint>(retryMove.Keys) : null;
        if (stationary) pendingInput = false;
        if (!stationary && !target.HasValue && !hostMoveCanceled) dragFrom = Rectangle.Empty;
        var moves = new CanvasMoves();
        if (target.HasValue) moves.Add(Host, target.Value);
        if (!stationary && StopwatchDeadline.Now - translatedAt > 1000) retryMove.Clear();
        // All clients share one frame of headroom. A short focus repaint
        // should not leave the input window behind its outline for a frame.
        long deadline = StopwatchDeadline.Now + 16;
        var ready = canvasShown.Count > 1 ? new HashSet<uint>() : null;
        foreach (var r in journal.Windows)
        {
            Rectangle frame;
            if (!canvasShown.Contains(r.ObjectId) || !canvasFrames.TryGetValue(r.ObjectId, out frame) ||
                !Identity(r) || Win.IsIconic(r.Handle)) continue;
            int pid;
            if (stationary && r.QueuedMove.IsEmpty &&
                (skipped == null || !skipped.Contains(Win.GetWindowThreadProcessId(r.Handle, out pid)))) continue;
            frame.Offset(dx, dy);
            canvasFrames[r.ObjectId] = frame;
            // A slow first resize does not imply a slow translation. Keep
            // responsive input windows in the visual batch, even when projected.
            if (r.QueuedMove.IsEmpty && ReadyToMove(r, ready, deadline)) moves.Add(r.Handle, frame);
            else if (r.SlowPlacement && Win.GetProp(r.Handle, r.Tag + ".Layer") != IntPtr.Zero)
                moves.Presented += () => MoveInput(r, frame, hostTitlePressed && !hostMoveCanceled);
        }
        if (stationary)
        {
            CommitTranslation(moves);
            return true;
        }
        foreach (var caption in CaptionWindows) caption.Translate(dx, dy, moves);
        var projection = plane.Bounds;
        projection.Offset(dx, dy);
        plane.Bounds = projection;
        mapPlane.Bounds = area;
        if (clientEdges.Visible)
        {
            var edges = clientEdges.Bounds;
            edges.Offset(dx, dy);
            clientEdges.Bounds = edges;
            clientEdges.Present(true, moves);
        }
        plane.Present(plane.Visible, moves);
        mapPlane.Present(mapPlane.Visible, moves);
        PositionWidgets(origin, CanvasBounds(area, origin), moves);
        observedOrigin = origin;
        translatedAt = StopwatchDeadline.Now;
        liveOffset.Offset(dx, dy);
        CommitTranslation(moves);
        return true;
    }
    void CommitTranslation(CanvasMoves moves)
    {
        presenting = true;
        try { moves.Commit(); }
        finally { presenting = false; }
    }
    // Leave room for the shared surface to slide. Only the slots crossing
    // a viewport edge or a fixed overlay need new thumbnail coordinates.
    Rectangle OverviewProjection(CanvasItem[] items)
    {
        var size = mapPlane.Bounds.Size;
        if (size.IsEmpty || items.Any(item => !item.Mirror || item.Rect.Width > size.Width / 2 ||
            item.Rect.Height > size.Height / 2)) return Rectangle.Empty;
        int padX = size.Width / 6, padY = size.Height / 6;
        var home = new Rectangle(-padX, -padY, size.Width + 2 * padX, size.Height + 2 * padY);
        if (!plane.Visible || projectionFrame.Size != home.Size || scalingProjection) return home;
        var previous = new Dictionary<string, CanvasItem>();
        foreach (var prior in canvasItems) previous[prior.Id] = prior;
        Point? shift = null;
        foreach (var item in items)
        {
            CanvasItem prior;
            if (!previous.TryGetValue(item.Id, out prior)) continue;
            var delta = new Point(item.Rect.X - prior.Rect.X, item.Rect.Y - prior.Rect.Y);
            if (!prior.Mirror || item.Rect.Size != prior.Rect.Size || (shift.HasValue && shift.Value != delta))
                return projectionFrame;
            shift = delta;
        }
        if (!shift.HasValue) return home;
        var frame = projectionFrame;
        frame.Offset(shift.Value);
        return frame.Contains(new Rectangle(Point.Empty, size)) ? frame : home;
    }
    Rectangle PanProjection(CanvasItem[] items)
    {
        if (items.Length == 0) return Rectangle.Empty;
        if (items.Length > 1)
        {
            var overview = OverviewProjection(items);
            if (!overview.IsEmpty || items.Length > 8) return overview;
        }
        bool moving = items.Any(item => item.Moving);
        if (moving && (scalingProjection || !plane.Visible || items.Length != canvasItems.Length)) return Rectangle.Empty;
        int dx = moving ? items[0].Rect.X - canvasItems[0].Rect.X : 0;
        int dy = moving ? items[0].Rect.Y - canvasItems[0].Rect.Y : 0;
        // Keep all four edges attached to the documents. A pan away from
        // the viewport edges then requires no allocation, resize or repaint.
        Rectangle frame = Rectangle.Empty;
        for (int i = 0; i < items.Length; i++)
        {
            var slot = items[i];
            if (moving)
            {
                var prior = canvasItems[i];
                if (prior.Mirror != slot.Mirror || slot.Id != prior.Id || slot.Rect.Size != prior.Rect.Size ||
                    slot.Rect.X - prior.Rect.X != dx || slot.Rect.Y - prior.Rect.Y != dy) return Rectangle.Empty;
            }
            var visible = Rectangle.Intersect(slot.Rect, slot.Clip);
            if (visible.Width > 0 && visible.Height > 0 && slot.Outline > 0)
                visible.Inflate(slot.Outline, slot.Outline);
            if (visible.Width > 0 && visible.Height > 0)
                frame = frame.IsEmpty ? visible : Rectangle.Union(frame, visible);
        }
        // At 1:1 the backing also supplies pixels for guarded system frames.
        // Let the plane crop at the host edge and keep its origin attached to
        // the clients even as the outermost selection reaches that edge.
        if (!mapPlane.Bounds.IsEmpty) frame.Intersect(new Rectangle(Point.Empty, mapPlane.Bounds.Size));
        return frame;
    }
    Rectangle ScaleProjection(CanvasItem[] items)
    {
        // The stationary plane already covers a zoom-out. Keep its origin
        // until a growing document actually crosses one of those edges.
        if (projectionFrame.IsEmpty) return Rectangle.Empty;
        foreach (var item in items)
            if (!projectionFrame.Contains(item.Clip)) return Rectangle.Empty;
        return projectionFrame;
    }
    // Both zoom destinations use the same origin. Translating an entire
    // plane is only valid for a pan at a constant scale.
    bool PrepareScale(CanvasItem[] items)
    {
        if (!canvasVisible || restoring.Count != 0) return false;
        bool resizing = false, transfer = false;
        // A jump out of a dense overview starts with round-off at the edges.
        // Update those pixels in place instead of replacing the entire plane.
        bool smallStep = items.Length > 8 && items.Length == canvasItems.Length && !scalingProjection &&
            canvasShown.Count == 0 && !ProjectingWidgets;
        CanvasItem[] pose = null;
        for (int i = 0; i < items.Length; i++)
        {
            var item = items[i];
            if (!item.Moving) continue;
            if (!item.Mirror) return false;
            // A pinned client can remain interactive and other documents may
            // cross the viewport edge during the same zoom.
            int index = i < canvasItems.Length && canvasItems[i].Id == item.Id
                ? i : Array.FindIndex(canvasItems, candidate => candidate.Id == item.Id);
            if (index < 0) { smallStep = false; continue; }
            var prior = canvasItems[index];
            if (smallStep && (!prior.Mirror || !Near(item.Rect, prior.Rect))) smallStep = false;
            if (prior.Maximized != item.Maximized) continue;
            if (item.Rect.Size != prior.Rect.Size) resizing = true;
            bool live = canvasShown.Contains(item.Id);
            if (!live && prior.Moving && prior.Mirror) continue;
            if (pose == null) pose = (CanvasItem[])canvasItems.Clone();
            pose[index] = prior.Projected(item.ZoomPreview);
            transfer |= live;
        }
        if (!resizing || smallStep) return false;
        // Coalesced input can skip the unscaled frame. Keep the stationary
        // projection visible until the first scaled frame is ready.
        if (pose != null)
        {
            canvasItems = pose;
            if (transfer) ApplyCanvas(true);
        }
        return plane.Visible;
    }
    // The last input can skip the exact end pose. Finish that pose on the
    // common plane so the clients and strips can take over without moving.
    void SettleProjection(CanvasItem[] items, CanvasItem[] previews)
    {
        if (!scalingProjection || !canvasVisible || !plane.Visible || items.Any(i => i.Moving)) return;
        var moving = new Dictionary<string,CanvasItem>();
        foreach (var prior in canvasItems)
            if (prior.Moving && prior.Mirror && reflected.Contains(prior.Id)) moving[prior.Id] = prior;
        bool resized = false;
        var pose = (CanvasItem[])items.Clone();
        for (int i = 0; i < items.Length; i++)
        {
            CanvasItem prior;
            var item = items[i];
            if (!moving.TryGetValue(item.Id, out prior)) continue;
            if (prior.Rect != item.Rect) resized = true;
            pose[i] = item.Projected(prior.ZoomPreview);
        }
        if (!resized) return;
        canvasItems = pose;
        mapItems = previews;
        projectionFrame = ProjectingWidgets ? Rectangle.Empty : ScaleProjection(pose);
        ApplyCanvas(true, true);
    }
    // The plane itself clips trailing edges. Growing or shrinking it in
    // the move batch leaves the original thumbnail positions unchanged.
    void SlideProjection(Rectangle frame, CanvasItem[] items, CanvasItem[] previews)
    {
        if (presenting || restoring.Count != 0 || !hostEnabled || nativeDrag || !canvasVisible ||
            canvasShown.Count != 0 || !syncOrigin.IsEmpty || captionWork != null || scalingProjection || mapItems.Length != previews.Length ||
            items.Length != canvasItems.Length || reflected.Count != items.Length) return;
        int dx = frame.X - projectionFrame.X, dy = frame.Y - projectionFrame.Y;
        var allowed = CanvasBounds(mapPlane.Bounds, observedOrigin);
        allowed.Offset(-observedOrigin.X, -observedOrigin.Y);
        var prior = plane.Bounds;
        prior.Offset(-observedOrigin.X, -observedOrigin.Y);
        if (prior != projectionFrame || !allowed.Contains(frame) || !allowed.Contains(prior)) return;
        var inner = CaptionInterior(allowed);
        for (int i = 0; i < items.Length; i++)
        {
            var old = canvasItems[i];
            var item = items[i];
            if (!old.Moving || !old.SameProjection(item, dx, dy, compareClip: false)) return;
            var crop = CanvasMirror.ProjectionClip(old.Clip, prior, old.Rect);
            crop.Offset(dx, dy);
            if (crop != CanvasMirror.ProjectionClip(item.Clip, frame, item.Rect)) return;
            if (!old.Caption || old.Controls.IsEmpty) continue;
            CanvasMirror mirror;
            if (!mirrors.TryGetValue(old.Id, out mirror) || !mirror.Visible) return;
            var strip = old.Fitted(mirror.Content).Controls;
            if (!old.Clip.Contains(strip)) return;
            bool interior = inner.Contains(strip);
            strip.Offset(dx, dy);
            if (!item.Clip.Contains(strip) || interior != inner.Contains(strip)) return;
        }
        if (!SameMap(mapItems, previews)) return;
        if (Win.GetForegroundWindow() != Host || HostOrigin() != observedOrigin ||
            mapPlane.Bounds != PlaneBounds(observedOrigin, true)) return;
        frame.Offset(observedOrigin);
        var moves = new CanvasMoves();
        foreach (var caption in CaptionWindows) caption.Translate(dx, dy, moves);
        plane.Bounds = frame;
        plane.Present(true, moves);
        PositionWidgets(observedOrigin, CanvasBounds(mapPlane.Bounds, observedOrigin), moves);
        CommitTranslation(moves);
    }
    public object SyncCanvas(CanvasItem[] items, CanvasItem[] previews, bool clientRelative = false,
                             PanFrame widgetsAt = null, Bitmap pixels = null)
    {
        if (!Permitted() || !Win.DesktopReady())
        {
            if (pixels != null) pixels.Dispose();
            throw new InvalidOperationException("lease-expired");
        }
        syncOrigin = clientRelative ? Point.Empty : HostOrigin();
        // The stationary takeover uses the previous widget pose. Only then can
        // the new frame advance all surfaces to the same destination.
        bool scaleFrame;
        try { scaleFrame = PrepareScale(items); }
        catch { if (pixels != null) pixels.Dispose(); throw; }
        PanWidgets(widgetsAt, pixels);
        SettleProjection(items, previews);
        var next = !clientRelative || ProjectingWidgets ? Rectangle.Empty :
            (scaleFrame || scalingProjection && items.Any(item => item.Moving)) ? ScaleProjection(items) : PanProjection(items);
        bool pan = !next.IsEmpty && !projectionFrame.IsEmpty &&
            items[0].Moving && next.Location != projectionFrame.Location;
        if (pan && translatedProjection) SlideProjection(next, items, previews);
        translatedProjection = pan;
        mapItems = previews;
        projectionFrame = next;
        canvasItems = items;
        var unavailable = ApplyCanvas(true, scaleFrame);
        // The renderer may mask its own widgets as soon as this call returns.
        // Wait for the first visible copy only, never for subsequent poses.
        if (pixels != null && widgets != null) DwmFlush();
        lastMotion = items.Any(item => item.Moving) ? StopwatchDeadline.Now : 0;
        Box host;
        var hostFrame = clientRelative && canvasVisible && hostLocationHook != IntPtr.Zero &&
            (canvasShown.Count != 0 || plane.Visible || mapPlane.Visible) && Win.GetWindowRect(Host, out host)
            ? new { x = host.Left - observedOrigin.X, y = host.Top - observedOrigin.Y,
                    width = host.Rectangle.Width, height = host.Rectangle.Height } : null;
        return new { hostFrame, unavailable, panning = widgets != null, tracking = mapMarker != null, marquee = selectionEdges != null,
            mirrored = reflected.ToArray(), pending = restoring.ToArray(), outlines = plane.Outlines.Concat(clientEdges.Outlines).ToArray(),
            projectedMarks = mirrors.Where(m => m.Value.HasMark).Select(m => m.Key).ToArray(),
            projectedLabels = mirrors.Where(m => m.Value.HasLabel).Select(m => m.Key).ToArray(),
            projectedStrips = mirrors.Where(m => m.Value.HasStrip).Select(m => m.Key).ToArray(),
            miniatures = miniatures.Where(m => m.Value.Visible).Select(m => m.Key).ToArray(),
            placeholders = reflected.Where(id => !mirrors.ContainsKey(id) && !restoring.Contains(id)).ToArray() };
    }
    static bool HasClient(IntPtr handle)
    {
        Box client;
        return Win.GetClientRect(handle, out client) && client.Right > 0 && client.Bottom > 0;
    }
    // A rapid taskbar toggle can leave a normal HWND at the minimized
    // position with no client. Recover only a parked, unrenderable source.
    void RecoverEmptyClient(Record r)
    {
        Box raw;
        if (r.RecoveredPlacement || Win.IsZoomed(r.Handle) || !CanvasWindow.Parked(r) ||
            !Win.GetWindowRect(r.Handle, out raw) || SystemInformation.VirtualScreen.IntersectsWith(raw.Rectangle)) return;
        var placement = r.Original;
        if (placement.Normal.Rectangle.Width <= 0 || placement.Normal.Rectangle.Height <= 0 ||
            !Identity(r) || Win.IsIconic(r.Handle) || HasClient(r.Handle) || Win.IsHungAppWindow(r.Handle)) return;
        placement.Show = 4; // SW_SHOWNOACTIVATE
        placement.Flags = 0;
        r.RecoveredPlacement = true;
        r.ProjectedClientRequest = Size.Empty;
        if (!Win.SetWindowPlacement(r.Handle, ref placement))
            throw new InvalidOperationException("window-position-unconfirmed");
    }
    bool ClientReady(Record r)
    {
        if (r.IconParked) CanvasWindow.ReturnSource(r);
        bool show = Win.IsIconic(r.Handle) || Win.IsZoomed(r.Handle);
        if (!show && HasClient(r.Handle))
        {
            if (r.RestoringSince != 0) CanvasWindow.InvalidateClient(r.Handle);
            r.RestoringSince = 0;
            r.RecoveredPlacement = false;
            return true;
        }
        // USER32 can clear IsIconic before the client leaves its 0 x 0
        // minimized bounds. Keep showing the last composed frame in the meantime.
        if (r.RestoringSince == 0)
        {
            r.RestoringSince = StopwatchDeadline.Now;
            if (show)
            {
                if (r.GroupedView != null) r.GroupedView.RestoreWindow();
                else RequestNormal(r.Handle);
            }
        }
        long elapsed = StopwatchDeadline.Now - r.RestoringSince;
        if (!show && elapsed >= 120) RecoverEmptyClient(r);
        if (elapsed >= 2500)
        {
            r.RestoringSince = 0;
            throw new InvalidOperationException("window-position-unconfirmed");
        }
        restoring.Add(r.ObjectId);
        return false;
    }
    Rectangle CanvasBounds(Rectangle bounds, Point origin)
    {
        // The renderer may reserve space on any edge. The measured viewport
        // remains valid through translations, but not after a host resize.
        if (!zoomViewport.IsEmpty && bounds.Location == origin &&
            (bounds.Size == zoomHostSize || bounds.Size == new Size(zoomViewport.Right, zoomViewport.Bottom)))
        {
            var viewport = zoomViewport;
            viewport.Offset(origin);
            return Rectangle.Intersect(bounds, viewport);
        }
        int top = Math.Max(bounds.Top, Math.Min(bounds.Bottom, origin.Y + CanvasTop));
        return Rectangle.FromLTRB(bounds.Left, top, bounds.Right, bounds.Bottom);
    }
    static bool SameMap(CanvasItem[] current, CanvasItem[] next)
    {
        if (current.Length != next.Length) return false;
        for (int i = 0; i < current.Length; i++)
            if (!current[i].SameProjection(next[i], 0, 0)) return false;
        return true;
    }
    static CanvasPlane PrepareNext(ref CanvasPlane active, ref CanvasPlane spare, Rectangle bounds)
    {
        if (spare == null) spare = new CanvasPlane { Owner = active.Owner, Theme = active.Theme };
        if (!spare.PrepareFrame(bounds)) return null;
        var previous = active;
        active = spare;
        spare = previous;
        return previous;
    }
    static void KeepDisplayed(ref CanvasPlane active, ref CanvasPlane spare)
    {
        if (spare == null || !spare.Visible || active.Visible) return;
        var hidden = active;
        active = spare;
        spare = hidden;
    }
    string[] ApplyCanvas(bool changed, bool scaleFrame = false)
    {
        bool previous = presenting;
        presenting = true;
        try { return PresentCanvas(changed, scaleFrame); }
        finally
        {
            // Keep the displayed plane if preparation failed before the swap.
            KeepDisplayed(ref plane, ref sparePlane);
            KeepDisplayed(ref mapPlane, ref spareMap);
            presenting = previous;
        }
    }
    string[] PresentCanvas(bool changed, bool scaleFrame)
    {
        if (restoring.Count > 0) changed = true;
        restoring.Clear();
        bool hostCurrent = Win.Current(Host);
        foreach (var r in journal.Windows.Where(w => w.Canvas != null && !w.Enrolling).ToArray())
        {
            if (!Identity(r)) { Finish(r,Win.IsWindow(r.Handle) ? "unconfirmed" : "closed"); changed = true; continue; }
            bool closing = r.CloseRequestedAt != 0 && StopwatchDeadline.Now - r.CloseRequestedAt < 60000;
            if (!Win.IsWindowVisible(r.Handle) && !Win.IsIconic(r.Handle))
            {
                if (r.HiddenSince == 0)
                {
                    r.HiddenSince = StopwatchDeadline.Now;
                    r.HiddenToTray = !r.Automatic || (r.Presented &&
                        Win.GetWindow(r.Handle, 4) == IntPtr.Zero && (r.Canvas.TaskbarStyle & 0x80) == 0);
                    changed = true;
                }
                long elapsed = StopwatchDeadline.Now - r.HiddenSince;
                // Players can hide their main HWND instead of minimizing it.
                // Wait out a style change, then keep the binding in the dock.
                if (!closing && r.HiddenToTray)
                {
                    if (elapsed >= 1100 && StateChanged != null && hostCurrent && !Win.IsIconic(Host))
                    {
                        if (ObserveCanvasState(r, true)) changed = true;
                        if (canvasItems.Any(i => i.Id == r.ObjectId) && !WaitForCanvasRestore(r))
                        {
                            r.HiddenSince = r.RestoringSince = StopwatchDeadline.Now;
                            Win.ShowWindowAsync(r.Handle, 4);
                        }
                    }
                }
                // Transient dialogs often hide on close and reuse the HWND.
                else if (elapsed >= (closing ? 500 : 2500))
                {
                    try
                    {
                        CanvasWindow.Restore(r);
                        CanvasWindow.RestoreBackdrop(r);
                    }
                    catch (InvalidOperationException) { if (Identity(r)) continue; }
                    Finish(r, "closed");
                    changed = true;
                }
                continue;
            }
            if (r.HiddenSince != 0) { r.HiddenSince = 0; r.HiddenToTray = false; changed = true; }
            if (hostCurrent && Win.ShellCloaked(r.Handle) && !Win.Current(r.Handle))
            {
                // Moving just this application to another desktop relinquishes
                // its card. Remove our clip without relocating the application.
                CanvasWindow.Restore(r);
                CanvasWindow.RestoreBackdrop(r);
                Finish(r, "left-in-windows");
                changed = true;
                continue;
            }
            if (ObserveCanvasState(r)) changed = true;
            if (changed) continue;
            Box raw; Rectangle frame;
            if (canvasShown.Contains(r.ObjectId) && canvasFrames.TryGetValue(r.ObjectId,out frame) &&
                (!Win.GetWindowRect(r.Handle,out raw) || Win.IsIconic(r.Handle) ||
                 ((raw.Rectangle != frame || !CanvasWindow.RegionIntact(r)) && ReadyToMove(r)))) changed = true;
            CanvasMirror mirror;
            if (mirrors.TryGetValue(r.ObjectId, out mirror) &&
                (!CanMirror(r) || (!canvasShown.Contains(r.ObjectId) && !CanvasWindow.Parked(r)) ||
                 (!r.IconParked && (Win.IsIconic(r.Handle) || !Win.GetClientRect(r.Handle, out raw) ||
                                    raw.Rectangle.Size != mirror.Client)))) changed = true;
            if (!canvasShown.Contains(r.ObjectId) && (Win.GetProp(r.Handle, r.Tag + ".Layer") != IntPtr.Zero ||
                r.ParkByPosition) &&
                !CanvasWindow.Parked(r)) changed = true;
        }
        IntPtr foreground = Win.GetForegroundWindow();
        var focused = FocusedCanvas(foreground);
        IntPtr fg = focused == null ? foreground : focused.Handle;
        bool buttonDown = Win.GetAsyncKeyState(1) < 0;
        if (!buttonDown) nativeDrag = false;
        else if ((focused != null && canvasShown.Contains(focused.ObjectId)) ||
                 journal.Windows.Any(w => w.Handle == lastFocus && canvasShown.Contains(w.ObjectId))) nativeDrag = true;
        bool hostAvailable = hostCurrent && Win.IsWindowVisible(Host) && !Win.IsIconic(Host) && Permitted();
        if (hostAvailable && foreground == IntPtr.Zero) hostAvailable = Win.DesktopReady();
        bool canRetain = hostAvailable && canvasVisible && (canvasShown.Count != 0 || mirrors.Count != 0) && canvasItems.Length != 0;
        // USER32 can report no foreground between two valid activation events.
        // Keep existing surfaces during this gap without attempting to promote them.
        bool retain = handoff.KeepShown(canRetain, foreground, StopwatchDeadline.Now);
        if (!changed && canRetain && nativeDrag && buttonDown && Win.IsDragImage(foreground)) return new string[0];
        // Focus and visibility are independent. Keep the canvas group in its
        // existing Z band behind other apps, including during a slow launch.
        bool active = hostAvailable && !Win.ShellCloaked(Host);
        // During a temporary zoom the visible projection still belongs to its
        // editor. Let an outside click finish activating its own window.
        if (zoomEditor != null && (!active || (!retain && foreground != zoomEditor.Handle)))
        {
            zoomEditor = null;
            changed = true;
        }
        var current = HostOrigin();
        var bounds = PlaneBounds(current);
        if (mapPlane.Bounds != bounds) changed = true;
        if (retain && !changed && current == observedOrigin)
        {
            lastFocus = IntPtr.Zero;
            return new string[0];
        }
        bool focusChanged = lastFocus != fg;
        bool locate = ActivatedViaTaskbar(focused, foreground, buttonDown) ||
            ActivatedViaSwitcher(focused, buttonDown);
        if (locating != null && (locating != focused || locateUntil <= StopwatchDeadline.Now))
        {
            locating = null;
            changed = true;
        }
        if (!changed && active && !retain && (canvasShown.Count > 0 || mirrors.Count > 0 || miniatures.Count > 0) && !buttonDown)
        {
            var above = AboveWindow(Host);
            changed = journal.Windows.Any(w => canvasShown.Contains(w.ObjectId) && !above.Contains(w.Handle)) ||
                      (plane.Visible && !above.Contains(plane.Handle)) ||
                      (clientEdges.Visible && !above.Contains(clientEdges.Handle)) ||
                      (mapPlane.Visible && !above.Contains(mapPlane.Handle)) ||
                      CaptionWindows.Any(c => c.Showing && !above.Contains(c.Handle)) ||
                      journal.Windows.Any(w => miniatures.ContainsKey(w.ObjectId) && (!CanMirror(w) || !Win.IsWindowVisible(w.Handle)));
        }
        bool enabled = Win.IsWindowEnabled(Host);
        if (!changed && active == canvasVisible && current == observedOrigin && !locate && enabled == hostEnabled &&
            (!focusChanged || (!fullscreen && focused == null && foreground != Host)))
        {
            lastFocus = fg;
            return new string[0];
        }
        hostEnabled = enabled;
        if (focused != null && StateChanged != null && (locate || (focusChanged && !LocatedFromMinimize(focused))))
        {
            if (locate)
            {
                BeginLocate(focused);
                taskbarPress = -1;
                if (Win.IsIconic(Host)) Win.ShowWindowAsync(Host, 9);
            }
            StateChanged(focused.ObjectId, locate ? "locate" : "focused");
        }
        lastFocus = fg;
        canvasVisible = active;
        observedOrigin = current;
        var missing = new List<string>();
        var shown = new HashSet<string>();
        bool previewFocused = false;
        var slots = new Dictionary<string,CanvasItem>();
        var scaled = new HashSet<string>();
        HashSet<Record> handovers = null;
        Action resumeClients = null;
        var offset = new Point(current.X - syncOrigin.X, current.Y - syncOrigin.Y);
        var moves = new CanvasMoves();
        // Projection, controls and miniature slots use the same enrollment lookup.
        var records = journal.Windows.ToDictionary(r => r.ObjectId);
        bool starting = scaleFrame && active && !retain && !scalingProjection;
        scalingProjection = starting || (scalingProjection && active && canvasItems.Any(item => item.Moving && item.Mirror));
        // A host resize does not change the local origin of a crop which
        // still fits. Rebasing it at (0,0) can expose a frame at the titlebar.
        if (!active || bounds.Location != current)
            projectionFrame = Rectangle.Empty;
        mapPlane.Bounds = bounds;
        var area = projectionFrame;
        area.Offset(current);
        bool overview = canvasItems.Length > 1 && !ProjectingWidgets && bounds.Location == current &&
            area.Contains(bounds) && !scalingProjection && canvasItems.All(item => item.Mirror);
        var destination = area.Width > 0 && (overview || bounds.Contains(area)) ? area : bounds;
        // A live window near an edge can still get its pixels from this
        // plane. Exchange the destination and its contents together whenever
        // we switch between host, cropped and padded coordinates.
        bool rebase = active && !retain && plane.Bounds.Location != destination.Location &&
            (plane.Bounds == bounds || destination == bounds || plane.Bounds.Contains(bounds) != overview);
        CanvasPlane previousFrame = null;
        // A stationary window can split into many DWM bands when navigation
        // appears. Build the cutouts offscreen before replacing its old body.
        if (plane.Visible && (rebase || scaleFrame && scalingProjection ||
            !overview && active && !retain && changed && plane.NeedsCutoutSwap(canvasItems)))
            previousFrame = PrepareNext(ref plane, ref sparePlane, destination);
        else if (!scalingProjection && sparePlane != null && sparePlane.Mirrors.Count != 0)
            sparePlane.Clear();
        var previousOrigin = plane.Bounds.Location;
        plane.Bounds = destination;
        if (active) plane.PrepareNames(canvasItems, records);
        var allowed = CanvasBounds(bounds, current);
        bool sliding = overview && previousFrame == null && plane.Visible && previousOrigin != destination.Location;
        var beforeMove = allowed;
        beforeMove.Offset(destination.X - previousOrigin.X, destination.Y - previousOrigin.Y);
        var shadowArea = CanvasWindow.ShadowArea(Host, allowed);
        // Post independent first-fit requests before sampling the thumbnails.
        // A later WM_SIZE is picked up by the mirror.Client check on the next tick.
        if (active && !retain && canvasItems.Length > 1)
        foreach (var item in canvasItems)
        {
            Record client;
            if (!item.Mirror || item.Maximized || item.Moving || !records.TryGetValue(item.Id, out client) ||
                client.Presented || client.Enrolling || client.Canvas == null || client.HiddenSince != 0 ||
                client.GroupedView != null || !Identity(client) || Win.IsIconic(client.Handle) || Win.IsZoomed(client.Handle) ||
                !CanvasWindow.Parked(client) || !CanMirror(client)) continue;
            try { CanvasWindow.ResizeProjectedClient(client, item, true); }
            catch (InvalidOperationException) { /* Recheck identity and geometry during presentation. */ }
        }
        for (int index = canvasItems.Length - 1; index >= 0; index--)
        {
            if ((index & 3) == 0) ServiceNavigationInput();
            var item = canvasItems[index];
            Record r;
            if (!records.TryGetValue(item.Id, out r) || !Identity(r)) { missing.Add(item.Id); continue; }
            if (retain && !canvasShown.Contains(item.Id) && !reflected.Contains(item.Id)) continue;
            try
            {
                if (r.Canvas == null)
                {
                    RequireLive(r);
                    if (Win.Eligible(r.Handle, HostPid) == null || Win.IsHungAppWindow(r.Handle)) throw new InvalidOperationException("window-unavailable");
                    EnrollCanvas(r.Handle);
                }
                if (!active) continue;
                if (r.HiddenSince != 0)
                {
                    if (r.RestoringSince != 0) restoring.Add(r.ObjectId);
                    continue;
                }
                if (WaitForCanvasRestore(r)) continue;
                var target = item.Rect;
                target.Offset(offset);
                var clip = item.Clip;
                clip.Offset(offset);
                clip.Intersect(allowed);
                clip.Intersect(target);
                if (clip.Width <= 0 || clip.Height <= 0) continue;
                // A guarded input client already has a clipped compositor
                // backing. Keep both in the same move batch through an edge.
                bool movingGuard = item.Moving && r.FrameGuarded && canvasShown.Contains(item.Id) &&
                    r.Canvas.LayerStyle == 0 && mirrors.ContainsKey(item.Id);
                bool scale = item.Mirror || (!item.Oversized && !movingGuard && !clip.Contains(target)) || (!enabled && pickerPress == null) ||
                    (item.Moving && reflected.Contains(item.Id));
                // Changes to a sibling (launch, drag, focus, occlusion) must not
                // reassign the region, invalidate the surface or resize this one.
                CanvasItem previous;
                Box actual;
                if (!scale && r.RestoringSince == 0 && liveSlots.TryGetValue(item.Id, out previous) &&
                    !Win.IsIconic(r.Handle) && !Win.IsZoomed(r.Handle) &&
                    Win.GetWindowRect(r.Handle, out actual) && canvasFrames[item.Id] == actual.Rectangle)
                {
                    int dx = item.Rect.X - previous.Rect.X, dy = item.Rect.Y - previous.Rect.Y;
                    if (previous.Rect.Size == item.Rect.Size && previous.Caption == item.Caption && previous.Maximized == item.Maximized)
                    {
                        var moved = actual.Rectangle;
                        moved.Offset(dx + offset.X - liveOffset.X, dy + offset.Y - liveOffset.Y);
                        // Changing an overlap must never move this HWND ahead
                        // of the other documents and their caption controls.
                        var localClip = clip;
                        localClip.Offset(-moved.X, -moved.Y);
                        bool guard = CanvasWindow.GuardFrame(r, item, target, clip, shadowArea);
                        bool shapeChanged = guard != r.FrameGuarded || !previous.SameShape(item, dx, dy) || localClip != r.AppliedClip ||
                            (!CanvasWindow.RegionIntact(r) && ReadyToMove(r));
                        if (shapeChanged)
                            CanvasWindow.ClipSurface(r, item, moved, target, clip, offset, shadowArea);
                        if (moved != actual.Rectangle) moves.Add(r.Handle, moved);
                        // The release can carry the last pointer delta. Only reveal the
                        // backing at that position after the HWND and caption arrive.
                        bool landing = previous.Moving && !item.Moving && moved != actual.Rectangle;
                        var backing = BackLiveSurface(r, item, target, clip, offset,
                            shapeChanged || previous.Moving != item.Moving, defer: landing);
                        if (landing && backing != null)
                            resumeClients += () => ResumeClient(r, item, backing, target, clip, missing);
                        canvasFrames[item.Id] = moved;
                        slots[item.Id] = item;
                        shown.Add(item.Id);
                        continue;
                    }
                }
                // A deliberate temporary maximize is the only time the canvas
                // substitutes its own size for the stored card. Undo it even
                // when returning directly to a scaled overview.
                if (item.Maximized && !r.BeforeMaximize.HasValue && !Win.IsIconic(r.Handle))
                    r.BeforeMaximize = Win.Bounds(r.Handle).Window.Rectangle;
                bool ready = scale && r.IconParked && CanvasWindow.Parked(r) || ClientReady(r);
                if (!ready) scale = true;
                bool panRestore = ready && scale && !item.Maximized && r.BeforeMaximize.HasValue &&
                    item.Moving && item.Mirror && clip.Contains(target) && canvasShown.Contains(item.Id) &&
                    Math.Abs(item.Content.Width - target.Width) <= 1 && Math.Abs(item.Content.Height - target.Height) <= 1;
                if (ready && !item.Maximized && r.BeforeMaximize.HasValue)
                {
                    var before = r.BeforeMaximize.Value;
                    if (scale && !panRestore)
                    {
                        CanvasWindow.Hide(r);
                        if (!Win.SetWindowPos(r.Handle, IntPtr.Zero, before.X, before.Y, before.Width, before.Height, 0x0014))
                            throw new InvalidOperationException("window-position-unconfirmed");
                    }
                    r.BeforeMaximize = null;
                }
                if (!scale || panRestore)
                {
                    r.QueuedMove = Rectangle.Empty;
                    long start = StopwatchDeadline.Now;
                    bool grow;
                    var resize = PrepareMaximize(r, item, offset, out grow);
                    var frame = CanvasWindow.Layout(r, item, offset, allowed, shadowArea, grow ? null : resize);
                    // A slow renderer can block a grouped move even after a successful
                    // liveness probe. Use its existing DWM surface while enrolled.
                    const int slowPlacementMs = 24;
                    if (resize == null && !frame.IsEmpty && !item.Moving && r.Canvas.LayerStyle == 0 &&
                        StopwatchDeadline.Now - start >= slowPlacementMs)
                        r.SlowPlacement = true;
                    if (!frame.IsEmpty && panRestore)
                    {
                        // Win + middle exits maximize and starts a projection
                        // in one input. Hand over at the restored geometry.
                        liveSlots[item.Id] = item;
                        canvasFrames[item.Id] = frame;
                    }
                    else if (!frame.IsEmpty)
                    {
                        // Keep the projected document visible until the real
                        // caption is back above its input window.
                        bool returning = !item.Moving && reflected.Contains(item.Id) && CanvasWindow.Parked(r);
                        var cover = BackLiveSurface(r, item, target, clip, offset, true, !returning, grow ? resize : null);
                        if (returning && cover != null)
                            resumeClients += () => ResumeClient(r, item, cover, target, clip, missing);
                        canvasFrames[item.Id] = frame;
                        slots[item.Id] = item;
                        shown.Add(item.Id);
                        continue;
                    }
                }
                // The camera changes only the destination. Keep the application's
                // own viewport, including its text wrapping and scroll position.
                if (CanMirror(r))
                {
                    CanvasMirror mirror;
                    if (!mirrors.TryGetValue(item.Id, out mirror)) mirrors.Add(item.Id, mirror = new CanvasMirror(plane));
                    if (ready && scale && !item.Maximized && !canvasShown.Contains(item.Id))
                        CanvasWindow.ResizeProjectedClient(r, item);
                    // A parked window keeps one source shape across navigation,
                    // scale and rest. Changing its region can blank a GPU frame.
                    bool projecting = item.Mirror && ready && !canvasShown.Contains(item.Id);
                    mirror.Draw(r.Handle, target, clip, item, offset, projection: projecting ? r : null,
                        // Crop the outgoing edge before moving the surface. Only
                        // expose a newly arriving strip once it is inside the host.
                        defer: sliding ? !beforeMove.Contains(clip) :
                            item.Moving && plane.Visible && mirror.Visible && !canvasShown.Contains(item.Id));
                    if (mirror.Visible && canvasShown.Contains(item.Id) && liveSlots.TryGetValue(item.Id, out previous) &&
                        liveOffset == offset && (previous.SameShape(item, 0, 0) ||
                            (previousFrame != null && previous.SameSurface(item))))
                    {
                        if (handovers == null) handovers = new HashSet<Record>();
                        handovers.Add(r);
                    }
                    else
                    {
                        if (mirror.Visible && !plane.Visible && previousFrame == null) plane.Present(true);
                        if (!CanvasWindow.Hide(r, projecting)) DropMirror(item.Id);
                    }
                    if (item.ZoomPreview && r == zoomEditor && r == focused && mirror.Visible)
                        previewFocused = true;
                }
                else
                {
                    CanvasWindow.Hide(r);
                    DropMirror(item.Id);
                }
                scaled.Add(item.Id);
            }
            catch (Exception)
            {
                if (!restoring.Contains(item.Id)) missing.Add(item.Id);
            }
        }
        foreach (var r in journal.Windows.Where(w => w.Canvas != null && !w.Enrolling).ToArray())
        {
            if (!Identity(r))
            {
                records.Remove(r.ObjectId);
                Finish(r, Win.IsWindow(r.Handle) ? "unconfirmed" : "closed");
                continue;
            }
            if (!scaled.Contains(r.ObjectId))
            {
                if (!shown.Contains(r.ObjectId))
                {
                    DropMirror(r.ObjectId);
                    if (r.RestoringSince != 0 && !restoring.Contains(r.ObjectId)) r.RestoringSince = 0;
                    try { CanvasWindow.Hide(r); }
                    catch (InvalidOperationException) { missing.Add(r.ObjectId); }
                }
            }
        }
        reflected.Clear();
        reflected.UnionWith(scaled);
        bool refreshMap = active && mapPlane.Visible && mapItems.Length > 0 && canvasItems.Any(item => item.Moving);
        // A change of map scale must exchange its previews with the viewport
        // outline. Pure camera translation normally leaves the previews alone.
        CanvasPlane previousMap = null;
        if (refreshMap && !SameMap(displayedMap, mapItems))
            previousMap = PrepareNext(ref mapPlane, ref spareMap, bounds);
        else if (!refreshMap && spareMap != null && spareMap.Mirrors.Count != 0)
            spareMap.Clear();
        if (!refreshMap || previousMap != null) UpdateMiniatures(active, allowed, offset, records, refreshMap);
        if (active) PositionWidgets(current, allowed, moves);
        else EndPan();
        // The source mask can become visible before the destination moves.
        // Keep only the portion safe in both poses until the batch commits.
        bool cropEdges = sliding && canvasItems.Any(item => item.Outline != 0 &&
            !beforeMove.Contains(Rectangle.Inflate(item.Clip, item.Outline, item.Outline)));
        plane.SelectWindows(canvasItems, active ? shown : null, offset,
            cropEdges ? Rectangle.Intersect(allowed, beforeMove) : allowed);
        clientEdges.SelectClients(canvasItems, active ? shown : null, offset, allowed, moves);
        bool present = active && (plane.Outlines.Count != 0 || mirrors.Values.Any(m => m.Visible) || ProjectingWidgets);
        if (previousFrame != null) plane.Replace(previousFrame, present, moves);
        else plane.Present(present, moves);
        bool showMap = active && miniatures.Values.Any(m => m.Visible);
        if (previousMap != null) mapPlane.Replace(previousMap, showMap, moves);
        else mapPlane.Present(showMap, moves);
        // A live Win+wheel preview returning to 1:1 keeps its own caret.
        // Hidden clients and persistent overviews give the keyboard to the host.
        if (!previewFocused && !switching && active && enabled && focused != null && focused != locating &&
            foreground == focused.Handle &&
            !shown.Contains(focused.ObjectId) && !Win.IsIconic(foreground) &&
            foreground == Win.GetForegroundWindow())
            ActivateCanvasHost();
        liveSlots = slots;
        liveOffset = offset;
        if (active && !retain && (shown.Count != 0 || mirrors.Count != 0 || miniatures.Count != 0) && !Win.Topmost(Host) &&
            Win.GetForegroundWindow() == foreground)
        {
            if (focused != null && foreground == focused.Handle && shown.Contains(focused.ObjectId) &&
                (focusChanged || locate || !canvasShown.Contains(focused.ObjectId)))
                BringWorkspaceBehind(foreground);
            // Visible regions are already disjoint. No Z drift or global
            // reshuffle is needed on each frame of a pan or zoom.
            var above = AboveWindow(Host);
            foreach (var item in canvasItems)
            {
                if (!shown.Contains(item.Id)) continue;
                Record record;
                if (!records.TryGetValue(item.Id, out record)) continue;
                var hwnd = record.Handle;
                if (Win.Topmost(hwnd) || above.Contains(hwnd)) continue;
                PlaceAboveHost(hwnd);
            }
            if (clientEdges.Visible && !above.Contains(clientEdges.Handle)) PlaceAboveHost(clientEdges.Handle);
            if (present)
            {
                var behind = Win.GetWindow(Host, 3);
                if (!above.Contains(plane.Handle) || (shown.Count > 0 && behind != plane.Handle))
                    PlaceAboveHost(plane.Handle);
            }
            if (mapPlane.Visible && !above.Contains(mapPlane.Handle)) PlaceAboveHost(mapPlane.Handle);
        }
        bool workspaceActive = foreground == Host || focused != null || pickerPress != null;
        var pendingCaptions = UpdateCaptions(allowed, offset, (enabled || pickerPress != null) && active,
            workspaceActive, moves, handovers, records);
        // A hidden destination already holds the complete frame. Only
        // the single-plane fallback needs a presentation wait.
        if (scaleFrame && previousFrame == null) DwmFlush();
        if (scalingProjection) CommitMirrors(scaled, missing, true);
        moves.Commit();
        CommitMirrors(scaled, missing, false);
        if (cropEdges) plane.SelectWindows(canvasItems, active ? shown : null, offset, allowed);
        if (resumeClients != null) resumeClients();
        // Changing the viewport cutouts on live thumbnails can wait for DWM.
        // Commit the documents and their controls first, within this same frame.
        if (refreshMap && previousMap == null)
        {
            UpdateMiniatures(true, allowed, offset, records, true);
            mapPlane.Present(miniatures.Values.Any(m => m.Visible));
        }
        displayedMap = mapItems;
        if (handovers != null)
        {
            // Finish the stationary pose before transferring input. When the
            // camera is about to move, let all live clients leave together
            // before any one of their thumbnails changes size.
            ServiceNavigationInput();
            DwmFlush();
            ServiceNavigationInput();
            foreach (var r in handovers)
            {
                if (!Identity(r)) continue;
                CanvasMirror projected;
                mirrors.TryGetValue(r.ObjectId, out projected);
                try { if (!CanvasWindow.Hide(r, pending: projected)) DropMirror(r.ObjectId); }
                catch (InvalidOperationException) { missing.Add(r.ObjectId); }
            }
            if (canvasItems.Any(item => item.Moving && item.Mirror))
            {
                ServiceNavigationInput();
                DwmFlush();
            }
        }
        if (pendingCaptions != null) AttachCaptions(pendingCaptions, offset, workspaceActive);
        canvasBand.Clear();
        foreach (var record in journal.Windows)
        {
            bool live = shown.Contains(record.ObjectId);
            if (live) canvasBand.Add(record.Handle);
            if (fullscreen) FollowFullscreen(record, live);
            // A main window can minimize to tray while already outside the
            // viewport. Retain its binding until this enrollment ends.
            if (live || mirrors.ContainsKey(record.ObjectId)) record.Presented = true;
        }
        if (plane.Visible) canvasBand.Add(plane.Handle);
        if (clientEdges.Visible) canvasBand.Add(clientEdges.Handle);
        if (mapPlane.Visible) canvasBand.Add(mapPlane.Handle);
        if (widgets != null) canvasBand.Add(widgets.Handle);
        if (mapMarker != null) canvasBand.Add(mapMarker.Handle);
        if (selectionEdges != null) foreach (var edge in selectionEdges) canvasBand.Add(edge.Handle);
        foreach (var caption in CaptionWindows)
            if (caption.Showing) canvasBand.Add(caption.Handle);
        if (active && shown.Count != 0 && foreground == Host && Win.GetForegroundWindow() == Host)
            ExposeModalDialogs(shown);
        canvasShown = shown;
        if (locating != null && shown.Contains(locating.ObjectId)) locating = null;
        if (zoomReleased && zoomEditor != null && shown.Contains(zoomEditor.ObjectId)) zoomEditor = null;
        WatchCanvasClicks(zoomWheel != null || dropPress != null || journal.Windows.Any(r => r.Canvas != null));
        return missing.ToArray();
    }
    void ObserveCanvas(bool polling = false)
    {
        if (FinishHostMove()) return;
        // Each moving frame already checks all enrolled clients. Avoid a
        // second scan on the timer, but always handle activation and resize.
        if (polling && lastMotion != 0 && StopwatchDeadline.Now - lastMotion < 64 &&
            lastFocus == Host && canvasVisible && hostEnabled && Win.GetForegroundWindow() == Host &&
            Win.IsWindowEnabled(Host) && !Win.IsIconic(Host) && Win.IsWindowVisible(Host) &&
            HostOrigin() == observedOrigin && mapPlane.Bounds == PlaneBounds(observedOrigin, true)) return;
        // A polling tick can interrupt a system title drag. Move the window
        // group first and resume the full client scan when the pointer stops.
        if (canvasVisible && !presenting && Win.GetAsyncKeyState(1) < 0 && Win.GetForegroundWindow() == Host &&
            (hostTitlePressed || HostOrigin() != observedOrigin || StopwatchDeadline.Now - translatedAt < 90) && TranslateHost()) return;
        if (canvasItems.Length > 0 || journal.Windows.Any(w => w.Canvas != null))
            ApplyCanvas(false);
    }
    void DropCanvasViews(string id)
    {
        DropCaption(id);
        DropMiniature(id);
        DropMirror(id);
    }
    string RestoreCanvas(Record r, bool minimize, bool preserveDrop)
    {
        DropCanvasViews(r.ObjectId);
        return RestoreClient(r, minimize, preserveDrop);
    }
    string RestoreClient(Record r, bool minimize, bool preserveDrop)
    {
        if (!Identity(r)) return Win.IsWindow(r.Handle) ? "unconfirmed" : "closed";
        bool hidden = CanvasWindow.Parked(r);
        try
        {
            // Keep a hidden source transparent until it reaches its original
            // display and show state. Avoid flashing the last focused position.
            if (hidden) CanvasWindow.Taskbar(r.Handle, r.Canvas.TaskbarStyle);
            else CanvasWindow.Restore(r);
            if (preserveDrop && !hidden && canvasShown.Contains(r.ObjectId)) return "left-in-windows";
            if (minimize && r.HiddenToTray && !Win.IsWindowVisible(r.Handle)) return "restored";
            return RestorePlacement(r, minimize);
        }
        finally
        {
            if (Identity(r))
            {
                try { if (hidden) CanvasWindow.Restore(r); }
                finally { CanvasWindow.RestoreBackdrop(r); }
            }
        }
    }
    string RestorePlacement(Record r, bool minimize)
    {
        // Restore even after a host crash. This window retained its original
        // parent and its identity property for the entire session.
        var expected = r.Original;
        if (!minimize && Identity(r))
        {
            // A projected client can keep its original placement throughout.
            // Avoid a cross-process show/resize, especially for modal owners.
            CanvasWindow.ReturnSource(r);
            var current = Win.Position(r.Handle);
            if (current.Show == expected.Show && current.Normal.Rectangle == expected.Normal.Rectangle)
                return "restored";
        }
        if (!Win.DesktopReady() || !Wait(() => Identity(r) && Win.Current(r.Handle) && !Win.Busy(r.Handle, false)))
        {
            Console.Error.WriteLine("canvas-release desktopReady={0} current={1} busy={2}",
                                    Win.DesktopReady(),Win.Current(r.Handle),Win.Busy(r.Handle,false));
            return "left-in-windows";
        }
        if (minimize && !Win.Busy(r.Handle, allowNotices: true) && !Win.IsHungAppWindow(r.Handle))
        {
            // Set placement and show state together. This keeps the real restore
            // rectangle, including a maximized window's pre-maximize bounds.
            const int minimized = 2, maximized = 3, restoreToMaximized = 2;
            if (expected.Show == maximized) expected.Flags |= restoreToMaximized;
            expected.Show = minimized;
        }
        var placement = expected;
        if (placement.Show == 1) placement.Show = 4;
        if (!Win.SetWindowPlacement(r.Handle, ref placement)) return "unconfirmed";
        return Wait(() => Identity(r) && Same(Win.Position(r.Handle), expected)) ? "restored" : "unconfirmed";
    }
}
