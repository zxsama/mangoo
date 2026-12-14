using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using System.Threading.Tasks;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;

// Windows Graphics Capture enforces window isolation and display restrictions.
// Always dispose the per-request session, including a timeout before the first frame.
static class Preview
{
    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IItemInterop
    {
        [PreserveSig]
        int CreateForWindow(IntPtr window, ref Guid iid, out IntPtr item);
    }
    [DllImport("d3d11.dll")]
    static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, int flags, IntPtr levels,
                                        int count, int sdk, out IntPtr device, out int level,
                                        out IntPtr context);
    [DllImport("d3d11.dll")]
    static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr result);

    static IDirect3DDevice Device()
    {
        IntPtr d3d = IntPtr.Zero, ctx = IntPtr.Zero, dxgi = IntPtr.Zero, device = IntPtr.Zero;
        try
        {
            int level;
            Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7,
                                                          out d3d, out level, out ctx));
            Guid iid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3d, ref iid, out dxgi));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out device));
            return (IDirect3DDevice)Marshal.GetObjectForIUnknown(device);
        }
        finally
        {
            foreach (IntPtr p in new[] { device, dxgi, ctx, d3d })
                if (p != IntPtr.Zero)
                    Marshal.Release(p);
        }
    }
    static GraphicsCaptureItem Item(IntPtr h)
    {
        var factory = (IItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
        Guid iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        IntPtr p;
        Marshal.ThrowExceptionForHR(factory.CreateForWindow(h, ref iid, out p));
        try
        {
            return (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(p);
        }
        finally
        {
            Marshal.Release(p);
        }
    }
    // One JSON pipe message stays under JavaScriptSerializer's two-million-character limit.
    const int MaxEncodedBytes = 1024 * 1024;
    public const int MaxEdge = 4096;
    const int MaxPixels = 3840 * 2160;

    static readonly ImageCodecInfo Jpeg = Array.Find(ImageCodecInfo.GetImageEncoders(), c => c.FormatID == ImageFormat.Jpeg.Guid);

    // Window text and solid controls compress well as PNG; skip a potentially
    // full-size lossless allocation for large photos or rapidly changing video.
    static bool PreferPng(byte[] bgra, int width)
    {
        int stride = width * 4;
        int interval = Math.Max(4, (bgra.Length / 1024) & ~3);
        int samples = 0, repeats = 0;
        for (int p = stride + 4; p + 2 < bgra.Length; p += interval)
        {
            samples++;
            if ((bgra[p] == bgra[p-4] && bgra[p+1] == bgra[p-3] && bgra[p+2] == bgra[p-2]) ||
                (bgra[p] == bgra[p-stride] && bgra[p+1] == bgra[p-stride+1] && bgra[p+2] == bgra[p-stride+2]))
                repeats++;
        }
        return repeats * 2 >= samples;
    }

    static string EncodeFrame(Bitmap image, bool preferPng, CancellationToken token, out long jpegBytes)
    {
        jpegBytes = 0;
        using (var stream = new MemoryStream())
        {
            if (preferPng || (long)image.Width * image.Height <= 256 * 256)
            {
                image.Save(stream, ImageFormat.Png);
                token.ThrowIfCancellationRequested();
                if (stream.Length <= MaxEncodedBytes)
                    return "data:image/png;base64," + Convert.ToBase64String(stream.GetBuffer(), 0, (int)stream.Length);
                stream.SetLength(0);
            }
            using (var parameters = new EncoderParameters(1))
            {
                parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 92L);
                image.Save(stream, Jpeg, parameters);
            }
            token.ThrowIfCancellationRequested();
            jpegBytes = stream.Length;
            return jpegBytes <= MaxEncodedBytes
                ? "data:image/jpeg;base64," + Convert.ToBase64String(stream.GetBuffer(), 0, (int)jpegBytes)
                : null;
        }
    }

    static string Encode(byte[] pixels, int width, int height, int requestedWidth, int requestedHeight,
                         CancellationToken token)
    {
        var pin = GCHandle.Alloc(pixels, GCHandleType.Pinned);
        try
        {
            using (var source = new Bitmap(width, height, width * 4, PixelFormat.Format32bppRgb, pin.AddrOfPinnedObject()))
            {
                double scale = Math.Min(1, Math.Min((double)requestedWidth / width, (double)requestedHeight / height));
                scale = Math.Min(scale, Math.Sqrt((double)MaxPixels / ((long)width * height)));
                bool preferPng = PreferPng(pixels, width);
                for (int attempt = 0; attempt < 3; ++attempt)
                {
                    token.ThrowIfCancellationRequested();
                    int w = Math.Max(1, (int)Math.Floor(width * scale)), h = Math.Max(1, (int)Math.Floor(height * scale));
                    long bytes;
                    string data;
                    if (w == width && h == height)
                        data = EncodeFrame(source, preferPng && attempt == 0, token, out bytes);
                    else
                        using (var target = new Bitmap(w, h, PixelFormat.Format24bppRgb))
                        {
                            using (var graphics = Graphics.FromImage(target))
                            using (var sampling = new ImageAttributes())
                            {
                                sampling.SetWrapMode(WrapMode.TileFlipXY);
                                graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                                graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                                graphics.DrawImage(source, new Rectangle(0, 0, w, h), 0, 0, width, height, GraphicsUnit.Pixel, sampling);
                            }
                            data = EncodeFrame(target, preferPng && attempt == 0, token, out bytes);
                        }
                    if (data != null) return data;
                    scale *= Math.Min(.85, .9 * Math.Sqrt((double)MaxEncodedBytes / bytes));
                }
            }
        }
        finally { pin.Free(); }
        return null;
    }

    public static async Task<string> Once(IntPtr h, int requestedWidth, int requestedHeight, CancellationToken token)
    {
        try
        {
            if (Win.IsIconic(h) || !Win.IsWindowVisible(h) || !GraphicsCaptureSession.IsSupported())
                return null;
            var item = Item(h);
            var size = item.Size;
            if (size.Width < 1 || size.Height < 1 || (long)size.Width * size.Height > 12000000)
                return null;
            using (var device = Device()) using (var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
                                                     device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 1,
                                                     size)) using (var session =
                                                                       pool.CreateCaptureSession(item))
            {
                session.StartCapture();
                for (int i = 0; i < 35; ++i)
                {
                    token.ThrowIfCancellationRequested();
                    using (var frame = pool.TryGetNextFrame())
                    {
                        if (frame != null && frame.ContentSize.Width == size.Width &&
                            frame.ContentSize.Height == size.Height)
                        {
                            using (var pixels = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface)
                                                    .AsTask(token))
                            {
                                token.ThrowIfCancellationRequested();
                                byte[] raw = new byte[checked(size.Width * size.Height * 4)];
                                pixels.CopyToBuffer(raw.AsBuffer());
                                // Encoding must not delay the window thread's lease, close or input messages.
                                return await Task.Run(() => Encode(raw, size.Width, size.Height, requestedWidth,
                                                                   requestedHeight, token), token);
                            }
                        }
                    }
                    await Task.Delay(25, token);
                }
            }
        }
        catch (Exception)
        { /* A protected, closed or unavailable source has no preview. */
        }
        return null;
    }
}
