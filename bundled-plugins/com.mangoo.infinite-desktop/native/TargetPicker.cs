using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;

// Selection and enumeration stay in the trusted picker. Only the confirmed
// path reaches the desktop host; the web page receives an opaque launch ID.
class TargetPicker : PickerSurface
{
    public class Entry
    {
        public string Path { get; set; }
        public string Name { get; set; }
        public bool Folder { get; set; }
        public bool Shortcut { get; set; }
        public bool Application { get; set; }
        public override string ToString() { return Name; }
    }

    readonly string kind;
    readonly TextBox address, filter;
    readonly ListBox entries;
    readonly TextBlock empty, problem;
    readonly Button back, up, confirm, clearFilter;
    List<Entry> directory = new List<Entry>();
    readonly Dictionary<Button,string> locations = new Dictionary<Button,string>();
    readonly Stack<string> history = new Stack<string>();
    CancellationTokenSource pending;
    string current;
    bool busy;
    public string SelectedPath { get; private set; }

    static string ActionName(string kind)
    {
        switch (kind)
        {
            case "folder": return "选择文件夹";
            case "shortcut": return "选择快捷方式";
            case "application": return "选择应用程序";
            default: throw new ArgumentException("未知的启动目标类型");
        }
    }

    public TargetPicker(PickerTheme theme, string kind) : base(theme, ActionName(kind), 834, 544)
    {
        this.kind = kind;
        var panel = (FrameworkElement)LoadEmbedded("TargetPicker.xaml");
        Content = panel;
        address = (TextBox)panel.FindName("Address");
        filter = (TextBox)panel.FindName("Filter");
        clearFilter = (Button)panel.FindName("ClearFilter");
        entries = (ListBox)panel.FindName("Entries");
        empty = (TextBlock)panel.FindName("Empty");
        problem = (TextBlock)panel.FindName("Problem");
        back = (Button)panel.FindName("Back");
        up = (Button)panel.FindName("Up");
        confirm = (Button)panel.FindName("Confirm");
        confirm.Content = ActionName(kind);
        back.Click += (s,e) => GoBack();
        up.Click += (s,e) => GoUp();
        confirm.Click += (s,e) => Confirm();
        entries.SelectionChanged += (s,e) => UpdateButtons();
        address.TextChanged += (s,e) => UpdateButtons();
        filter.TextChanged += (s,e) => ApplyFilter();
        clearFilter.Click += (s,e) => { filter.Clear(); filter.Focus(); };
        entries.MouseDoubleClick += (s,e) => {
            var row = ItemsControl.ContainerFromElement(entries, e.OriginalSource as DependencyObject) as ListBoxItem;
            if (row != null) Activate(row.Content as Entry);
        };
        PreviewKeyDown += HandleKey;
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        string documents = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
        string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        string installed = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var places = (StackPanel)panel.FindName("Locations");
        AddPlace(places, "桌面", desktop, "IconDesktop");
        AddPlace(places, "文档", documents, "IconFolder");
        if (kind == "shortcut") AddPlace(places, "开始菜单", programs, "IconSquaresFour");
        if (kind == "application") AddPlace(places, "程序", installed, "IconAppWindow");
        foreach (DriveInfo drive in DriveInfo.GetDrives())
            AddPlace(places, drive.Name, drive.Name, "IconHardDrive");
        string initial = kind == "shortcut" ? programs : kind == "application" ? installed : desktop;
        Loaded += (s,e) => { Navigate(initial, false); entries.Focus(); };
        Closed += (s,e) => { if (pending != null) pending.Cancel(); };
    }

