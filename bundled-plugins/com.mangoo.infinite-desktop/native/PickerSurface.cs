using System;
using System.Collections.Generic;
using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shell;

sealed class PickerTheme
{
    public Color Background, Light, End, Foreground, Muted, Accent, OnAccent, Selection, Control, Outline, Focus, Pointer, Scrollbar;
    public double ControlRadius, TightRadius, OverlayRadius, PointerRadius, PointerOpacity;
    public FontFamily Font;
    public bool Solid;

    static Color ColorToken(Dictionary<string, object> fields, string key, Color fallback)
    {
        object value;
        string hex = fields.TryGetValue(key, out value) ? value as string : null;
        uint rgb;
        if (hex == null || (hex.Length != 7 && hex.Length != 9) || hex[0] != '#' ||
            !UInt32.TryParse(hex.Substring(1), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out rgb))
            return fallback;
        if (hex.Length == 7) return Color.FromRgb((byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb);
        return Color.FromArgb((byte)rgb, (byte)(rgb >> 24), (byte)(rgb >> 16), (byte)(rgb >> 8));
    }
    static double NumberToken(Dictionary<string, object> fields, string key, double fallback, double max)
    {
        object value;
        double n;
        return fields.TryGetValue(key, out value) && Double.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture),
            NumberStyles.Float, CultureInfo.InvariantCulture, out n) && !Double.IsNaN(n) && !Double.IsInfinity(n)
            ? Math.Max(0, Math.Min(max, n)) : fallback;
    }
    public static PickerTheme FromRequest(Dictionary<string, object> request)
    {
        object obj;
        var fields = request.TryGetValue("theme", out obj) ? obj as Dictionary<string, object> : null;
        fields = fields ?? new Dictionary<string, object>();
        var theme = new PickerTheme();
        theme.Background = ColorToken(fields, "background", SystemColors.WindowColor);
        theme.Background.A = (byte)Math.Round(255 * NumberToken(fields, "opacity", 1, 1));
        theme.Light = ColorToken(fields, "light", theme.Background);
        theme.End = ColorToken(fields, "end", theme.Background);
        theme.Foreground = ColorToken(fields, "foreground", SystemColors.WindowTextColor);
        theme.Muted = ColorToken(fields, "muted", SystemColors.GrayTextColor);
        theme.Accent = ColorToken(fields, "accent", SystemColors.HighlightColor);
        theme.OnAccent = ColorToken(fields, "onAccent", SystemColors.HighlightTextColor);
        theme.Selection = ColorToken(fields, "selection", Color.FromArgb(48, theme.Accent.R, theme.Accent.G, theme.Accent.B));
        theme.Control = ColorToken(fields, "control", Colors.Transparent);
        theme.Outline = ColorToken(fields, "outline", SystemColors.ActiveBorderColor);
        theme.Focus = ColorToken(fields, "focus", theme.Accent);
        theme.Pointer = ColorToken(fields, "pointer", theme.Foreground);
        theme.Scrollbar = ColorToken(fields, "scrollbar", theme.Muted);
        theme.PointerOpacity = NumberToken(fields, "pointerOpacity", 0, 1);
        theme.PointerRadius = NumberToken(fields, "pointerRadius", 0, 400);
        theme.ControlRadius = NumberToken(fields, "controlRadius", 8, 32);
        theme.OverlayRadius = NumberToken(fields, "overlayRadius", 8, 32);
        theme.TightRadius = NumberToken(fields, "tightRadius", 4, 24);
        string fonts = fields.TryGetValue("fontFamily", out obj) ? obj as string : null;
        if (fonts == null || !System.Text.RegularExpressions.Regex.IsMatch(fonts, @"^[\p{L}\p{N} ,_-]{1,180}$"))
            fonts = "Segoe UI Variable, Segoe UI";
        // WPF does not resolve the browser's generic sans-serif family for Chinese text.
        theme.Font = new FontFamily(fonts + ", Microsoft YaHei UI, Microsoft YaHei, Noto Sans CJK SC");
        theme.Solid = fields.TryGetValue("reducedTransparency", out obj) && Object.Equals(obj, true);
        if (SystemParameters.HighContrast)
        {
            theme.Background = theme.Light = theme.End = SystemColors.WindowColor;
            theme.Foreground = theme.Muted = theme.Outline = theme.Focus = theme.Scrollbar = SystemColors.WindowTextColor;
            theme.Accent = SystemColors.HighlightColor;
            theme.OnAccent = SystemColors.HighlightTextColor;
            theme.Control = Colors.Transparent;
            theme.Selection = SystemColors.HighlightColor;
            theme.Solid = true;
        }
        return theme;
    }
}

