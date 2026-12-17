using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Data;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Forms = System.Windows.Forms;
using Rectangle = System.Drawing.Rectangle;
using Point = System.Drawing.Point;

sealed class WindowRow : INotifyPropertyChanged
{
    [DllImport("user32.dll", EntryPoint="GetClassLongPtrW")]
    static extern IntPtr GetClassIcon(IntPtr hwnd, int index);
    public Candidate Candidate { get; private set; }
    public string Title { get { return Candidate.Title; } }
    public string Detail { get; private set; }
    public string Description { get; private set; }
    readonly string prefix;
    public BitmapSource Icon { get; private set; }
    public event PropertyChangedEventHandler PropertyChanged;

    public void SetIcon(BitmapSource image)
    {
        if (image == null || Icon != null) return;
        Icon = image;
        if (PropertyChanged != null) PropertyChanged(this, new PropertyChangedEventArgs("Icon"));
    }

    public void SetFolder(string path)
    {
        if (String.IsNullOrWhiteSpace(path) || !System.IO.Path.IsPathRooted(path)) return;
        Description = prefix + (prefix.Length > 0 ? " · " : "") + path;
        Detail = prefix + (prefix.Length > 0 ? " · " : "") + (path.Length <= 48 ? path : "…" + path.Substring(path.Length - 46));
        if (PropertyChanged == null) return;
        PropertyChanged(this, new PropertyChangedEventArgs("Detail"));
        PropertyChanged(this, new PropertyChangedEventArgs("Description"));
    }

    public bool Matches(string[] words)
    {
        if (words.Length == 0) return true;
        string text = (Title + " " + Candidate.App + " " + Description).Replace('\\', '/');
        return words.All(word => CultureInfo.CurrentCulture.CompareInfo.IndexOf(text, word,
            CompareOptions.IgnoreWidth | CompareOptions.IgnoreCase) >= 0);
    }

    public WindowRow(Candidate candidate, int duplicateIndex, Dictionary<IntPtr, BitmapSource> icons)
    {
        Candidate = candidate;
        Detail = duplicateIndex == 0 && String.Equals(candidate.App, candidate.Title, StringComparison.CurrentCultureIgnoreCase)
            ? "" : candidate.App;
        if (duplicateIndex > 0) Detail += "  #" + duplicateIndex;
        if (candidate.GroupedExplorer) Detail += (Detail == "" ? "" : " · ") + "Groupy · 独立文件夹视图";
        if (candidate.Collected) Detail += Detail == "" ? "已收纳" : " · 已收纳";
        else if (candidate.InSavedLayout) Detail += Detail == "" ? "在布局中" : " · 在布局中";
        prefix = Detail;
        if (duplicateIndex > 0) Detail += " · " + Location(candidate.Handle);
        Description = Detail;
        SetFolder(candidate.GroupedPath);
        // The first frame only needs borrowed class icons.
        if (candidate.Handle == IntPtr.Zero) return;
        var icon = GetClassIcon(candidate.Handle, -14);
        if (icon == IntPtr.Zero) icon = GetClassIcon(candidate.Handle, -34);
        if (icon == IntPtr.Zero) return;
        BitmapSource image;
        if (!icons.TryGetValue(icon, out image))
        {
            try
            {
                image = Imaging.CreateBitmapSourceFromHIcon(icon, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions());
                image.Freeze();
            }
            catch (NotSupportedException) { image = null; }
            catch (ArgumentException) { image = null; }
            catch (System.Runtime.InteropServices.COMException) { image = null; }
            catch (System.ComponentModel.Win32Exception) { image = null; }
            icons[icon] = image;
        }
        Icon = image;
    }