    void AddPlace(StackPanel places, string name, string path, string icon)
    {
        if (String.IsNullOrEmpty(path)) return;
        var label = new StackPanel { Orientation = Orientation.Horizontal };
        var glyph = new System.Windows.Shapes.Path { Width = 16, Height = 16, Stretch = System.Windows.Media.Stretch.Uniform,
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0,0,8,0) };
        glyph.SetResourceReference(System.Windows.Shapes.Path.DataProperty, icon);
        glyph.SetResourceReference(System.Windows.Shapes.Path.FillProperty, "Muted");
        label.Children.Add(glyph);
        label.Children.Add(new TextBlock { Text = name, VerticalAlignment = VerticalAlignment.Center });
        var button = new Button {
            Content = label, Style = (Style)FindResource("PlaceAction"), ToolTip = path
        };
        AutomationProperties.SetName(button, name);
        button.Click += (s,e) => Navigate(path);
        locations[button] = path;
        places.Children.Add(button);
    }

    bool Accepts(string file)
    {
        return kind != "folder" && String.Equals(Path.GetExtension(file),
            kind == "shortcut" ? ".lnk" : ".exe", StringComparison.OrdinalIgnoreCase);
    }

    List<Entry> ReadFolder(string path, CancellationToken token)
    {
        var rows = new List<Entry>();
        foreach (FileSystemInfo item in new DirectoryInfo(path).EnumerateFileSystemInfos())
        {
            token.ThrowIfCancellationRequested();
            bool folder = (item.Attributes & FileAttributes.Directory) != 0;
            if (!folder && !Accepts(item.Name)) continue;
            rows.Add(new Entry { Path = item.FullName, Name = item.Name, Folder = folder,
                Shortcut = !folder && kind == "shortcut", Application = !folder && kind == "application" });
        }
        return rows.OrderByDescending(row => row.Folder)
            .ThenBy(row => row.Name, StringComparer.CurrentCultureIgnoreCase).ToList();
    }

    void GoBack() { if (!busy && history.Count > 0) Navigate(history.Peek(), false, true); }
    void GoUp()
    {
        if (busy || current == null) return;
        var parent = Directory.GetParent(current);
        if (parent != null) Navigate(parent.FullName);
    }

    void UpdateButtons()
    {
        var row = entries.SelectedItem as Entry;
        back.IsEnabled = !busy && history.Count > 0;
        up.IsEnabled = !busy && current != null && Directory.GetParent(current) != null;
        confirm.IsEnabled = !busy && current != null && (AddressChanged() ? !String.IsNullOrWhiteSpace(address.Text) :
            kind == "folder" ? row != null || String.IsNullOrWhiteSpace(filter.Text) : row != null && !row.Folder);
    }

    void ApplyFilter()
    {
        clearFilter.Visibility = filter.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        var words = filter.Text.Split((char[])null, StringSplitOptions.RemoveEmptyEntries);
        var visible = words.Length == 0 ? directory : directory.Where(row => words.All(word =>
            row.Name.IndexOf(word, StringComparison.CurrentCultureIgnoreCase) >= 0)).ToList();
        entries.ItemsSource = visible;
        entries.SelectedIndex = -1;
        if (visible.Count > 0) entries.ScrollIntoView(visible[0]);
        empty.Text = words.Length > 0 ? "没有匹配项" : kind == "folder" ? "没有子文件夹" :
            kind == "shortcut" ? "没有文件夹或快捷方式" : "没有文件夹或应用程序";
        empty.Visibility = visible.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        UpdateButtons();
    }

    bool AddressChanged()
    {
        return !String.Equals(address.Text.Trim(), current, StringComparison.OrdinalIgnoreCase);
    }

    void HandleKey(object sender, KeyEventArgs e)
    {
        var key = e.Key == Key.System ? e.SystemKey : e.Key;
        if (key == Key.L && Keyboard.Modifiers == ModifierKeys.Control ||
            key == Key.D && Keyboard.Modifiers == ModifierKeys.Alt) { address.Focus(); address.SelectAll(); }
        else if (key == Key.F && Keyboard.Modifiers == ModifierKeys.Control) { filter.Focus(); filter.SelectAll(); }
        else if (key == Key.Up && Keyboard.Modifiers == ModifierKeys.Alt) GoUp();
        else if (key == Key.Left && Keyboard.Modifiers == ModifierKeys.Alt) GoBack();
        else if (key == Key.Enter && address.IsKeyboardFocusWithin) Navigate(address.Text);
        else if (key == Key.Down && (filter.IsKeyboardFocusWithin || address.IsKeyboardFocusWithin) && entries.Items.Count > 0)
        {
            entries.ScrollIntoView(entries.Items[0]);
            entries.UpdateLayout();
            var first = entries.ItemContainerGenerator.ContainerFromIndex(0) as ListBoxItem;
            if (first != null) first.Focus();
        }
        else if (key == Key.Enter && filter.IsKeyboardFocusWithin)
        {
            if (entries.Items.Count == 1) Activate(entries.Items[0] as Entry);
        }
        else if (key == Key.Enter && entries.IsKeyboardFocusWithin) {
            if (Keyboard.Modifiers == ModifierKeys.Control) Confirm();
            else Activate(entries.SelectedItem as Entry);
        } else return;
        e.Handled = true;
    }

    void Activate(Entry row)
    {
        if (row == null || busy) return;
        if (row.Folder) Navigate(row.Path);
        else Choose(row.Path);
    }

    void Confirm()
    {
        if (!confirm.IsEnabled) return;
        if (AddressChanged()) { Navigate(address.Text, true, false, true); return; }
        var row = entries.SelectedItem as Entry;
        if (kind == "folder") Choose(row == null ? current : row.Path);
        else if (row != null && !row.Folder) Choose(row.Path);
    }

    void Choose(string path)
    {
        SelectedPath = path;
        DialogResult = true;
    }

    async void Navigate(string input, bool remember = true, bool returning = false, bool confirmFolder = false)
    {
        if (String.IsNullOrWhiteSpace(input)) return;
        if (pending != null) pending.Cancel();
        var request = pending = new CancellationTokenSource();
        CancellationToken token = request.Token;
        busy = true;
        problem.Text = "";
        UpdateButtons();
        try
        {
            string raw = input.Trim().Trim('"');
            string path = Path.GetFullPath(Path.IsPathRooted(raw) || current == null ? raw : Path.Combine(current, raw));
            bool folder = await Task.Run(() => (File.GetAttributes(path) & FileAttributes.Directory) != 0, token);
            token.ThrowIfCancellationRequested();
            if (!folder || confirmFolder && kind == "folder")
            {
                if (folder || Accepts(path)) Choose(path);
                else problem.Text = "请选择" + (kind == "folder" ? "文件夹" : kind == "shortcut" ? ".lnk 快捷方式" : ".exe 程序");
                return;
            }
            var list = await Task.Run(() => ReadFolder(path, token), token);
            token.ThrowIfCancellationRequested();
            if (returning) history.Pop();
            else if (remember && current != null && !String.Equals(current, path, StringComparison.OrdinalIgnoreCase))
                history.Push(current);
            current = path;
            foreach (var location in locations)
                location.Key.Tag = String.Equals(location.Value, current, StringComparison.OrdinalIgnoreCase) ? "active" : null;
            address.Text = path;
            directory = list;
            if (filter.Text.Length == 0) ApplyFilter();
            else filter.Clear();
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            if (!token.IsCancellationRequested) problem.Text =
                ex is UnauthorizedAccessException ? "无法访问此位置" : "无法打开此位置，请检查路径";
        }
        finally
        {
            if (pending == request) { pending = null; busy = false; UpdateButtons(); }
            request.Dispose();
        }
    }
}