// All modal and drop surfaces stay in the authenticated helper process. Only
// embedded, build-time XAML resources are loaded. No candidates cross the pipe.
class PickerSurface : Window
{
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
    [DllImport("dwmapi.dll")]
    static extern int DwmIsCompositionEnabled(out bool enabled);
    [DllImport("user32.dll")]
    static extern IntPtr DefWindowProcW(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    protected static extern uint GetDpiForWindow(IntPtr hwnd);

    static bool keepAcrylicWhenInactive = true;
    static event Action MaterialChanged;
    public static void SetKeepAcrylicWhenInactive(bool enabled)
    {
        if (enabled == keepAcrylicWhenInactive) return;
        keepAcrylicWhenInactive = enabled;
        if (MaterialChanged != null) MaterialChanged();
    }

    readonly PickerTheme theme;
    bool workspaceActive = true;
    int compactCorner = 3;
    protected void SetCompactEdge(IntPtr hwnd, bool atEdge)
    {
        // Forced system corners cast a second shadow outside the control's
        // input region. Keep the same button hit areas at the viewport edge.
        int corner = atEdge ? 0 : 3;
        if (corner == compactCorner) return;
        compactCorner = corner;
        DwmSetWindowAttribute(hwnd, 33, ref corner, 4);
    }
    Action refreshMaterial;

    // WPF templates are dispatcher-bound. A caption only needs these two styles
    // and four immutable paths. Each window still resolves its own theme brushes.
    [ThreadStatic] static ResourceDictionary captionResources;
    internal static ResourceDictionary CaptionResources()
    {
        if (captionResources != null) return captionResources;
        var icons = (ResourceDictionary)LoadEmbedded("PickerIcons.xaml");
        var styles = (ResourceDictionary)LoadEmbedded("PickerStyles.xaml");
        var result = new ResourceDictionary {
            { "QuietAction", styles["QuietAction"] }, { typeof(ToolTip), styles[typeof(ToolTip)] }
        };
        foreach (var name in new[] { "IconMinus", "IconArrowsOutSimple", "IconArrowsInSimple", "IconDotsThree" })
        {
            var shape = (Geometry)icons[name];
            if (!shape.IsFrozen) shape.Freeze();
            result.Add(name, shape);
        }
        return captionResources = result;
    }

    // Caption strips never take focus. Their material follows the active workspace.
    public void SetWorkspaceActive(bool active)
    {
        if (workspaceActive == active) return;
        workspaceActive = active;
        if (!keepAcrylicWhenInactive && refreshMaterial != null) refreshMaterial();
    }
    protected PickerSurface(PickerTheme theme, string title, double width, double height, bool floating = false)
    {
        this.theme = theme;
        Title = title;
        System.Windows.Automation.AutomationProperties.SetName(this, title);
        Width = width;
        Height = height;
        ShowInTaskbar = false;
        WindowStyle = WindowStyle.None;
        ResizeMode = ResizeMode.NoResize;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        Language = System.Windows.Markup.XmlLanguage.GetLanguage("zh-CN");
        FontFamily = theme.Font;
        FontSize = 13;
        UseLayoutRounding = true;
        SnapsToDevicePixels = true;
        TextOptions.SetTextFormattingMode(this, TextFormattingMode.Display);

        if (floating) Resources.MergedDictionaries.Add(CaptionResources());
        else
        {
            Resources.MergedDictionaries.Add((ResourceDictionary)LoadEmbedded("PickerIcons.xaml"));
            Resources.MergedDictionaries.Add((ResourceDictionary)LoadEmbedded("PickerStyles.xaml"));
        }
        Resources["ControlRadius"] = new CornerRadius(theme.ControlRadius);
        Resources["OverlayRadius"] = new CornerRadius(theme.OverlayRadius);
        Resources["TightRadius"] = new CornerRadius(theme.TightRadius);
        PutBrush("Text", theme.Foreground);
        PutBrush("Muted", theme.Muted);
        PutBrush("Scrollbar", theme.Scrollbar);
        PutBrush("Accent", theme.Accent);
        PutBrush("OnAccent", theme.OnAccent);
        PutBrush("Selection", theme.Selection);
        PutBrush("SelectedText", SystemParameters.HighContrast ? theme.OnAccent : theme.Foreground);
        PutBrush("SelectedDetail", SystemParameters.HighContrast ? theme.OnAccent : theme.Muted);
        PutBrush("SelectedIcon", SystemParameters.HighContrast ? theme.OnAccent : theme.Accent);
        PutBrush("Control", theme.Control);
        PutBrush("Outline", theme.Outline);
        PutBrush("Focus", theme.Focus);
        PutBrush("PopupFill", WithAlpha(theme.Background, 255));
        // Tooltips and edit menus live in separate popup HWNDs. They need
        // their own backdrop and cannot inherit the dialog's window material.
        var tooltip = new Style(typeof(ToolTip), (Style)Resources[typeof(ToolTip)]);
        tooltip.Setters.Add(new EventSetter(System.Windows.Controls.ToolTip.OpenedEvent, new RoutedEventHandler(StylePopup)));
        Resources[typeof(ToolTip)] = tooltip;
        if (!floating)
        {
            var editMenu = (ContextMenu)Resources["TextEditMenu"];
            editMenu.Resources.MergedDictionaries.Add(Resources);
            editMenu.Opened += StylePopup;
            editMenu.Opened += InitializeEditMenuHighlight;
            PreviewKeyDown += (s, e) =>
            {
                if (e.Key != Key.Escape) return;
                e.Handled = true;
                if (editMenu.IsOpen) editMenu.IsOpen = false;
                else Close();
            };
        }
        Foreground = (Brush)Resources["Text"];
        Background = new SolidColorBrush(WithAlpha(theme.Background, 255));
        WindowChrome.SetWindowChrome(this, new WindowChrome {
            CaptionHeight = floating ? 0 : 8, ResizeBorderThickness = new Thickness(0), GlassFrameThickness = new Thickness(-1),
            CornerRadius = new CornerRadius(0), UseAeroCaptionButtons = false
        });
        Loaded += (s, e) =>
        {
            var source = HwndSource.FromHwnd(new WindowInteropHelper(this).Handle);
            Action refresh = () => { if (!source.IsDisposed) Background = Backdrop(source, floating); };
            refreshMaterial = refresh;
            MaterialChanged += refresh;
            Closed += (sender, args) => MaterialChanged -= refresh;
            Activated += (sender, args) => { if (!keepAcrylicWhenInactive) refresh(); };
            Deactivated += (sender, args) => refresh();
            refresh();
            AttachHighlight(this, Content as UIElement);
        };
    }

    static Color WithAlpha(Color color, byte alpha) { return Color.FromArgb(alpha, color.R, color.G, color.B); }
    static bool IsDark(Color c) { return c.ScR * .2126 + c.ScG * .7152 + c.ScB * .0722 < .179; }
    void PutBrush(string key, Color c)
    {
        var brush = new SolidColorBrush(c);
        brush.Freeze();
        Resources[key] = brush;
    }
    protected static object LoadEmbedded(string name)
    {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
        {
            if (stream == null) throw new InvalidOperationException("missing-picker-resource");
            return XamlReader.Load(stream);
        }
    }
    void StylePopup(object sender, RoutedEventArgs e)
    {
        var popup = (Control)sender;
        popup.Language = Language;
        popup.FontFamily = FontFamily;
        popup.UseLayoutRounding = true;
        popup.SnapsToDevicePixels = true;
        TextOptions.SetTextFormattingMode(popup, TextFormattingMode.Display);
        var source = PresentationSource.FromVisual(popup) as HwndSource;
        popup.Resources["PopupFill"] = source == null ? Resources["PopupFill"] : Backdrop(source);
    }
    Brush Backdrop(HwndSource source, bool compact = false)
    {
        var hwnd = source.Handle;
        bool composition;
        int dark = IsDark(theme.Background) ? 1 : 0, round = compact ? compactCorner : 2, noOutline = -2, acrylic = 3;
        if (compact)
        {
            int disableTransitions = 1;
            DwmSetWindowAttribute(hwnd, 3, ref disableTransitions, 4);
        }
        DwmSetWindowAttribute(hwnd, 20, ref dark, 4);
        DwmSetWindowAttribute(hwnd, 33, ref round, 4);
        DwmSetWindowAttribute(hwnd, 34, ref noOutline, 4);
        if (!keepAcrylicWhenInactive && !(compact ? workspaceActive : IsActive))
        {
            int none = 1;
            DwmSetWindowAttribute(hwnd, 38, ref none, 4);
            return (Brush)Resources["PopupFill"];
        }
        if (theme.Solid || DwmIsCompositionEnabled(out composition) != 0 || !composition)
            return (Brush)Resources["PopupFill"];
        // Match Electron's frameless acrylic without taking keyboard focus.
        const uint WM_NCACTIVATE = 0x0086;
        DefWindowProcW(hwnd, WM_NCACTIVATE, new IntPtr(1), new IntPtr(-1));
        if (DwmSetWindowAttribute(hwnd, 38, ref acrylic, 4) != 0) return (Brush)Resources["PopupFill"];
        source.CompositionTarget.BackgroundColor = Colors.Transparent;
        if (compact) return Brushes.Transparent;
        var glass = new LinearGradientBrush { StartPoint = new Point(0, 0.34), EndPoint = new Point(1, 0.66) };
        glass.GradientStops.Add(new GradientStop(theme.Light, 0));
        glass.GradientStops.Add(new GradientStop(theme.Background, 0.52));
        glass.GradientStops.Add(new GradientStop(theme.End, 1));
        glass.Freeze();
        return glass;
    }
    void InitializeEditMenuHighlight(object sender, RoutedEventArgs e)
    {
        var menu = (ContextMenu)sender;
        menu.ApplyTemplate();
        var contents = (UIElement)menu.Template.FindName("Commands", menu);
        if (contents == null) return;
        AttachHighlight(menu, contents);
        menu.Opened -= InitializeEditMenuHighlight;
    }
    void AttachHighlight(FrameworkElement owner, UIElement content)
    {
        var layer = content == null ? null : AdornerLayer.GetAdornerLayer(content);
        if (layer == null || theme.PointerOpacity <= 0 || theme.PointerRadius <= 0 || SystemParameters.HighContrast) return;
        var highlight = new PickerHighlight(content, theme);
        layer.Add(highlight);
        owner.MouseMove += (s, e) => highlight.Update(e.OriginalSource as DependencyObject, e.GetPosition(content));
        owner.MouseLeave += (s, e) => highlight.Update(null, new Point());
    }
    public bool? ShowFor(Workspace workspace)
    {
        var owner = workspace.Host;
        var display = System.Windows.Forms.Screen.FromHandle(owner);
        var work = display.WorkingArea;
        double scale = Math.Max(96, GetDpiForWindow(owner)) / 96.0;
        Box client;
        Pt origin = new Pt();
        if (Win.GetClientRect(owner, out client) && Win.ClientToScreen(owner, ref origin))
        {
            var canvas = client.Rectangle;
            canvas.Offset(origin.X, origin.Y);
            if (canvas.Contains(display.Bounds)) work = display.Bounds;
            var top = workspace.CanvasTop > 0 ? workspace.CanvasTop : (int)Math.Round(42 * scale);
            if (canvas.Height > top)
            {
                canvas.Y += top;
                canvas.Height -= top;
                canvas.Intersect(work);
                if (canvas.Width >= 340 * scale && canvas.Height >= 260 * scale) work = canvas;
            }
        }
        MaxWidth = Math.Max(1, work.Width / scale - 16);
        MaxHeight = Math.Max(1, work.Height / scale - 16);
        WindowStartupLocation = WindowStartupLocation.Manual;
        Left = (work.Left + (work.Width - Math.Min(Width, MaxWidth) * scale) / 2) / scale;
        Top = (work.Top + (work.Height - Math.Min(Height, MaxHeight) * scale) / 2) / scale;
        SourceInitialized += (s, e) =>
        {
            var h = new WindowInteropHelper(this).Handle;
            int disableTransitions = 1;
            DwmSetWindowAttribute(h, 3, ref disableTransitions, 4);
            workspace.SetPickerWindow(h);
        };
        Closed += (s, e) => workspace.SetPickerWindow(IntPtr.Zero);
        Loaded += (s, e) =>
        {
            var h = new WindowInteropHelper(this).Handle;
            Box actual;
            if (!Win.GetWindowRect(h, out actual)) return;
            int x = work.Left + (work.Width - actual.Rectangle.Width) / 2;
            int y = work.Top + (work.Height - actual.Rectangle.Height) / 2;
            if (actual.Left != x || actual.Top != y) Win.SetWindowPos(h, IntPtr.Zero, x, y, 0, 0, 0x0215);
            var body = Content as FrameworkElement;
            if (body == null || !SystemParameters.ClientAreaAnimation || SystemParameters.HighContrast) return;
            var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
            var duration = new Duration(TimeSpan.FromMilliseconds(140));
            var move = new TranslateTransform();
            body.RenderTransform = move;
            move.BeginAnimation(TranslateTransform.YProperty,
                new DoubleAnimation(7, 0, duration) { EasingFunction = ease, FillBehavior = FillBehavior.Stop });
            body.BeginAnimation(UIElement.OpacityProperty,
                new DoubleAnimation(.58, 1, duration) { EasingFunction = ease, FillBehavior = FillBehavior.Stop });
        };
        new WindowInteropHelper(this).Owner = owner;
        // WPF's modal loop disables the owner, so ordinary click/blur events
        // cannot dismiss this picker when the user presses the empty canvas.
        var menu = (ContextMenu)Resources["TextEditMenu"];
        workspace.WatchPicker(point => {
            Box host, picker;
            if (!IsVisible || menu.IsOpen || !Win.GetWindowRect(owner, out host) ||
                !host.Rectangle.Contains(point.X, point.Y) ||
                !Win.GetWindowRect(new WindowInteropHelper(this).Handle, out picker) ||
                picker.Rectangle.Contains(point.X, point.Y)) return;
            Dispatcher.BeginInvoke(new Action(() => { if (IsVisible) Close(); }));
        });
        try { return ShowDialog(); }
        finally { workspace.WatchPicker(null); }
    }
}

// One clipped, cursor-centred affordance for all controls on a trusted picker.
// Hit testing and the accessibility tree remain entirely with the real controls.
sealed class PickerHighlight : Adorner
{
    readonly Brush glow;
    readonly double radius, corner;
    Rect region;
    Point pointer;
    public PickerHighlight(UIElement surface, PickerTheme theme) : base(surface)
    {
        IsHitTestVisible = false;
        var color = theme.Pointer;
        radius = theme.PointerRadius;
        corner = theme.ControlRadius;
        var brush = new RadialGradientBrush(Color.FromArgb((byte)Math.Round(255 * theme.PointerOpacity), color.R, color.G, color.B),
                                            Color.FromArgb(0, color.R, color.G, color.B));
        brush.Freeze(); glow = brush;
    }
    public void Update(DependencyObject target, Point location)
    {
        region = Rect.Empty;
        while (target != null && target != AdornedElement)
        {
            var item = target as FrameworkElement;
            if (item is ButtonBase || item is ListBoxItem || item is TextBoxBase || item is MenuItem)
            {
                if (item.IsEnabled)
                    region = item.TransformToVisual(AdornedElement).TransformBounds(new Rect(item.RenderSize));
                break;
            }
            target = target is Visual ? VisualTreeHelper.GetParent(target) : LogicalTreeHelper.GetParent(target);
        }
        pointer = location;
        InvalidateVisual();
    }
    protected override void OnRender(DrawingContext dc)
    {
        if (region.IsEmpty) return;
        dc.PushClip(new RectangleGeometry(region, corner, corner));
        dc.DrawEllipse(glow, null, pointer, radius, radius);
        dc.Pop();
    }
}