    // A local, snapshot-only hint. Never activate a window or request a preview
    // to tell two documents with the same title apart.
    static string Location(IntPtr handle)
    {
        if (Win.IsIconic(handle)) return "已最小化";
        var display = Forms.Screen.FromHandle(handle);
        var bounds = display.WorkingArea;
        var frame = Win.Frame(handle);
        if (frame.IsEmpty || bounds.IsEmpty) return display.DeviceName;
        int x = frame.Left + frame.Width / 2 - bounds.Left;
        int y = frame.Top + frame.Height / 2 - bounds.Top;
        string horizontal = x < bounds.Width / 3 ? "左" : x > bounds.Width * 2 / 3 ? "右" : "";
        string vertical = y < bounds.Height / 3 ? "上" : y > bounds.Height * 2 / 3 ? "下" : "";
        string position = horizontal + vertical;
        if (position.Length == 0) position = "居中";
        else if (position.Length == 1) position += "侧";
        string screen = Forms.SystemInformation.MonitorCount > 1
            ? display.DeviceName.Substring(display.DeviceName.LastIndexOf('\\') + 1) + " · " : "";
        return screen + position + "  " + frame.Width + " × " + frame.Height;
    }
}

sealed class Picker : PickerSurface
{
    // Measure one row and its application filter on a background STA.
    // No HWND, document title or folder is queried for this layout.
    static bool primed;
    public static void PrepareTemplates()
    {
        if (primed) return;
        primed = true;
        var preload = new Thread(delegate() {
            try
            {
                var theme = PickerTheme.FromRequest(new Dictionary<string, object>());
                var sample = new Candidate { App = "Mangoo", Title = "Mangoo" };
                var view = new Picker(Task.FromResult<IEnumerable<Candidate>>(new[] { sample }), theme, false);
                var body = (FrameworkElement)view.Content;
                body.Measure(new Size(view.Width, view.Height));
                body.Arrange(new Rect(0, 0, view.Width, view.Height));
                view.Close();
            }
            catch (Exception ex) { System.Diagnostics.Trace.TraceWarning("Picker template: {0}", ex.GetType().Name); }
            finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); }
        }) { IsBackground = true, Priority = ThreadPriority.BelowNormal };
        preload.SetApartmentState(ApartmentState.STA);
        preload.Start();
    }

    public List<Candidate> Selected { get; private set; }
    public bool AllowPreview { get; private set; }
    readonly List<WindowRow> rows = new List<WindowRow>();
    bool loading, failed;
    readonly HashSet<WindowRow> selected = new HashSet<WindowRow>();
    readonly ListBox list;
    readonly TextBox query;
    readonly Button add;
    readonly Button selectMatches;
    readonly Button selectLayout;
    readonly Button clearSelection, clearQuery, allWindows, selectedWindows, reviewHidden, resetFilter;
    readonly TextBlock selectedCount, totalCount;
    readonly Dictionary<string, Button> appButtons = new Dictionary<string, Button>(StringComparer.CurrentCultureIgnoreCase);
    readonly Dictionary<string, TextBlock> appCounts = new Dictionary<string, TextBlock>(StringComparer.CurrentCultureIgnoreCase);
    Button scope;
    string application;
    readonly CheckBox preview;
    readonly TextBlock empty;
    bool filtering;

    public Picker(Task<IEnumerable<Candidate>> candidates, PickerTheme theme, bool confirmDrop)
        : base(theme, "选择要添加的窗口", confirmDrop ? 460 : 784, confirmDrop ? 148 : 568)
    {
        var root = (FrameworkElement)LoadEmbedded("Picker.xaml");
        Resources["ChoiceRadius"] = new CornerRadius(Math.Min(4, theme.TightRadius));
        Content = root;
        list = (ListBox)root.FindName("Windows");
        query = (TextBox)root.FindName("Query");
        add = (Button)root.FindName("Add");
        selectMatches = (Button)root.FindName("SelectMatches");
        selectLayout = (Button)root.FindName("SelectLayout");
        clearSelection = (Button)root.FindName("ClearSelection");
        clearQuery = (Button)root.FindName("ClearQuery");
        allWindows = (Button)root.FindName("AllWindows");
        selectedWindows = (Button)root.FindName("SelectedWindows");
        reviewHidden = (Button)root.FindName("ReviewHidden");
        resetFilter = (Button)root.FindName("ResetFilter");
        selectedCount = (TextBlock)root.FindName("SelectedCount");
        empty = (TextBlock)root.FindName("Empty");
        preview = (CheckBox)root.FindName("Preview");
        var cancel = (Button)root.FindName("Cancel");
        var cancelConfirmation = (Button)root.FindName("CancelConfirmation");
        scope = allWindows;
        scope.Tag = "active";
        AutomationProperties.SetItemStatus(scope, "当前筛选");
        totalCount = (TextBlock)root.FindName("TotalCount");
        allWindows.Click += (s, e) => SetScope(allWindows, null);
        selectedWindows.Click += (s, e) => SetScope(selectedWindows, null);
        reviewHidden.Click += (s, e) => { SetScope(selectedWindows, null); query.Focus(); };
        resetFilter.Click += (s, e) => { SetScope(allWindows, null); query.Clear(); query.Focus(); };
        var sidebar = (DockPanel)root.FindName("Scopes");
        SizeChanged += (s, e) => sidebar.Width = Math.Min(174, Math.Max(104, ActualWidth * .24));
        var groups = (StackPanel)root.FindName("Applications");
        loading = candidates.Status != TaskStatus.RanToCompletion;
        if (!loading)
        {
            Populate(root, groups, candidates.Result);
            if (!confirmDrop) Height = Math.Min(568, Math.Max(338, 136 + rows.Count * 56));
        }
        var style = new Style(typeof(ListBoxItem), (Style)Resources[typeof(ListBoxItem)]);
        style.Setters.Add(new Setter(AutomationProperties.NameProperty, new Binding("Title")));
        style.Setters.Add(new Setter(AutomationProperties.HelpTextProperty, new Binding("Description")));
        list.ItemContainerStyle = style;
        list.SelectionChanged += (s, e) =>
        {
            if (filtering) return;
            foreach (WindowRow row in e.RemovedItems) selected.Remove(row);
            foreach (WindowRow row in e.AddedItems) selected.Add(row);
            if (scope == selectedWindows && e.RemovedItems.Count > 0)
            {
                int index = list.Items.IndexOf(e.RemovedItems[0]);
                // WPF is still applying the selection change. Refresh once it
                // has finished so Space can remove another row in place.
                Dispatcher.BeginInvoke(new Action(() => {
                    if (scope != selectedWindows || !IsVisible) return;
                    bool focused = list.IsKeyboardFocusWithin;
                    Filter();
                    if (focused) FocusItem(Math.Min(index, list.Items.Count - 1));
                }));
            }
            UpdateAction();
        };
        clearSelection.Click += (s, e) => {
            selected.Clear();
            if (scope == selectedWindows) SetScope(allWindows, null);
            else Filter();
            query.Focus();
        };
        clearQuery.Click += (s, e) => { query.Clear(); query.Focus(); };
        if (!confirmDrop) PreviewKeyDown += (s, e) => {
            if (e.Key == Key.F && Keyboard.Modifiers == ModifierKeys.Control)
            {
                query.Focus();
                query.SelectAll();
                e.Handled = true;
            }
        };
        query.TextChanged += (s, e) => Filter();
        query.PreviewKeyDown += (s, e) =>
        {
            if (e.Key == Key.Enter)
            {
                if (selected.Count == 0 && list.Items.Count > 1) FocusItem(0);
                else Confirm();
                e.Handled = true;
                return;
            }
            if ((e.Key != Key.Down && e.Key != Key.Up) || list.Items.Count == 0) return;
            FocusItem(e.Key == Key.Down ? 0 : list.Items.Count - 1);
            e.Handled = true;
        };
        list.PreviewKeyDown += (s, e) =>
        {
            var target = e.OriginalSource as DependencyObject;
            var item = target == null ? null : ItemsControl.ContainerFromElement(list, target) as ListBoxItem;
            if (e.Key == Key.Enter)
            {
                if (selected.Count == 0 && item != null) item.IsSelected = true;
                Confirm();
                e.Handled = true;
            }
            else if (e.Key == Key.Up && item != null && list.ItemContainerGenerator.IndexFromContainer(item) == 0)
            { query.Focus(); e.Handled = true; }
            else if (e.Key == Key.A && Keyboard.Modifiers == ModifierKeys.Control)
            { SelectMatches(); e.Handled = true; }
        };
        list.MouseDoubleClick += (s, e) =>
        {
            var target = e.OriginalSource as DependencyObject;
            var item = target == null ? null : ItemsControl.ContainerFromElement(list, target) as ListBoxItem;
            if (item != null) { item.IsSelected = true; Confirm(); e.Handled = true; }
        };
        add.Click += (s, e) => Confirm();
        selectMatches.Click += (s, e) => SelectMatches();
        cancel.Click += (s, e) => Close();
        cancelConfirmation.Click += (s, e) => Close();
        Filter();
        if (confirmDrop && list.Items.Count == 1)
        {
            ((FrameworkElement)root.FindName("Top")).Visibility = Visibility.Collapsed;
            ((FrameworkElement)root.FindName("Scopes")).Visibility = Visibility.Collapsed;
            cancel.Visibility = Visibility.Collapsed;
            cancelConfirmation.Visibility = Visibility.Visible;
            selectMatches.Visibility = Visibility.Collapsed;
            clearSelection.Visibility = Visibility.Collapsed;
            list.SelectedIndex = 0;
        }
        ContentRendered += async (s, e) => {
            if (confirmDrop) add.Focus(); else query.Focus();
            if (loading)
            {
                IEnumerable<Candidate> choices;
                try { choices = await candidates; }
                catch (OperationCanceledException) { return; }
                catch (Exception) { failed = true; choices = new Candidate[0]; }
                if (!IsVisible) return;
                loading = false;
                Populate(root, groups, choices);
                Filter();
            }
            LoadWindowIcons();
            if (!confirmDrop) LoadFolders();
        };
    }
    void Populate(FrameworkElement root, StackPanel groups, IEnumerable<Candidate> candidates)
    {
        var all = candidates.OrderBy(c => c.App, StringComparer.CurrentCultureIgnoreCase)
                            .ThenBy(c => c.Title, StringComparer.CurrentCultureIgnoreCase).ToList();
        var duplicates = all.GroupBy(c => c.Title, StringComparer.CurrentCultureIgnoreCase)
            .Where(g => g.Count() > 1).ToDictionary(g => g.Key, g => 0, StringComparer.CurrentCultureIgnoreCase);
        var icons = new Dictionary<IntPtr, BitmapSource>();
        rows.AddRange(all.Select(c => new WindowRow(c, duplicates.ContainsKey(c.Title) ? ++duplicates[c.Title] : 0, icons)));
        foreach (var group in rows.GroupBy(r => r.Candidate.App, StringComparer.CurrentCultureIgnoreCase))
        {
            var button = new Button { Style = (Style)FindResource("ScopeAction"), ToolTip = group.Key };
            AutomationProperties.SetAutomationId(button, "Application." + group.Key);
            var label = new DockPanel();
            var count = new TextBlock { Text = group.Count().ToString(), FontSize = 12, Margin = new Thickness(6,0,0,0),
                VerticalAlignment = VerticalAlignment.Center };
            appButtons[group.Key] = button;
            appCounts[group.Key] = count;
            DockPanel.SetDock(count, Dock.Right);
            label.Children.Add(count);
            label.Children.Add(new ContentPresenter {
                Content = group.FirstOrDefault(row => row.Icon != null) ?? group.First(),
                ContentTemplate = (DataTemplate)root.FindResource("WindowIcon"),
                Width = 16, Height = 16, Margin = new Thickness(0,0,8,0), VerticalAlignment = VerticalAlignment.Center
            });
            label.Children.Add(new TextBlock { Text = group.Key, TextTrimming = TextTrimming.CharacterEllipsis,
                VerticalAlignment = VerticalAlignment.Center });
            button.Content = label;
            button.Click += (s, e) => SetScope(button, group.Key);
            groups.Children.Add(button);
        }
        var layoutRows = rows.Where(r => r.Candidate.InSavedLayout).ToList();
        if (layoutRows.Count > 0)
        {
            selectLayout.Content = "选中布局窗口 (" + layoutRows.Count + ")";
            AutomationProperties.SetName(selectLayout, "选择布局中的窗口（" + layoutRows.Count + "）");
            selectLayout.Visibility = Visibility.Visible;
            selectLayout.Click += (s, e) => {
                selected.UnionWith(layoutRows);
                Filter();
            };
        }
    }
    async void LoadFolders()
    {
        var explorers = rows.Where(r => !r.Candidate.GroupedExplorer &&
            String.Equals(r.Candidate.App, "explorer", StringComparison.OrdinalIgnoreCase)).ToList();
        if (explorers.Count == 0) return;
        Dictionary<long,string> paths;
        try { paths = await Task.Run(() => Workspace.PickerFolders()); }
        catch (Exception) { return; }
        if (!IsVisible) return;
        foreach (var row in explorers)
        {
            var c = row.Candidate;
            int pid;
            string path;
            if (paths.TryGetValue(c.Handle.ToInt64(), out path) && Win.GetWindowThreadProcessId(c.Handle, out pid) != 0 && pid == c.Pid)
                row.SetFolder(path);
        }
        if (!String.IsNullOrWhiteSpace(query.Text)) Filter();
    }
    async void LoadWindowIcons()
    {
        foreach (var row in rows.Where(item => item.Icon == null))
        {
            var c = row.Candidate;
            var image = await Task.Run(() => {
                int pid;
                return Win.GetWindowThreadProcessId(c.Handle, out pid) != 0 && pid == c.Pid
                    ? TargetIcon.WindowImage(c.Handle) : null;
            });
            if (!IsVisible) return;
            row.SetIcon(image);
        }
    }
    void FocusItem(int index)
    {
        if (index < 0) { query.Focus(); return; }
        list.ScrollIntoView(list.Items[index]);
        list.UpdateLayout();
        var item = list.ItemContainerGenerator.ContainerFromIndex(index) as ListBoxItem;
        if (item != null) item.Focus();
    }
    void SetScope(Button next, string app)
    {
        scope.Tag = null;
        AutomationProperties.SetItemStatus(scope, "");
        scope = next;
        scope.Tag = "active";
        AutomationProperties.SetItemStatus(scope, "当前筛选");
        application = app;
        // Review always reveals every choice, including earlier searches.
        if (scope == selectedWindows && query.Text.Length != 0) query.Clear();
        else Filter();
    }
    void Filter()
    {
        clearQuery.Visibility = query.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        string term = query.Text.Trim();
        var words = term.Replace('\\', '/').Split((char[])null, StringSplitOptions.RemoveEmptyEntries);
        var matches = rows.Where(r => r.Matches(words)).ToList();
        var totals = matches.ToLookup(row => row.Candidate.App, StringComparer.CurrentCultureIgnoreCase);
        foreach (var item in appButtons)
        {
            var count = totals[item.Key].Count();
            appCounts[item.Key].Text = count.ToString();
            AutomationProperties.SetName(item.Value, item.Key + " " + count);
            item.Value.Visibility = count > 0 || scope == item.Value ? Visibility.Visible : Visibility.Collapsed;
        }
        totalCount.Text = matches.Count.ToString();
        AutomationProperties.SetName(allWindows, "全部窗口 " + matches.Count);
        var visible = matches.Where(r => (scope != selectedWindows || selected.Contains(r)) &&
            (application == null || String.Equals(application, r.Candidate.App, StringComparison.CurrentCultureIgnoreCase))).ToList();
        filtering = true;
        try
        {
            if (!list.Items.Cast<WindowRow>().SequenceEqual(visible))
            {
                list.ItemsSource = visible;
                if (visible.Count > 0) list.ScrollIntoView(visible[0]);
            }
            ApplySelection(visible);
        }
        finally { filtering = false; }
        empty.Visibility = visible.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        empty.Text = loading ? "正在查找窗口…" : failed ? "无法读取窗口，请重新打开收纳窗口" :
            term.Length != 0 ? "未找到匹配的窗口" :
            scope == selectedWindows ? "尚未选择窗口" : "没有可添加的窗口";
        resetFilter.Visibility = visible.Count == 0 && rows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        UpdateAction();
    }
    void UpdateAction()
    {
        selectedCount.Text = selected.Count.ToString();
        AutomationProperties.SetName(selectedWindows, "已选 " + selected.Count);
        clearSelection.IsEnabled = selected.Count > 0;
        int hidden = selected.Count - list.SelectedItems.Count;
        reviewHidden.Visibility = hidden > 0 ? Visibility.Visible : Visibility.Collapsed;
        reviewHidden.Content = "筛选外已选 " + hidden + " 项";
        var single = SingleMatch();
        string help = single != null ? "确认唯一匹配的窗口 · " + single.Title :
            "已选 " + selected.Count + " 个窗口" + (hidden > 0 ? "，其中 " + hidden + " 个不在当前列表" : "");
        AutomationProperties.SetHelpText(add, help);
        add.ToolTip = help;
        selectMatches.IsEnabled = list.Items.Cast<WindowRow>().Any(r => !r.Candidate.Collected && !selected.Contains(r));
        selectLayout.IsEnabled = rows.Any(r => r.Candidate.InSavedLayout && !selected.Contains(r));
        add.IsEnabled = selected.Count > 0 || single != null;
        bool existing = single != null ? single.Candidate.Collected : selected.Count > 0 && selected.All(r => r.Candidate.Collected);
        string action = existing ? "定位" : "收纳";
        add.Content = single != null ? action + "此项" :
            action + (selected.Count > 1 || hidden > 0 ? " (" + selected.Count + ")" : "");
    }
    WindowRow SingleMatch()
    {
        return selected.Count == 0 && !String.IsNullOrWhiteSpace(query.Text) && list.Items.Count == 1
            ? (WindowRow)list.Items[0] : null;
    }
    void ApplySelection(IList<WindowRow> visible)
    {
        if (selected.Count == 0) { list.UnselectAll(); return; }
        var current = new HashSet<WindowRow>(list.SelectedItems.Cast<WindowRow>());
        var add = visible.Where(r => selected.Contains(r) && !current.Contains(r)).ToList();
        var remove = current.Where(r => !selected.Contains(r)).ToList();
        int count = current.Count + add.Count - remove.Count;
        int edits = add.Count + remove.Count;
        if (edits == 0) return;
        if (count <= visible.Count / 2 && count < edits)
        {
            list.UnselectAll();
            foreach (var row in visible) if (selected.Contains(row)) list.SelectedItems.Add(row);
        }
        else if (visible.Count - count < edits)
        {
            list.SelectAll();
            foreach (var row in visible) if (!selected.Contains(row)) list.SelectedItems.Remove(row);
        }
        else
        {
            foreach (var row in remove) list.SelectedItems.Remove(row);
            foreach (var row in add) list.SelectedItems.Add(row);
        }
    }
    void SelectMatches()
    {
        // Filtering retains previous choices. Existing cards are available for
        // explicit re-selection, but a bulk add only includes new windows.
        filtering = true;
        try
        {
            var visible = list.Items.Cast<WindowRow>().ToList();
            foreach (var row in visible)
                if (!row.Candidate.Collected) selected.Add(row);
            ApplySelection(visible);
        }
        finally { filtering = false; }
        UpdateAction();
    }
    void Confirm()
    {
        var single = SingleMatch();
        if (single != null) selected.Add(single);
        if (selected.Count == 0) return;
        Selected = rows.Where(r => selected.Contains(r)).Select(r => {
            r.Candidate.PickerIcon = r.Icon;
            return r.Candidate;
        }).ToList();
        AllowPreview = preview.IsChecked == true;
        DialogResult = true;
    }
}

