using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Tests the production WGC pipeline against a real window with a known one-pixel
// pattern. No screen or unrelated window is selected.
class PreviewFixture : Form
{
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr awareness);
    readonly string[] args;
    readonly List<object> observations = new List<object>();
    static int resultCode;
    PreviewFixture(string[] arguments)
    {
        args = arguments;
        Text = "Mangoo preview fidelity fixture";
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Location = Screen.PrimaryScreen.WorkingArea.Location + new Size(30, 30);
        AutoScaleMode = AutoScaleMode.None;
        ClientSize = new Size(1280, 800);
        BackColor = Color.White;
        DoubleBuffered = true;
        ShowInTaskbar = false;
        Shown += async (s, e) => {
            try {
                Refresh();
                await Task.Delay(300);
                await VerifyFrame("collected", args[1], 4096, 4096, true);
                await VerifyFrame("card-1x", args[1], 320, 200, false);
                await VerifyFrame("card-2x", args[1], 640, 400, false);
                if (args.Length > 2) await VerifyFrame("previous-version", args[2], 4096, 4096, false);
                WindowState = FormWindowState.Minimized;
                await Task.Delay(150);
                WindowState = FormWindowState.Normal;
                Refresh();
                await Task.Delay(250);
                await VerifyFrame("returned", args[1], 4096, 4096, true);
                File.WriteAllText(Path.Combine(args[0], "result.json"), new JavaScriptSerializer().Serialize(observations));
            } catch (Exception error) { Console.Error.WriteLine(error); resultCode = 1; }
            finally { Close(); }
        };
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        for (int x = 128; x < 640; x += 2) e.Graphics.FillRectangle(Brushes.Black, x, 120, 1, 240);
        using (var font = new Font("Segoe UI", 9, GraphicsUnit.Point))
            for (int j = 0; j < 8; j++)
                e.Graphics.DrawString("Mangoo   0123456789   Pixel-aligned window text", font, Brushes.Black, 128, 400 + j * 21);
    }
    async Task VerifyFrame(string label, string binary, int width, int height, bool full)
    {
        var method = Assembly.LoadFile(Path.GetFullPath(binary)).GetType("Preview", true).GetMethod("Once");
        using (var deadline = new CancellationTokenSource(4000))
        {
            object[] parameters = method.GetParameters().Length == 2 ? new object[] { Handle, deadline.Token } :
                                                                      new object[] { Handle, width, height, deadline.Token };
            string url = await (Task<string>)method.Invoke(null, parameters);
            if (url == null) throw new Exception(label + ": no WGC frame");
            byte[] bytes = Convert.FromBase64String(url.Substring(url.IndexOf(',') + 1));
            using (var stream = new MemoryStream(bytes))
            using (var bitmap = new Bitmap(stream))
            {
                // Sample at physical display resolution even when the image must be enlarged.
                double contrast = 0;
                int previous = 0;
                for (int x = 150; x < 550; x++) {
                    int value = bitmap.GetPixel(x * bitmap.Width / ClientSize.Width, 200 * bitmap.Height / ClientSize.Height).R;
                    if (x > 150) contrast += Math.Abs(value - previous);
                    previous = value;
                }
                contrast = Math.Round(contrast / (399 * 255), 4);
                if (bytes.Length > 1024 * 1024) throw new Exception("Exceeded frame budget");
                if (full && (bitmap.Size != ClientSize || contrast < .95))
                    throw new Exception(label + ": source detail lost: " + bitmap.Size + ", contrast=" + contrast);
                if (label.StartsWith("card-") && (bitmap.Width != width || bitmap.Height != height))
                    throw new Exception(label + ": unexpected output " + bitmap.Size);
                bitmap.Save(Path.Combine(args[0], label + ".png"), ImageFormat.Png);
                observations.Add(new { label, sourceWidth = ClientSize.Width, sourceHeight = ClientSize.Height,
                    requestedWidth = width, requestedHeight = height, width = bitmap.Width, height = bitmap.Height,
                    contrast, bytes = bytes.Length, type = url.Substring(5, url.IndexOf(';') - 5) });
            }
        }
    }
    [STAThread]
    static int Main(string[] args)
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Application.EnableVisualStyles();
        Application.Run(new PreviewFixture(args));
        return resultCode;
    }
}
