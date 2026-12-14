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
    public int LayerStyle;
    public uint LayerKey, LayerFlags;
    public byte LayerAlpha;
}

class CanvasItem
{
    public string Id;
    public bool Mirror, Maximized, ZoomPreview, Caption, Moving, Oversized, Minimap;
    public Rectangle Rect, Clip, Controls, Selection;
    public int Radius;
    public Size Content;
    public Rectangle[] Holes;
    public int[] HoleRadii;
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
    public bool SameShape(CanvasItem next, int dx, int dy, bool compareClip = true)
    {
        if (Maximized != next.Maximized || Caption != next.Caption || Radius != next.Radius || Holes.Length != next.Holes.Length) return false;
        if (!Translated(Rect, next.Rect, dx, dy) || (compareClip && !Translated(Clip, next.Clip, dx, dy))) return false;
        for (int i = 0; i < Holes.Length; i++)
            if (HoleRadii[i] != next.HoleRadii[i] || !Translated(Holes[i], next.Holes[i], dx, dy)) return false;
        return true;
    }
    public bool SameProjection(CanvasItem next, int dx, int dy, bool compareClip = true)
    {
        return Id == next.Id && Selection.IsEmpty == next.Selection.IsEmpty &&
            Mirror == next.Mirror && Moving == next.Moving && ZoomPreview == next.ZoomPreview &&
            Content == next.Content && Minimap == next.Minimap && Oversized == next.Oversized &&
            (Controls.IsEmpty ? next.Controls.IsEmpty : Translated(Controls, next.Controls, dx, dy)) &&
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
    [DllImport("gdi32.dll")] static extern IntPtr CreateRoundRectRgn(int left, int top, int right, int bottom, int width, int height);
    [DllImport("gdi32.dll")] static extern uint GetRegionData(IntPtr region, uint count, [Out] byte[] data);
    [DllImport("gdi32.dll")] static extern IntPtr ExtCreateRegion(IntPtr transform, uint count, byte[] data);
    [DllImport("gdi32.dll")] static extern int CombineRgn(IntPtr dest, IntPtr first, IntPtr second, int mode);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr handle);
    static IntPtr Region(Rectangle r) { return CreateRectRgn(r.Left, r.Top, r.Right, r.Bottom); }
    static IntPtr Round(Rectangle r, int radius)
    {
        int d = Math.Min(Math.Min(r.Width, r.Height), radius * 2);
        return d < 2 ? Region(r) : CreateRoundRectRgn(r.Left, r.Top, r.Right + 1, r.Bottom + 1, d, d);
    }
    public static void RoundMark(IntPtr handle, int size)
    {
        var region = Round(new Rectangle(0, 0, size, size), size / 2);
        if (region == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        Transfer(handle, region);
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
            int radius = Math.Max(3, (int)Math.Round(area.Height * .34));
            Combine(visible, Round(new Rectangle(-clip.X, -clip.Y, area.Width, area.Height), radius), 1);
        }
        catch { DeleteObject(visible); throw; }
        Transfer(handle, visible);
    }
    static IntPtr Shape(Rectangle surface, Rectangle clip, CanvasItem item, Point offset, bool roundedSource = false,
                        bool projectMark = false)
    {
        // Round the whole card before clipping. The viewport edge is a cut, not a new corner.
        var visible = Round(surface, roundedSource ? 0 : item.Radius);
        if (visible == IntPtr.Zero) throw new InvalidOperationException("window-region-unavailable");
        try
        {
            if (!clip.Contains(surface)) Combine(visible, Region(clip), 1);
            int count = item.Holes.Length - (projectMark ? 1 : 0);
            for (int i = 0; i < count; i++)
            {
                var cut = item.Holes[i];
                cut.Offset(offset);
                Combine(visible, Round(cut, item.HoleRadii[i]), 4);
            }
            return visible;
        }
        catch { DeleteObject(visible); throw; }
    }
    // DWM thumbnails ignore destination window regions. Use the very same
    // region as the live HWND and feed its visible bands to the compositor.
    public static Rectangle[] Pieces(Rectangle surface, Rectangle clip, CanvasItem item, Point offset,
                                     bool roundedSource = false, bool projectMark = false)
    {
        if ((roundedSource || item.Radius == 0) && item.Holes.Length == (projectMark ? 1 : 0)) return new[] { clip };
        var region = Shape(surface, clip, item, offset, roundedSource, projectMark);
        try
        {
            uint bytes = GetRegionData(region, 0, null);
            if (bytes < 32 || bytes > 32 + 256 * 16) throw new InvalidOperationException("mirror-too-fragmented");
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
        if (r.Canvas == null || Win.GetProp(r.Handle, r.Tag + ".Layer") == IntPtr.Zero || !Parked(r)) return false;
        int radius = Math.Max(1, (int)Math.Round((double)item.Radius * surface.Width / item.Rect.Width));
        var region = Round(surface, radius);
        if (region == IntPtr.Zero) return false;
        try
        {
            if (RegionMatches(r, window)) Combine(region, OriginalRegion(r.Canvas.Region), 1);
            if (SetWindowRgn(r.Handle, region, true) == 0) return false;
            region = IntPtr.Zero;
            r.RoundedSource = surface;
            return true;
        }
        finally { if (region != IntPtr.Zero) DeleteObject(region); }
    }
    static void Transfer(IntPtr h, IntPtr region)
    {
        // USER32 takes ownership of a successfully assigned region.
        if (SetWindowRgn(h, region, true) != 0) return;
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
    // DWM can draw a complete system frame outside a valid USER32 region.
    // Only disable a frame that was actually rendered. DWM exposes the
    // effective state but not the policy used to obtain it.
    static bool ClipFrame(Record r, bool clipped)
    {
        const int enabled = 1, policy = 2;
        var h = r.Handle;
        string key = r.Tag + ".Frame";
        bool owned = Win.GetProp(h, key) != IntPtr.Zero;
        if (!clipped && !owned) return true;
        int active;
        if (Win.DwmInt(h, enabled, out active, 4) != 0) return !owned;
        if (clipped)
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
        InvalidateClient(h);
    }
    public static void InvalidateClient(IntPtr h)
    {
        // Ask embedded CEF children to paint without clearing the surface.
        RedrawWindow(h, IntPtr.Zero, IntPtr.Zero, 0x0081); // INVALIDATE | ALLCHILDREN
    }
    public static bool Parked(Record r)
    {
        uint key, flags;
        byte alpha;
        return (Style(r.Handle, ExStyle) & Mask) == Mask &&
               GetLayeredWindowAttributes(r.Handle, out key, out alpha, out flags) && (flags & 2) != 0 && alpha == 0;
    }
    static bool SetOpacity(IntPtr h, byte opacity)
    {
        uint key, flags;
        byte current;
        return (GetLayeredWindowAttributes(h, out key, out current, out flags) && flags == 2 && current == opacity) ||
            SetLayeredWindowAttributes(h, 0, opacity, 2);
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
        if (item.Moving && !cut && r.Canvas.LayerStyle == 0 && Win.GetProp(h, r.Tag + ".Layer") != IntPtr.Zero &&
            (Style(h, ExStyle) & Mask) == Layered && SetOpacity(h, 255)) return;
        bool project = r.SlowPlacement || (cut && mirror != null &&
            (Win.GetProp(h, r.Tag + ".Backdrop") != IntPtr.Zero || CaptionCut(item, mirror.CaptionHeight, target, clip)));
        if (mirror != null && r.Canvas.LayerStyle == 0 && project)
        {
            string key = r.Tag + ".Layer";
            int style = Style(h, ExStyle);
            bool owned = Win.GetProp(h, key) != IntPtr.Zero;
            if (owned && (style & Mask) == Layered && SetOpacity(h, 1)) return;
            if (owned || ((style & Mask) == 0 && Win.SetProp(h, key, new IntPtr(1))))
            {
                SetStyle(h, ExStyle, (style | Layered) & ~Transparent);
                if ((Style(h, ExStyle) & Mask) == Layered && SetLayeredWindowAttributes(h, 0, 1, 2)) return;
            }
        }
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
    public static bool Hide(Record r, bool projecting = false)
    {
        var h = r.Handle;
        string key = r.Tag + ".Layer";
        bool owned = Win.GetProp(h, key) != IntPtr.Zero;
        if (owned && Parked(r))
        {
            if (!projecting && !r.RoundedSource.IsEmpty)
            {
                Transfer(h, SourceRegion(r));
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
        if (supported && (owned || Win.SetProp(h, key, new IntPtr(1))))
        {
            // Leave the source's taskbar identity intact. Its icon is also a
            // way back to an offscreen, collapsed or zoomed-out document.
            SetStyle(h, ExStyle, style | Mask);
            if (SetLayeredWindowAttributes(h, 0, 0, 2) && Parked(r))
            {
                ClipBackdrop(r, true);
                Transfer(h, SourceRegion(r));
                if (!Win.IsIconic(h)) InvalidateClient(h);
                return true;
            }
            Reveal(r);
        }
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
    public static Rectangle Layout(Record r, CanvasItem item, Point offset, Rectangle allowed, Rectangle shadowArea)
    {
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
        if (Win.FixedSize(bounds))
        {
            if (Math.Abs(target.Width - client.Width) > 1 || Math.Abs(target.Height - client.Height) > 1)
                return Rectangle.Empty;
            target.Size = client.Size;
        }
        int x = target.X - (client.Left - raw.Left), y = target.Y - (client.Top - raw.Top);
        int width = target.Width + raw.Rectangle.Width - client.Width;
        int height = target.Height + raw.Rectangle.Height - client.Height;
        if (raw.Rectangle != new Rectangle(x, y, width, height) &&
            !Win.SetWindowPos(h, IntPtr.Zero, x, y, width, height, 0x0014))
            throw new InvalidOperationException("window-position-unconfirmed");
        var placed = Win.Bounds(h);
        raw = placed.Window;
        var clip = item.Clip;
        clip.Offset(offset);
        clip.Intersect(allowed);
        var coverage = clip;
        coverage.Inflate(1, 1); // Ignore independent rounding at fractional DPI.
        var surface = Win.CanvasBounds(h, placed, item.Caption);
        if ((!item.Oversized && !coverage.Contains(surface)) || !NearClient(surface, target))
            return Rectangle.Empty;
        r.ClientCaption = Win.ClientCaption(placed);
        ClipSurface(r, item, raw.Rectangle, surface, clip, offset, shadowArea);
        return raw.Rectangle;
    }
    public static void ClipSurface(Record r, CanvasItem item, Rectangle raw, Rectangle surface, Rectangle clip, Point offset,
                                   Rectangle shadowArea)
    {
        bool cropped = !clip.Contains(surface);
        r.FrameGuarded = cropped || !shadowArea.Contains(surface);
        r.AllowSystemFrame = item.Caption && !r.ClientCaption && !r.FrameGuarded &&
            item.Holes.Length == 0 && r.Canvas.Region == null;
        // A client reaching the top edge draws its own title. Restoring a
        // system frame underneath can make it discard the entire hit region.
        ClipFrame(r, r.FrameGuarded || r.ClientCaption);
        ClipBackdrop(r, r.FrameGuarded, CornerPreference);
        ClipBackdrop(r, item.Holes.Length > 0 || cropped);
        clip.Offset(-raw.Left, -raw.Top);
        surface.Offset(-raw.Left, -raw.Top);
        var visible = Shape(surface, clip, item, new Point(offset.X - raw.Left, offset.Y - raw.Top));
        try
        {
            if (RegionMatches(r, raw.Size)) Combine(visible, OriginalRegion(r.Canvas.Region), 1);
            Box bounds;
            if (GetRgnBox(visible, out bounds) == 0) throw new InvalidOperationException("window-region-unavailable");
            r.AppliedClip = clip;
            r.AppliedRegion = bounds.Rectangle;
        }
        catch { DeleteObject(visible); throw; }
        Transfer(r.Handle, visible);
        r.RoundedSource = Rectangle.Empty;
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
    readonly CanvasPlane plane = new CanvasPlane();
    readonly CanvasPlane mapPlane = new CanvasPlane();
    Rectangle projectionFrame;
    bool translatedProjection, scalingProjection;
    long lastMotion;
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    // DWM_TIMING_INFO is packed. Read through qpcVBlank and reserve
    // the remaining counters so the native call receives the full structure.
    const int TimingBytes = 292;
    [StructLayout(LayoutKind.Sequential, Pack = 1, Size = TimingBytes)]
    struct CompositionTiming
    {
        public uint Size, RefreshNumerator, RefreshDenominator;
        public long Period;
        public uint ComposeNumerator, ComposeDenominator;
        public long VBlank;
    }
    [DllImport("dwmapi.dll")]
    static extern int DwmGetCompositionTimingInfo(IntPtr window, ref CompositionTiming timing);
    long lastBlank;
    bool RecordRefresh()
    {
        var timing = new CompositionTiming { Size = TimingBytes };
        if (DwmGetCompositionTimingInfo(IntPtr.Zero, ref timing) != 0 || timing.Period <= 0 || timing.VBlank <= 0)
            return false;
        bool repeat = timing.VBlank == lastBlank;
        lastBlank = timing.VBlank;
        return repeat;
    }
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
    // Windows briefly raises the shell above its editors on activation. Keep
    // the same clipped DWM visual behind the input window during that frame.
    CanvasMirror BackLiveSurface(Record r, CanvasItem item, Rectangle target, Rectangle clip, Point offset,
                                 bool shapeChanged, bool reveal = true)
    {
        CanvasMirror mirror = null;
        // A moving, fully visible HWND already supplies every pixel. A second
        // copy underneath can advance before the system finishes moving it.
        if (item.Moving && item.Holes.Length == 0 && clip.Contains(target))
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
                mirror.Draw(r.Handle, target, clip, item, offset);
                if (!mirror.Visible) mirror = null;
            }
            catch (InvalidOperationException) { mirror = null; }
        }
        if (mirror == null) DropMirror(item.Id);
        if (mirror == null || (shapeChanged && reveal)) CanvasWindow.PresentLive(r, item, mirror, target, clip);
        return mirror;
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
    IntPtr OnCanvasMouse(int code, IntPtr message, IntPtr data)
    {
        if (code == 0 && message.ToInt32() == 0x0201)
        {
            hostTitlePressed = hostMoveCanceled = false;
            dragFrom = dragStart = Rectangle.Empty;
            dragReleaseUntil = 0;
        }
        if (code == 0 && message.ToInt32() == 0x0202)
        {
            if (pendingInput && DispatchCanvas != null)
                DispatchCanvas(FinishInputPositions);
            hostTitlePressed = false;
            if (!dragFrom.IsEmpty) dragReleaseUntil = StopwatchDeadline.Now + 150;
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
                hostTitlePressed = true;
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
            if (canvasBand.Contains(h)) last = h;
            else if (Win.IsWindowVisible(h) && !Win.IsIconic(h) && !Win.ShellCloaked(h))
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
    public IEnumerable<Candidate> WindowChoices(HashSet<string> layoutKeys, bool canvas = false, bool savedOnly = false)
    {
        // Reopening a layout only needs exact instances. Avoid a process and
        // Shell-folder lookup for every unrelated application on the desktop.
        Func<IntPtr,bool> matches = null;
        if (savedOnly) matches = delegate(IntPtr h) {
            int pid;
            long started;
            return Permitted() && Win.IsExternalFrame(h, HostPid, out pid) &&
                   Win.ProcessStarted(pid, out started) && layoutKeys.Contains(InstanceKey(started, pid, h.ToInt64()));
        };
        var candidates = Win.Candidates(HostPid, canvas, matches).ToDictionary(c => c.Handle);
        foreach (var r in journal.Windows.Where(w => w.Canvas != null && Identity(w) && Win.Current(w.Handle)))
        {
            Candidate candidate;
            if (candidates.TryGetValue(r.Handle, out candidate)) candidate.Collected = true;
            else if (Win.IsWindowVisible(r.Handle))
                candidates.Add(r.Handle, new Candidate { Handle=r.Handle, Pid=r.Pid, Started=r.Started,
                                                        Title=r.Title, App=r.App, Collected=true });
        }
        if (canvas) MergeGroupedFolders(candidates);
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
        CanvasWindow.Hide(r);
        // An iconic window has no usable client rectangle. Measure the real
        // restored client behind the empty region before creating its card.
        // A saved card already has a layout. Keep it minimized until it enters
        // the viewport, so rejoining distant windows needn't wake each one.
        if (measure && r.OriginalContentSize == null && Win.IsIconic(r.Handle))
        {
            Win.ShowWindowAsync(r.Handle, 4);
            Rectangle previous = Rectangle.Empty;
            if (Wait(() => {
                if (!Identity(r) || Win.IsIconic(r.Handle)) return false;
                var current = Win.Bounds(r.Handle);
                bool stable = current.Client.Rectangle == previous && previous.Width > 0 && previous.Height > 0 &&
                              Screen.AllScreens.Any(s => s.Bounds.IntersectsWith(current.Window.Rectangle));
                previous = current.Client.Rectangle;
                return stable;
            }))
            {
                r.OriginalContentSize = Win.OriginalContentSize(r.Handle);
                Save();
            }
        }
    }
    public async Task<bool> FocusCanvas(Record r)
    {
        RequireLive(r);
        if (r.Canvas == null || !canvasShown.Contains(r.ObjectId) || !canvasVisible || Win.IsIconic(Host))
            throw new InvalidOperationException("window-outside-workspace");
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
    Rectangle dragStart, dragFrom, dragTo;
    long dragReleaseUntil;
    public bool MoveHost(Rectangle target)
    {
        Box raw;
        int pid;
        if (hostMoveCanceled || fullscreen || hostLocationHook == IntPtr.Zero || Win.GetForegroundWindow() != Host ||
            Win.GetWindowThreadProcessId(Host, out pid) == 0 || pid != HostPid || Win.IsZoomed(Host) ||
            !Win.IsWindowEnabled(Host) || !Win.GetWindowRect(Host, out raw) ||
            Math.Abs(raw.Rectangle.Width - target.Width) > 1 || Math.Abs(raw.Rectangle.Height - target.Height) > 1 ||
            (!displayArea.IntersectsWith(target) && !SharedDesktop(target)))
            return false;
        target.Size = raw.Rectangle.Size;
        if (!TranslateHost(target)) return false;
        if (hostTitlePressed && dragStart.IsEmpty) dragStart = raw.Rectangle;
        // A duplicate request can arrive while the last physical move is
        // being acknowledged. It must not erase the release correction.
        if (target != raw.Rectangle) dragFrom = raw.Rectangle;
        else if (target != dragTo) dragFrom = Rectangle.Empty;
        dragTo = target;
        return true;
    }
    // Windows can replay the preceding rectangle after a drag. Only correct
    // a known move, preserving the press position on Escape and any OS snap.
    public bool FinishHostMove()
    {
        Box raw;
        if (presenting || !canvasVisible || fullscreen || StopwatchDeadline.Now >= dragReleaseUntil ||
            Win.GetForegroundWindow() != Host || Win.IsZoomed(Host) || Win.IsIconic(Host) ||
            !Win.GetWindowRect(Host, out raw)) return false;
        var destination = hostMoveCanceled ? dragStart : dragTo;
        bool echo = raw.Rectangle == dragFrom || (hostMoveCanceled && raw.Rectangle == dragTo);
        if (!echo || destination.IsEmpty || raw.Rectangle.Size != destination.Size || raw.Rectangle == destination)
            return false;
        if (!hostMoveCanceled) dragFrom = Rectangle.Empty;
        return Win.SetWindowPos(Host, IntPtr.Zero, destination.X, destination.Y, 0, 0, 0x0215);
    }
    // EndDeferWindowPos waits for every recipient. Probe once per busy
    // thread per retry interval, including when several windows share it.
    readonly Dictionary<uint,long> retryMove = new Dictionary<uint,long>();
    bool ReadyToMove(Record r)
    {
        int pid;
        var thread = Win.GetWindowThreadProcessId(r.Handle, out pid);
        if (thread == 0 || pid != r.Pid) return false;
        long retry;
        bool delayed = retryMove.TryGetValue(thread, out retry);
        if (delayed && StopwatchDeadline.Now < retry) return false;
        IntPtr reply;
        const int blockAndAbortIfHung = 3;
        if (Win.SendMessageTimeout(r.Handle, 0, IntPtr.Zero, IntPtr.Zero, blockAndAbortIfHung, delayed ? 2 : 4, out reply) != IntPtr.Zero)
        {
            retryMove.Remove(thread);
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
        if (dragging && !r.QueuedMove.IsEmpty &&
            (!Win.GetWindowRect(r.Handle, out current) || current.Rectangle != r.QueuedMove)) return;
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
        if (target.HasValue)
        {
            Box frame;
            if (origin != observedOrigin || !Win.GetWindowRect(Host, out frame)) return false;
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
        // During a pause with the mouse held, only retry skipped UI threads.
        // Take a snapshot so every document on a recovered thread catches up.
        bool stationary = dx == 0 && dy == 0;
        if (stationary && (target.HasValue || retryMove.Count == 0 || !hostTitlePressed)) return true;
        var skipped = stationary ? new HashSet<uint>(retryMove.Keys) : null;
        if (!stationary && !target.HasValue && !hostMoveCanceled) dragFrom = Rectangle.Empty;
        var moves = new CanvasMoves();
        if (target.HasValue) moves.Add(Host, target.Value);
        if (!stationary && StopwatchDeadline.Now - translatedAt > 1000) retryMove.Clear();
        foreach (var r in journal.Windows)
        {
            Rectangle frame;
            if (!canvasShown.Contains(r.ObjectId) || !canvasFrames.TryGetValue(r.ObjectId, out frame) ||
                !Identity(r) || Win.IsIconic(r.Handle)) continue;
            int pid;
            if (stationary && !skipped.Contains(Win.GetWindowThreadProcessId(r.Handle, out pid))) continue;
            frame.Offset(dx, dy);
            canvasFrames[r.ObjectId] = frame;
            if (!stationary && r.SlowPlacement && Win.GetProp(r.Handle, r.Tag + ".Layer") != IntPtr.Zero)
                MoveInput(r, frame, hostTitlePressed && !hostMoveCanceled);
            else if (ReadyToMove(r)) moves.Add(r.Handle, frame);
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
        plane.Present(plane.Visible, moves);
        mapPlane.Present(mapPlane.Visible, moves);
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
    Rectangle PanProjection(CanvasItem[] items)
    {
        if (items.Length == 0) return Rectangle.Empty;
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
            if (!slot.Mirror) return Rectangle.Empty;
            if (moving)
            {
                var prior = canvasItems[i];
                if (!prior.Mirror || slot.Id != prior.Id || slot.Rect.Size != prior.Rect.Size ||
                    slot.Rect.X - prior.Rect.X != dx || slot.Rect.Y - prior.Rect.Y != dy) return Rectangle.Empty;
            }
            var visible = Rectangle.Intersect(slot.Rect, slot.Clip);
            if (visible.Width > 0 && visible.Height > 0)
                frame = frame.IsEmpty ? visible : Rectangle.Union(frame, visible);
        }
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
    // A zoom keeps the same DWM destination throughout the gesture. Moving
    // the plane itself is only valid for a translation at a constant scale.
    bool ScaleFrame(CanvasItem[] items)
    {
        if (!plane.Visible || !canvasVisible || restoring.Count != 0) return false;
        bool resizing = false;
        for (int i = 0; i < items.Length; i++)
        {
            var item = items[i];
            if (!item.Moving) continue;
            if (!item.Mirror || canvasShown.Contains(item.Id)) return false;
            // A pinned client can remain interactive and other documents may
            // cross the viewport edge during the same zoom.
            var prior = i < canvasItems.Length && canvasItems[i].Id == item.Id
                ? canvasItems[i] : Array.Find(canvasItems, candidate => candidate.Id == item.Id);
            if (prior != null && item.Rect.Size != prior.Rect.Size) resizing = true;
        }
        return resizing;
    }
    // The last input can skip the exact end pose. Finish that pose on the
    // common plane so the clients and strips can take over without moving.
    void SettleProjection(CanvasItem[] items)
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
        projectionFrame = ScaleProjection(pose);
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
        for (int i = 0; i < previews.Length; i++)
            if (!mapItems[i].SameProjection(previews[i], 0, 0)) return;
        if (Win.GetForegroundWindow() != Host || HostOrigin() != observedOrigin ||
            mapPlane.Bounds != PlaneBounds(observedOrigin, true)) return;
        frame.Offset(observedOrigin);
        var moves = new CanvasMoves();
        foreach (var caption in CaptionWindows) caption.Translate(dx, dy, moves);
        plane.Bounds = frame;
        plane.Present(true, moves);
        CommitTranslation(moves);
    }
    public object SyncCanvas(CanvasItem[] items, CanvasItem[] previews, bool clientRelative = false)
    {
        if (!Permitted() || !Win.DesktopReady()) throw new InvalidOperationException("lease-expired");
        syncOrigin = clientRelative ? Point.Empty : HostOrigin();
        SettleProjection(items);
        bool scaleFrame = ScaleFrame(items);
        // Transfer glass controls at the last stationary pose before
        // changing any document's scale.
        if (scaleFrame && !scalingProjection && canvasItems.Any(item => item.Moving && item.Mirror))
        {
            projectionFrame = ScaleProjection(items);
            ApplyCanvas(true, true);
        }
        var next = !clientRelative ? Rectangle.Empty :
            (scaleFrame || scalingProjection && items.Any(item => item.Moving)) ? ScaleProjection(items) : PanProjection(items);
        bool pan = !next.IsEmpty && !projectionFrame.IsEmpty &&
            items[0].Moving && next.Location != projectionFrame.Location;
        if (pan && translatedProjection) SlideProjection(next, items, previews);
        translatedProjection = pan;
        mapItems = previews;
        projectionFrame = next;
        canvasItems = items;
        var unavailable = ApplyCanvas(true, scaleFrame);
        lastMotion = items.Any(item => item.Moving) ? StopwatchDeadline.Now : 0;
        Box host;
        var hostFrame = clientRelative && canvasVisible && hostLocationHook != IntPtr.Zero &&
            (canvasShown.Count != 0 || plane.Visible || mapPlane.Visible) && Win.GetWindowRect(Host, out host)
            ? new { x = host.Left - observedOrigin.X, y = host.Top - observedOrigin.Y,
                    width = host.Rectangle.Width, height = host.Rectangle.Height } : null;
        return new { hostFrame, unavailable, mirrored = reflected.ToArray(), pending = restoring.ToArray(),
            projectedMarks = mirrors.Where(m => m.Value.HasMark).Select(m => m.Key).ToArray(),
            miniatures = miniatures.Where(m => m.Value.Visible).Select(m => m.Key).ToArray(),
            placeholders = reflected.Where(id => !mirrors.ContainsKey(id) && !restoring.Contains(id)).ToArray() };
    }
    bool ClientReady(Record r, bool scale)
    {
        bool show = Win.IsIconic(r.Handle) || (!scale && Win.IsZoomed(r.Handle));
        Box client;
        if (!show && Win.GetClientRect(r.Handle, out client) && client.Right > 0 && client.Bottom > 0)
        {
            if (r.RestoringSince != 0) CanvasWindow.InvalidateClient(r.Handle);
            r.RestoringSince = 0;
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
                else Win.ShowWindowAsync(r.Handle, 4);
            }
        }
        if (StopwatchDeadline.Now - r.RestoringSince >= 2500)
        {
            r.RestoringSince = 0;
            throw new InvalidOperationException("window-position-unconfirmed");
        }
        restoring.Add(r.ObjectId);
        return false;
    }
    Rectangle CanvasBounds(Rectangle bounds, Point origin)
    {
        int top = Math.Max(bounds.Top, Math.Min(bounds.Bottom, origin.Y + CanvasTop));
        return Rectangle.FromLTRB(bounds.Left, top, bounds.Right, bounds.Bottom);
    }
    string[] ApplyCanvas(bool changed, bool scaleFrame = false)
    {
        bool previous = presenting;
        presenting = true;
        try { return PresentCanvas(changed, scaleFrame); }
        finally { presenting = previous; }
    }
    string[] PresentCanvas(bool changed, bool scaleFrame)
    {
        if (restoring.Count > 0) changed = true;
        restoring.Clear();
        bool hostCurrent = Win.Current(Host);
        foreach (var r in journal.Windows.Where(w => w.Canvas != null).ToArray())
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
                (!CanMirror(r) || (!canvasShown.Contains(r.ObjectId) && !CanvasWindow.Parked(r)) || Win.IsIconic(r.Handle) ||
                 !Win.GetClientRect(r.Handle, out raw) || raw.Rectangle.Size != mirror.Client)) changed = true;
            if (!canvasShown.Contains(r.ObjectId) && Win.GetProp(r.Handle, r.Tag + ".Layer") != IntPtr.Zero &&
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
        plane.Bounds = area.Width > 0 && bounds.Contains(area) ? area : bounds;
        var allowed = CanvasBounds(bounds, current);
        var shadowArea = CanvasWindow.ShadowArea(Host, allowed);
        for (int index = canvasItems.Length - 1; index >= 0; index--)
        {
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
                bool scale = item.Mirror || (!item.Oversized && !clip.Contains(target)) || (!enabled && pickerPress == null) ||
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
                        bool guard = !clip.Contains(target) || !shadowArea.Contains(target);
                        bool shapeChanged = guard != r.FrameGuarded || !previous.SameShape(item, dx, dy) || localClip != r.AppliedClip ||
                            (!CanvasWindow.RegionIntact(r) && ReadyToMove(r));
                        if (shapeChanged)
                            CanvasWindow.ClipSurface(r, item, moved, target, clip, offset, shadowArea);
                        if (moved != actual.Rectangle) moves.Add(r.Handle, moved);
                        BackLiveSurface(r, item, target, clip, offset, shapeChanged || previous.Moving != item.Moving);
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
                bool ready = ClientReady(r, scale);
                if (!ready) scale = true;
                if (ready && !item.Maximized && r.BeforeMaximize.HasValue)
                {
                    var before = r.BeforeMaximize.Value;
                    if (scale)
                    {
                        CanvasWindow.Hide(r);
                        if (!Win.SetWindowPos(r.Handle, IntPtr.Zero, before.X, before.Y, before.Width, before.Height, 0x0014))
                            throw new InvalidOperationException("window-position-unconfirmed");
                    }
                    r.BeforeMaximize = null;
                }
                if (!scale)
                {
                    r.QueuedMove = Rectangle.Empty;
                    long start = StopwatchDeadline.Now;
                    var frame = CanvasWindow.Layout(r, item, offset, allowed, shadowArea);
                    // A slow renderer can block a grouped move even after a successful
                    // liveness probe. Use its existing DWM surface while enrolled.
                    const int slowPlacementMs = 24;
                    if (!frame.IsEmpty && !item.Moving && r.Canvas.LayerStyle == 0 && StopwatchDeadline.Now - start >= slowPlacementMs)
                        r.SlowPlacement = true;
                    if (!frame.IsEmpty)
                    {
                        // Keep the projected document visible until the real
                        // caption is back above its input window.
                        bool returning = !item.Moving && reflected.Contains(item.Id) && CanvasWindow.Parked(r);
                        var cover = BackLiveSurface(r, item, target, clip, offset, true, !returning);
                        if (returning && cover != null) resumeClients += () => {
                            try
                            {
                                if (Identity(r)) CanvasWindow.PresentLive(r, item, cover, target, clip);
                            }
                            catch (InvalidOperationException) { missing.Add(item.Id); }
                        };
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
                        mirror.ResizeClient(r.Handle, item.Content, item.Caption);
                    bool projecting = scalingProjection && item.Moving && item.Mirror && ready && !canvasShown.Contains(item.Id);
                    mirror.Draw(r.Handle, target, clip, item, offset, projection: projecting ? r : null,
                        defer: item.Moving && plane.Visible && mirror.Visible && !canvasShown.Contains(item.Id));
                    if (mirror.Visible && canvasShown.Contains(item.Id) && liveSlots.TryGetValue(item.Id, out previous) &&
                        liveOffset == offset && previous.SameShape(item, 0, 0))
                    {
                        if (handovers == null) handovers = new HashSet<Record>();
                        handovers.Add(r);
                    }
                    else
                    {
                        if (mirror.Visible && !plane.Visible) plane.Present(true);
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
        foreach (var r in journal.Windows.Where(w => w.Canvas != null).ToArray())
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
        if (!refreshMap) UpdateMiniatures(active, allowed, offset, records);
        plane.Present(active && mirrors.Values.Any(m => m.Visible), moves);
        mapPlane.Present(active && miniatures.Values.Any(m => m.Visible), moves);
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
            if (plane.Visible)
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
        // Let DWM finish the handoff or a previous scale in this refresh.
        // Waiting on every frame would halve the rate on slower compositors.
        if (starting || (scaleFrame && RecordRefresh()))
        {
            DwmFlush();
            // The first rescale can arrive in the same refresh as the handoff.
            if (starting) RecordRefresh();
        }
        moves.Commit();
        if (resumeClients != null) resumeClients();
        // Keep the main images next to the glass update. A menu or map
        // cutting into one document can require many small extra pieces.
        if (scalingProjection && scaled.Count > 1) CommitMirrors(scaled, missing, true);
        CommitMirrors(scaled, missing, false);
        // Changing the viewport cutouts on live thumbnails can wait for DWM.
        // Commit the documents and their controls first, within this same frame.
        if (refreshMap)
        {
            UpdateMiniatures(true, allowed, offset, records, true);
            mapPlane.Present(miniatures.Values.Any(m => m.Visible));
        }
        if (handovers != null)
        {
            // Finish the stationary pose before transferring input. When the
            // camera is about to move, let all live clients leave together
            // before any one of their thumbnails changes size.
            DwmFlush();
            foreach (var r in handovers)
            {
                if (!Identity(r)) continue;
                try { if (!CanvasWindow.Hide(r)) DropMirror(r.ObjectId); }
                catch (InvalidOperationException) { missing.Add(r.ObjectId); }
            }
            if (canvasItems.Any(item => item.Moving && item.Mirror)) DwmFlush();
        }
        if (pendingCaptions != null) AttachCaptions(pendingCaptions, offset, workspaceActive);
        canvasBand.Clear();
        foreach (var record in journal.Windows)
        {
            bool live = shown.Contains(record.ObjectId);
            if (live) canvasBand.Add(record.Handle);
            // A main window can minimize to tray while already outside the
            // viewport. Retain its binding until this enrollment ends.
            if (live || mirrors.ContainsKey(record.ObjectId)) record.Presented = true;
        }
        if (plane.Visible) canvasBand.Add(plane.Handle);
        if (mapPlane.Visible) canvasBand.Add(mapPlane.Handle);
        foreach (var caption in CaptionWindows)
            if (caption.Showing) canvasBand.Add(caption.Handle);
        if (active && shown.Count != 0 && foreground == Host && Win.GetForegroundWindow() == Host)
            ExposeModalDialogs(shown);
        canvasShown = shown;
        if (fullscreen)
            FollowFullscreen(active && focused != null && shown.Contains(focused.ObjectId) &&
                focused.Handle == Win.GetForegroundWindow() ? focused : null);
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
    string RestoreCanvas(Record r, bool minimize)
    {
        DropCaption(r.ObjectId);
        DropMiniature(r.ObjectId);
        DropMirror(r.ObjectId);
        if (!Identity(r)) return Win.IsWindow(r.Handle) ? "unconfirmed" : "closed";
        bool hidden = CanvasWindow.Parked(r);
        try
        {
            // Keep a hidden source transparent until it reaches its original
            // display and show state. Avoid flashing the last focused position.
            if (hidden) CanvasWindow.Taskbar(r.Handle, r.Canvas.TaskbarStyle);
            else CanvasWindow.Restore(r);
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
        if (!Win.DesktopReady() || !Wait(() => Identity(r) && Win.Current(r.Handle) && !Win.Busy(r.Handle, false)))
        {
            Console.Error.WriteLine("canvas-release desktopReady={0} current={1} busy={2}",
                                    Win.DesktopReady(),Win.Current(r.Handle),Win.Busy(r.Handle,false));
            return "left-in-windows";
        }
        var expected = r.Original;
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
