using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media.Imaging;

static class TargetIcon
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct FileInfo
    {
        public IntPtr Icon;
        public int Index;
        public uint Attributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)] public string TypeName;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SHGetFileInfo(string path, uint attributes, out FileInfo info, uint size, uint flags);
    [DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll", EntryPoint = "GetClassLongPtrW")]
    static extern IntPtr ClassIcon(IntPtr hwnd, int index);
    [DllImport("ole32.dll")]
    static extern int CoInitializeEx(IntPtr reserved, uint flags);
    [DllImport("ole32.dll")]
    static extern void CoUninitialize();

    static BitmapSource CopyIcon(IntPtr icon)
    {
        var image = Imaging.CreateBitmapSourceFromHIcon(icon, Int32Rect.Empty, BitmapSizeOptions.FromWidthAndHeight(32, 32));
        image.Freeze();
        return image;
    }

    static string Encode(BitmapSource image)
    {
        var png = new PngBitmapEncoder();
        png.Frames.Add(BitmapFrame.Create(image));
        using (var bytes = new MemoryStream())
        {
            png.Save(bytes);
            return Convert.ToBase64String(bytes.ToArray());
        }
    }

    // WM_GETICON and the class own their handles. Only frozen pixels cross threads.
    public static BitmapSource WindowImage(IntPtr hwnd)
    {
        try
        {
            IntPtr icon;
            bool responded = Win.SendMessageTimeout(hwnd, 0x7f, new IntPtr(1), IntPtr.Zero, 3, 12, out icon) != IntPtr.Zero;
            if (!responded) icon = IntPtr.Zero;
            if (icon == IntPtr.Zero) icon = ClassIcon(hwnd, -14);
            if (responded && icon == IntPtr.Zero && Win.SendMessageTimeout(hwnd, 0x7f, IntPtr.Zero, IntPtr.Zero, 3, 12, out icon) == IntPtr.Zero)
                icon = IntPtr.Zero;
            if (icon == IntPtr.Zero) icon = ClassIcon(hwnd, -34);
            return icon != IntPtr.Zero ? CopyIcon(icon) : null;
        }
        catch (NotSupportedException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (ExternalException) { return null; }
    }

    public static string Window(IntPtr hwnd, BitmapSource cached = null)
    {
        try
        {
            var image = cached != null && cached.IsFrozen && cached.PixelWidth <= 48 && cached.PixelHeight <= 48
                ? cached : WindowImage(hwnd);
            return image != null ? Encode(image) : null;
        }
        catch (NotSupportedException) { return null; }
        catch (IOException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (ExternalException) { return null; }
    }

    // Shell extensions can be slow. Never occupy the canvas dispatcher, or
    // monopolize worker threads while restoring a launcher with many entries.
    static readonly SemaphoreSlim slots = new SemaphoreSlim(2);
    public static async Task<string> Read(string path, Func<bool> permitted)
    {
        if (String.IsNullOrEmpty(path) || path.Length < 3 || path[1] != ':' || path[2] != '\\') return null;
        if (!await slots.WaitAsync(1200)) return null;
        try
        {
            return await Task.Run(() => permitted() ? ReadShellIcon(path) : null);
        }
        finally { slots.Release(); }
    }

    static string ReadShellIcon(string path)
    {
        if (CoInitializeEx(IntPtr.Zero, 0) < 0) return null;
        var info = new FileInfo();
        try
        {
            const uint SHGFI_ICON = 0x100;
            uint size = (uint)Marshal.SizeOf(typeof(FileInfo));
            if (SHGetFileInfo(path, 0, out info, size, SHGFI_ICON) == IntPtr.Zero) return null;
            // A cold shortcut handler can report success before its first HICON
            // is available. Retry once on this worker, never on the UI thread.
            if (info.Icon == IntPtr.Zero)
            {
                Thread.Sleep(35);
                if (SHGetFileInfo(path, 0, out info, size, SHGFI_ICON) == IntPtr.Zero ||
                    info.Icon == IntPtr.Zero) return null;
            }
            return Encode(CopyIcon(info.Icon));
        }
        finally
        {
            if (info.Icon != IntPtr.Zero) DestroyIcon(info.Icon);
            CoUninitialize();
        }
    }
}