// Only a completed, user-driven titlebar move qualifies for collection.
// A nonactivating top-level receiver must remain hittable during the system move loop.
sealed class DropStrip : PickerSurface
{
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    static extern int GetStyle(IntPtr handle, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    static extern int SetStyle(IntPtr handle, int index, int style);
    readonly int hostPid;
    readonly Forms.Timer poll = new Forms.Timer { Interval = 16 };
    readonly Win.WinEvent callback;
    readonly DispatcherFrame frame = new DispatcherFrame();
    readonly TextBlock hint;
    readonly Border ready;
    readonly System.Windows.Shapes.Path dropIcon;
    readonly bool direct;
    long readySince;
    long releasedAt;
    IntPtr hook;
    bool down, moved, released, cancelled, ended, accepted;
    TitleDrag press;
    Point end;
    StopwatchDeadline timeout;
    public Candidate Choice { get; private set; }
    public Placement Baseline { get { return press.Baseline; } }
    public Rectangle InitialFrame { get { return press.Frame; } }
    public bool Accepted { get { return accepted; } }
    public static Rectangle TargetArea(IntPtr host, bool direct)
    {
        var work = Forms.Screen.FromHandle(host).WorkingArea;
        if (direct) work = Rectangle.Intersect(work, Win.Frame(host));
        double scale = Math.Max(96u, GetDpiForWindow(host)) / 96.0;
        int width = (int)Math.Round((direct ? 214 : 264) * scale);
        int height = (int)Math.Round(48 * scale);
        int y = work.Y + (int)Math.Round((direct ? 56 : 24) * scale);
        if (direct && (work.Width < width || work.Bottom < y + height)) return Rectangle.Empty;
        return new Rectangle(work.X + (work.Width - width) / 2, y, width, height);
    }
    public DropStrip(IntPtr host, int hostPid, PickerTheme theme, bool isDirect = false)
        : base(theme, "拖入窗口", isDirect ? 214 : 264, 48)
    {
        this.hostPid = hostPid;
        direct = isDirect;
        System.Windows.Shell.WindowChrome.GetWindowChrome(this).CaptionHeight = 0;
        ShowActivated = false;
        Topmost = true;
        WindowStartupLocation = WindowStartupLocation.Manual;
        var root = (FrameworkElement)LoadEmbedded("DropStrip.xaml");
        Content = root;
        hint = (TextBlock)root.FindName("DropHint");
        ready = (Border)root.FindName("Ready");
        dropIcon = (System.Windows.Shapes.Path)root.FindName("DropIcon");
        var cancel = (Button)root.FindName("Cancel");
        if (direct) cancel.Visibility = Visibility.Collapsed;
        cancel.Click += (s, e) => Close();
        callback = HandleMove;
        SourceInitialized += (s, e) =>
        {
            var hwnd = new WindowInteropHelper(this).Handle;
            SetStyle(hwnd, -20, GetStyle(hwnd, -20) | 0x08000080);
        };
        Loaded += (s, e) =>
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            var area = TargetArea(host, direct);
            if (area.IsEmpty) { Close(); return; }
            Win.SetWindowPos(hwnd, new IntPtr(-1), area.X, area.Y, area.Width, area.Height, 0x10);
            if (!direct)
            {
                hook = Win.SetWinEventHook(0x000A, 0x000B, IntPtr.Zero, callback, 0, 0, 2);
                if (hook == IntPtr.Zero) { Close(); return; }
            }
            down = Win.GetAsyncKeyState(1) < 0;
            if (direct && !down) { Close(); return; }
            poll.Start();
        };
        poll.Tick += (s, e) => Sample();
        Closed += (s, e) =>
        {
            ended = true;
            poll.Stop();
            poll.Dispose();
            if (hook != IntPtr.Zero) Win.UnhookWinEvent(hook);
            frame.Continue = false;
        };
    }
    public void Prepare()
    {
        Title = "";
        new WindowInteropHelper(this).EnsureHandle();
        Measure(new System.Windows.Size(Width, Height));
    }
    bool translatedDrag;
    public void ShowFor(Candidate candidate, bool translated = false)
    {
        Choice = candidate;
        translatedDrag = translated;
        moved = true;
        Title = "拖入窗口";
        timeout = new StopwatchDeadline(30000);
        Show();
    }
    public bool Receive()
    {
        timeout = new StopwatchDeadline(30000);
        Show();
        if (!ended) Dispatcher.PushFrame(frame);
        return accepted;
    }
    bool ContainsPoint(Point point)
    {
        return Win.GetAncestor(Win.WindowFromPoint(new Pt { X = point.X, Y = point.Y }), 2) ==
            new WindowInteropHelper(this).Handle;
    }
    void Sample()
    {
        if (ended) return;
        if (timeout.Expired || (direct && ((released && StopwatchDeadline.Now - releasedAt > 250) ||
            Choice == null || !Win.IsWindow(Choice.Handle))))
        {
            Choice = null;
            Close();
            return;
        }
        if (Win.GetAsyncKeyState(27) < 0)
        {
            cancelled = true;
            Choice = null;
            Close();
            return;
        }
        bool pressed = Win.GetAsyncKeyState(1) < 0;
        Point p = Forms.Cursor.Position;
        if (pressed && !direct && !moved && Choice != null)
        {
            if (Choice.GroupedExplorer) moved = press.Moved(Choice.Handle, false);
            else if (translatedDrag) moved = press.Moved(Choice.Handle, true, p);
        }
        bool inside = pressed && moved && Choice != null && ContainsPoint(p);
        if (direct && pressed && !inside) readySince = 0;
        if (direct && inside && readySince == 0) readySince = StopwatchDeadline.Now;
        if (direct && inside) inside = StopwatchDeadline.Now - readySince >= 90;
        if (inside != (ready.Visibility == Visibility.Visible))
        {
            ready.Visibility = inside ? Visibility.Visible : Visibility.Collapsed;
            hint.Text = inside ? "松开收纳窗口" : "拖到此处收纳窗口";
            hint.SetResourceReference(TextBlock.ForegroundProperty, inside ? "SelectedText" : "Text");
            dropIcon.SetResourceReference(System.Windows.Shapes.Path.DataProperty, inside ? "IconCheck" : "IconTrayArrowDown");
            dropIcon.SetResourceReference(System.Windows.Shapes.Path.FillProperty, inside ? "SelectedIcon" : "Accent");
        }
        if (!direct && pressed && !down)
        {
            translatedDrag = false;
            moved = false;
            released = false;
            cancelled = false;
            IntPtr h = Win.GetAncestor(Win.WindowFromPoint(new Pt { X = p.X, Y = p.Y }), 2);
            IntPtr hit = IntPtr.Zero;
            int point = (p.Y << 16) | (p.X & 0xffff);
            Choice = null;
            var document = Win.GroupyDocument(h);
            if (document != IntPtr.Zero || (Win.SendMessageTimeout(h, 0x84, IntPtr.Zero, new IntPtr(point), 2, 40, out hit) !=
                    IntPtr.Zero &&
                (hit.ToInt32() == 2 || hit.ToInt32() == 1)))
            {
                if (document != IntPtr.Zero) h = document;
                try
                {
                    press = new TitleDrag(h, p);
                    translatedDrag = hit.ToInt32() == 1;
                    if (!translatedDrag || (press.HeaderPress && Win.DocumentOrDialog(h)))
                    {
                        Choice = Win.Eligible(h, hostPid, true);
                        if (Choice != null) Choice.DragContentSize = press.Content;
                    }
                }
                catch (InvalidOperationException) { Choice = null; }
            }
        }
        if (!pressed && down)
        {
            released = true;
            releasedAt = StopwatchDeadline.Now;
            end = p;
        }
        down = pressed;
        if (released && Choice != null && (Choice.GroupedExplorer || translatedDrag))
        {
            if (direct) CompleteDirectMove();
            else CompleteMove();
        }
    }
    public void EndDirectMove()
    {
        if (ended) return;
        Sample();
        if (ended) return;
        CompleteDirectMove();
    }
    void CompleteDirectMove()
    {
        // A custom title can release the pointer one tick before the app
        // relinquishes capture. The direct-drop timeout still bounds this wait.
        if (translatedDrag && released && Choice != null && Win.Busy(Choice.Handle, false)) return;
        accepted = released && !down && !cancelled && readySince != 0 &&
                   StopwatchDeadline.Now - readySince >= 90 && ContainsPoint(end);
        Close();
    }
    void HandleMove(IntPtr hookValue, uint ev, IntPtr h, int obj, int child, uint thread, uint time)
    {
        if (ended || Choice == null || Choice.Handle != h || obj != 0 || child != 0)
            return;
        if (ev == 10)
        {
            moved = true;
            return;
        }
        Sample();
        if (!ended) CompleteMove();
    }
    void CompleteMove()
    {
        if (translatedDrag && Choice != null && released && Win.Busy(Choice.Handle, false))
        {
            if (StopwatchDeadline.Now - releasedAt >= 250) Choice = null;
            return;
        }
        if (Choice != null && moved && released && !down && !cancelled && ContainsPoint(end) &&
            (!translatedDrag || Baseline.Show == 3 || press.Moved(Choice.Handle, true)) &&
            (Math.Abs(end.X - press.Origin.X) >= Forms.SystemInformation.DragSize.Width ||
             Math.Abs(end.Y - press.Origin.Y) >= Forms.SystemInformation.DragSize.Height))
        {
            accepted = true;
            Close();
        }
        else
            Choice = null;
    }
}
