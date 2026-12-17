using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

class StopwatchDeadline
{
    readonly long until;
    public static long Now
    {
        get {
            return Stopwatch.GetTimestamp() * 1000 / Stopwatch.Frequency;
        }
    }
    public StopwatchDeadline(int ms)
    {
        until = Now + ms;
    }
    public bool Expired
    {
        get {
            return Now >= until;
        }
    }
}

class Server : ApplicationContext
{
    readonly Workspace workspace;
    readonly Control dispatch = new Control();
    readonly System.Windows.Forms.Timer watch = new System.Windows.Forms.Timer { Interval = 160 };
    readonly System.Windows.Forms.Timer zoomRelease = new System.Windows.Forms.Timer { Interval = 32 };
    readonly CancellationTokenSource stopping = new CancellationTokenSource();
    static readonly object outputLock = new object();
    static readonly JavaScriptSerializer outputJson = new JavaScriptSerializer();
    long expires;
    volatile bool leased, ending, closed;
    bool capturing;
    bool wheeling;
    Rectangle libraryBounds;
    IntPtr libraryMonitor;
    Action closeChooser;
    DirectDropReceiver dropReceiver;
    string dropTheme;
    bool receiveDrops;
    public Server(Workspace w)
    {
        workspace = w;
        workspace.Permitted = () => !ending && !closed && leased && StopwatchDeadline.Now < Interlocked.Read(ref expires);
        workspace.StateChanged = (id, state) => Send(new { @event = "state", objectId = id, state = state });
        workspace.DispatchCanvas = action => dispatch.BeginInvoke((Action)(() => {
            if (closed || ending) return;
            try { action(); }
            catch (Exception) { Stop(null); }
        }));
        bool panQueued = false;
        int panX = 0, panY = 0;
        workspace.NavigationInput = held => dispatch.BeginInvoke((Action)(() => {
            if (!workspace.Permitted()) return;
            Send(new { @event = "navigation", modifier = held });
            if (held) zoomRelease.Start();
        }));
        workspace.PanInput = (phase, x, y) => {
            if (phase == "move")
            {
                panX = x;
                panY = y;
                if (panQueued) return;
                panQueued = true;
            }
            dispatch.BeginInvoke((Action)(() => {
                if (phase == "move") { panQueued = false; x = panX; y = panY; }
                if (workspace.Permitted()) Send(new { @event = "zoomWheel", pan = phase, x, y });
            }));
        };
        workspace.CaptionInput = (id, phase, x, y, shift, ctrl, alt) => dispatch.BeginInvoke((Action)(() => {
            if (workspace.Permitted()) Send(new { @event = "caption", objectId = id, phase, x, y, shift, ctrl, alt });
        }));
        var handle = dispatch.Handle;
        expires = StopwatchDeadline.Now + 10000;
        watch.Tick += (s, e) =>
        {
            try
            {
                if (ending)
                    return;
                if (StopwatchDeadline.Now >= Interlocked.Read(ref expires) || !Win.IsWindow(workspace.Host) || !Win.DesktopReady())
                {
                    Stop(null);
                    return;
                }
                if (leased)
                {
                    workspace.Observe();
                    if (closeChooser == null)
                        workspace.ObserveArrivals((choice, ownerId, foreground) =>
                            Send(new { @event = "collected", windows = new[] { choice }, ownerId, foreground }));
                }
            }
            catch (Exception)
            {
                Stop(null);
            }
        };
        // Poll only during a gesture, including when the editor owns keyboard focus.
        zoomRelease.Tick += (s, e) => {
            if (Win.GetAsyncKeyState(0x5b) < 0 || Win.GetAsyncKeyState(0x5c) < 0) return;
            zoomRelease.Stop();
            var point = workspace.EndWheelGesture();
            if (!wheeling) return;
            wheeling = false;
            if (workspace.Permitted()) Send(new { @event = "zoomWheel", end = true, x = point.X, y = point.Y });
        };
        watch.Start();
        var reader = new Thread(Read) { IsBackground = true };
        reader.Start();
    }
    public static void Send(object obj)
    {
        lock (outputLock)
        {
            try
            {
                Console.WriteLine(outputJson.Serialize(obj));
                Console.Out.Flush();
            }
            catch (System.IO.IOException)
            {
            }
        }
    }
    void Read()
    {
        // A legal canvas batch can contain 256 windows with 256 rectangular
        // cut-outs each. A 32 KiB line limit used to disconnect the workspace.
        const int maxRequestLength = 8 * 1024 * 1024;
        var inputJson = new JavaScriptSerializer { MaxJsonLength = maxRequestLength };
        long lastId = 0;
        long? closeId = null;
        bool minimize = false, restoreHost = false;
        bool greeted = false;
        try
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (line.Length > maxRequestLength)
                    break;
                long received = StopwatchDeadline.Now;
                long id = 0;
                try
                {
                    var request = inputJson.Deserialize<Dictionary<string, object>>(line);
                    id = Convert.ToInt64(request["id"], CultureInfo.InvariantCulture);
                    if (closed)
                        break;
                    if (id <= lastId)
                        throw new InvalidOperationException("stale-operation");
                    lastId = id;
                    string op = request["op"] as string;
                    if (op == "close")
                    {
                        closeId = id;
                        object value;
                        minimize = workspace.Permitted() && request.TryGetValue("minimize", out value) && true.Equals(value);
                        restoreHost = minimize && request.TryGetValue("restoreHost", out value) && true.Equals(value);
                        break;
                    }
                    if (StopwatchDeadline.Now >= Interlocked.Read(ref expires))
                        break;
                    if (op == "hello")
                    {
                        greeted = true;
                        Send(new { id, ok = true, result = new { protocol = Program.ProtocolVersion, recovered = workspace.Recovered } });
                        continue;
                    }
                    // Cold WPF construction can occupy the STA for several seconds.
                    // Renew on receipt while the previous grant is still live.
                    if (op == "lease" && greeted)
                    {
                        int ttl = Convert.ToInt32(request["ttlMs"]);
                        long now = StopwatchDeadline.Now;
                        if (now >= Interlocked.Read(ref expires))
                            break;
                        if (ttl < 1 || ttl > 3000 || received + ttl <= now)
                            throw new InvalidOperationException("invalid-lease");
                        Interlocked.Exchange(ref expires, received + ttl);
                        if (!leased)
                        {
                            libraryBounds = HostBounds();
                            libraryMonitor = Win.MonitorFromWindow(workspace.Host, 2);
                        }
                        leased = true;
                        Send(new { id, ok = true, result = new {} });
                        continue;
                    }
                    if (!workspace.Permitted())
                        throw new InvalidOperationException("lease-expired");
                    dispatch.BeginInvoke((Action)(() => Handle(id, op, request, received)));
                }
                catch (Exception ex)
                {
                    SendError(id, ex);
                }
            }
        }
        catch (Exception)
        {
        }
        ending = true;
        try
        {
            dispatch.BeginInvoke((Action)(() => Stop(closeId, minimize, restoreHost)));
        }
        catch (InvalidOperationException)
        {
        }
    }
    Rectangle HostBounds()
    {
        var h = workspace.Host;
        int pid;
        Box box;
        return Win.GetWindowThreadProcessId(h, out pid) != 0 && pid == workspace.HostPid &&
               Win.IsWindowVisible(h) && !Win.IsIconic(h) && !Win.IsZoomed(h) && Win.GetWindowRect(h, out box)
               ? box.Rectangle : Rectangle.Empty;
    }
    bool RestoreHost()
    {
        var r = libraryBounds;
        var current = HostBounds();
        if (r.IsEmpty || current.IsEmpty || libraryMonitor == IntPtr.Zero ||
            Win.MonitorFromWindow(workspace.Host, 2) != libraryMonitor) return false;
        if (current == r) return true;
        return Win.SetWindowPos(workspace.Host, IntPtr.Zero, r.X, r.Y, r.Width, r.Height, 0x0214) && HostBounds() == r;
    }
    async void Stop(long? id, bool minimize = false, bool restoreHost = false)
    {
        if (closed)
            return;
        closed = true;
        watch.Stop();
        zoomRelease.Dispose();
        if (dropReceiver != null) dropReceiver.Dispose();
        stopping.Cancel();
        if (closeChooser != null)
            closeChooser();
        try
        {
            var work = workspace.EnrollmentWork;
            if (work != null) await work;
            // An expired session, a lost host or EOF always gets ordinary recovery.
            bool switching = minimize && StopwatchDeadline.Now < Interlocked.Read(ref expires)
                             && Win.IsWindow(workspace.Host) && Win.DesktopReady();
            var results = workspace.CloseAll(switching);
            bool hostRestored = switching && restoreHost && StopwatchDeadline.Now < Interlocked.Read(ref expires) && RestoreHost();
            if (id.HasValue)
                Send(new { id = id.Value, ok = true, result = new { results = results, hostRestored } });
            else
                Send(new { @event = "released", results = results });
        }
        catch (Exception)
        {
            Send(new { id = id, ok = false, error = "release-unconfirmed" });
        }
        finally
        {
            ExitThread();
        }
    }
    async Task Select(long id, bool drag, PickerTheme theme, bool canvas, HashSet<string> layoutKeys)
    {
        if (closeChooser != null)
            throw new InvalidOperationException("picker-open");
        using (var lifetime = new PickerLifetime()) await SelectWindows(id, drag, lifetime, theme, canvas, layoutKeys);
    }
    async Task SelectWindows(long id, bool drag, PickerLifetime lifetime, PickerTheme theme, bool canvas, HashSet<string> layoutKeys)
    {
        Placement baseline = new Placement();
        Rectangle frame = Rectangle.Empty;
        Task<IEnumerable<Candidate>> list;
        var reading = new CancellationTokenSource();
        try
        {
            if (drag)
            {
                var strip = new DropStrip(workspace.Host, workspace.HostPid, theme);
                if (!workspace.Permitted())
                {
                    strip.Close();
                    return;
                }
                closeChooser = strip.Close;
                if (!strip.Receive() || strip.Choice == null)
                {
                    if (!closed)
                        Send(new { id = id, ok = true, result = new { windows = new object[0] } });
                    return;
                }
                list = Task.FromResult<IEnumerable<Candidate>>(new[] { strip.Choice });
                baseline = strip.Baseline;
                frame = strip.InitialFrame;
            }
            else
                list = workspace.PickerChoices(layoutKeys, canvas, reading.Token);
            if (!workspace.Permitted())
                return;
            var picker = new Picker(list, theme, drag);
            if (!workspace.Permitted())
            {
                picker.Close();
                return;
            }
            closeChooser = picker.Close;
            var picked = picker.ShowFor(workspace) == true ? picker.Selected : new List<Candidate>();
            if (closed)
                return;
            if (canvas && !drag && picked.Count != 0)
            {
                closeChooser = delegate {};
                var windows = await workspace.CollectCanvas(picked, lifetime, picker.AllowPreview, false);
                if (!closed) Send(new { id, ok = true, result = new { windows, unavailable = picked.Count - windows.Length } });
                return;
            }
            var objects = new List<object>();
            int unavailable = 0;
            foreach (var c in picked)
            {
                if (!lifetime.Continuous(c))
                {
                    unavailable++;
                    continue;
                }
                try
                {
                    var link = workspace.Claim(c, drag ? (Placement?)baseline : null, frame, picker.AllowPreview, canvas, reopen: canvas);
                    objects.Add(link);
                }
                catch (InvalidOperationException)
                {
                    unavailable++;
                }
            }
            Send(new { id = id, ok = true, result = new { windows = objects, unavailable = unavailable } });
        }
        finally
        {
            reading.Cancel();
            reading.Dispose();
            closeChooser = null;
        }
    }
    void SelectTarget(long id, Dictionary<string, object> request)
    {
        if (closeChooser != null) throw new InvalidOperationException("picker-open");
        var picker = new TargetPicker(PickerTheme.FromRequest(request), request["kind"] as string);
        if (!workspace.Permitted())
        {
            picker.Close();
            return;
        }
        closeChooser = picker.Close;
        try
        {
            bool accepted = picker.ShowFor(workspace) == true;
            if (!closed && workspace.Permitted())
                Send(new { id = id, ok = true, result = new { path = accepted ? picker.SelectedPath : null } });
        }
        finally { closeChooser = null; }
    }
    async Task<object> Reconnect(HashSet<string> layoutKeys)
    {
        if (closeChooser != null) throw new InvalidOperationException("picker-open");
        workspace.KeepSavedInstances(layoutKeys);
        closeChooser = delegate {};
        try
        {
            using (var lifetime = new PickerLifetime())
            {
                var saved = workspace.SavedChoices(layoutKeys).Where(c => c.InSavedLayout).ToList();
                return new { windows = await workspace.CollectCanvas(saved, lifetime, false, true) };
            }
        }
        finally { closeChooser = null; }
    }
    static int Radius(Dictionary<string, object> row)
    {
        return row.ContainsKey("radius") ? Math.Max(0, Math.Min(48, Number(row, "radius"))) : 0;
    }
    static CanvasItem[] ReadSurfaces(object input, int limit, bool thumbnails = false)
    {
        var rows = input as System.Collections.IList;
        if (rows == null || rows.Count > limit) throw new ArgumentException();
        var items = new List<CanvasItem>();
        foreach (Dictionary<string, object> row in rows)
        {
            var occlusions = row["occlusions"] as System.Collections.IList;
            if (occlusions == null || occlusions.Count > 256) throw new ArgumentException();
            var holes = occlusions.Cast<Dictionary<string, object>>().Select(RectValue).ToArray();
            var controls = row.ContainsKey("controls") ? RectValue((Dictionary<string, object>)row["controls"]) : Rectangle.Empty;
            var rect = ReadRect(row);
            if (!controls.IsEmpty && (!rect.Contains(controls) || controls.Width > 1600 || controls.Height > 480))
                controls = Rectangle.Empty;
            var content = Size.Empty;
            if (row.ContainsKey("content"))
            {
                var dimensions = (Dictionary<string, object>)row["content"];
                content = new Size(Number(dimensions, "width"), Number(dimensions, "height"));
                if (content.Width < 1 || content.Height < 1 || content.Width > 32767 || content.Height > 32767)
                    throw new ArgumentException();
            }
            var item = new CanvasItem { Id = row["objectId"] as string, Rect = rect,
                                       Controls = controls, Radius = Radius(row),
                                       Outline = !thumbnails && row.ContainsKey("outline") ? Math.Max(0, Math.Min(12, Number(row, "outline"))) : 0,
                                       HoleRadii = occlusions.Cast<Dictionary<string, object>>().Select(Radius).ToArray(),
                                       Moving = row.ContainsKey("moving") && true.Equals(row["moving"]),
                                       Minimap = thumbnails && row.ContainsKey("minimap") && true.Equals(row["minimap"]),
                                       Dimmed = !thumbnails && row.ContainsKey("dimmed") && true.Equals(row["dimmed"]),
                                       Oversized = row.ContainsKey("oversized") && true.Equals(row["oversized"]),
                                       Content = content,
                                       Caption = row.ContainsKey("caption") && true.Equals(row["caption"]),
                                       Mirror = row.ContainsKey("mirror") && true.Equals(row["mirror"]),
                                       ZoomPreview = row.ContainsKey("zoomPreview") && true.Equals(row["zoomPreview"]),
                                       Maximized = row.ContainsKey("maximized") && true.Equals(row["maximized"]),
                                       Clip = RectValue((Dictionary<string, object>)row["clip"]), Holes = holes };
            if (!thumbnails && item.Mirror && holes.Length > 0 &&
                row.ContainsKey("selectionMark") && true.Equals(row["selectionMark"]))
            {
                var mark = holes[holes.Length - 1];
                if (mark.Width <= 128 && Math.Abs(mark.Width - mark.Height) <= 1 &&
                    item.HoleRadii.Last() >= mark.Width / 2 - 1 && rect.Contains(mark) && item.Clip.Contains(mark) &&
                    !controls.IntersectsWith(mark) && !holes.Take(holes.Length - 1).Any(mark.IntersectsWith))
                    item.Selection = mark;
            }
            int last = holes.Length - (item.Selection.IsEmpty ? 1 : 2);
            object waypoint;
            if (!thumbnails && item.Mirror && last >= 0 && row.TryGetValue("waypoint", out waypoint) &&
                waypoint is string && ((string)waypoint).Length <= 180)
            {
                var label = holes[last];
                if (label.Height >= 10 && label.Height <= 160 && label.Width <= 1024 && label.Width >= label.Height - 2 &&
                    rect.Contains(label) && item.Clip.Contains(label) && !controls.IntersectsWith(label) &&
                    !holes.Take(last).Any(label.IntersectsWith)) item.Waypoint = (string)waypoint;
            }
            if (item.Waypoint != null) --last;
            if (!thumbnails && item.Caption && item.Mirror && !item.Maximized && controls.IsEmpty && last >= 0 &&
                row.ContainsKey("overviewControls") && true.Equals(row["overviewControls"]))
            {
                var strip = holes[last];
                if (strip.Width <= 1600 && strip.Height <= 480 && strip.Width >= strip.Height &&
                    rect.Contains(strip) && item.Clip.Contains(strip) &&
                    !holes.Where((hole, i) => i != last).Any(strip.IntersectsWith)) item.Strip = strip;
            }
            items.Add(item);
        }
        return items.ToArray();
    }
    long layoutRevision;
    static PanFrame ReadPan(Dictionary<string, object> row)
    {
        var frame = new PanFrame { Delta = new Point(Number(row, "dx"), Number(row, "dy")), Stroke = Number(row, "stroke") };
        object value;
        frame.MarkerOnly = row.TryGetValue("markerOnly", out value) && true.Equals(value);
        if (row.TryGetValue("factor", out value) && value != null)
        {
            int factor = Number(row, "factor");
            if (factor < 1024 || factor > 4194304) throw new ArgumentException();
            frame.Factor = factor / 65536.0;
        }
        if (row.TryGetValue("areas", out value) && value != null)
        {
            var areas = value as System.Collections.IList;
            if (areas == null || areas.Count < 1 || areas.Count > 96 || !frame.Delta.IsEmpty) throw new ArgumentException();
            frame.Areas = areas.Cast<Dictionary<string, object>>().Select(RectValue).ToArray();
        }
        var blockers = row["blockers"] as System.Collections.IList;
        if (blockers == null || blockers.Count > 128 || frame.Stroke < 1 || frame.Stroke > 32 ||
            Math.Abs((long)frame.Delta.X) > 65536 || Math.Abs((long)frame.Delta.Y) > 65536) throw new ArgumentException();
        frame.Blockers = blockers.Cast<Dictionary<string, object>>().Select(RectValue).ToArray();
        frame.BlockerRadii = blockers.Cast<Dictionary<string, object>>().Select(Radius).ToArray();
        if (row.TryGetValue("viewport", out value) && value != null)
        {
            frame.Viewport = RectValue((Dictionary<string, object>)value);
            if (frame.Viewport.Width > 4096 || frame.Viewport.Height > 4096) throw new ArgumentException();
        }
        if (row.TryGetValue("marquee", out value) && value != null)
        {
            frame.Marquee = RectValue((Dictionary<string, object>)value);
            if (frame.Marquee.Width > 32768 || frame.Marquee.Height > 32768) throw new ArgumentException();
        }
        return frame;
    }
    async void Handle(long id, string op, Dictionary<string, object> request, long received)
    {
        try
        {
            if (closed)
                return;
            object result;
            if (!workspace.Permitted())
                throw new InvalidOperationException("lease-expired");
            if (op == "keepAcrylicWhenInactive")
            {
                PickerSurface.SetKeepAcrylicWhenInactive(true.Equals(request["enabled"]));
                Send(new { id, ok = true, result = new {} });
                return;
            }
            if (op == "fullscreen")
            {
                workspace.SetFullscreen(true.Equals(request["enabled"]));
                Send(new { id, ok = true, result = new {} });
                return;
            }
            if (op == "watchZoom")
            {
                if (!true.Equals(request["enabled"])) { zoomRelease.Stop(); wheeling = false; }
                workspace.WatchZoom(true.Equals(request["enabled"]) ? ReadRect(request) : Rectangle.Empty,
                    (x, y, deltaY) => dispatch.BeginInvoke((Action)(() => {
                        if (!workspace.Permitted()) return;
                        Send(new { @event = "zoomWheel", x, y, deltaY, held = true });
                        wheeling = true;
                        zoomRelease.Start();
                    })));
                Send(new { id, ok = true, result = new {} });
                return;
            }
            if (op == "autoCollect")
            {
                workspace.AutoCollect(true.Equals(request["enabled"]));
                Send(new { id, ok = true, result = new {} });
                return;
            }
            if (op == "watchDrops")
            {
                receiveDrops = true.Equals(request["enabled"]);
                if (!receiveDrops && dropReceiver != null) dropReceiver.CancelDrag();
                if (receiveDrops)
                {
                    string key = request.ContainsKey("theme") ? Workspace.Json.Serialize(request["theme"]) : "";
                    if (dropReceiver == null || dropTheme != key)
                    {
                        if (dropReceiver != null) dropReceiver.Dispose();
                        dropReceiver = null;
                        var theme = PickerTheme.FromRequest(request);
                        workspace.CaptionTheme(theme, key);
                        dropReceiver = new DirectDropReceiver(workspace, theme,
                            () => receiveDrops && closeChooser == null, choice => Send(new { @event = "dropped", windows = new[] { choice } }));
                        dropTheme = key;
                        Picker.PrepareTemplates();
                    }
                }
                Send(new { id, ok = true, result = new {} });
                return;
            }
            if (op == "pick" || op == "drag" || op == "reconnect")
            {
                object value;
                var keys = request.TryGetValue("layoutKeys", out value) ? value as System.Collections.IList : null;
                var layoutKeys = new HashSet<string>(StringComparer.Ordinal);
                if (keys != null)
                    foreach (var key in keys.OfType<string>().Take(4096))
                        if (key.Length == 64) layoutKeys.Add(key);
                if (op == "reconnect")
                    Send(new { id, ok = true, result = await Reconnect(layoutKeys) });
                else
                    await Select(id, op == "drag", PickerTheme.FromRequest(request), request.ContainsKey("canvas") && true.Equals(request["canvas"]), layoutKeys);
                return;
            }
            if (op == "targetIcon")
            {
                string png = await TargetIcon.Read(request["path"] as string, workspace.Permitted);
                if (!closed && workspace.Permitted())
                    Send(new { id, ok = true, result = new { png } });
                return;
            }
            if (op == "target")
            {
                SelectTarget(id, request);
                return;
            }
            if (op == "cancelPicker")
            {
                if (closeChooser != null)
                    closeChooser();
                result = new {};
            }
            else if (op == "release")
                result = new { results = new[] { workspace.Release(request["objectId"] as string) } };
            else if (op == "windowTarget")
                result = new { target = await workspace.WindowTarget(workspace.Find(request["objectId"] as string)) };
            else if (op == "collectedTargets")
                result = new { windows = await workspace.CollectedTargets(((System.Collections.IList)request["objectIds"]).OfType<string>()) };
            else if (op == "launch")
                result = new { window = await workspace.Launch(request["kind"] as string, request["path"] as string,
                    groupWindow: request.ContainsKey("groupWindow") && true.Equals(request["groupWindow"])) };
            else if (op == "duplicateWindow")
                result = new { window = await workspace.Duplicate(workspace.Find(request["objectId"] as string)) };
            else if (op == "closeWindow")
            {
                workspace.RequestClose(workspace.Find(request["objectId"] as string));
                result = new {};
            }
            else if (op == "focusCanvas")
                result = new { focused = await workspace.FocusCanvas(workspace.Find(request["objectId"] as string)) };
            else if (op == "syncCanvas")
            {
                long revision = ++layoutRevision;
                object thumbnails, pan;
                var previews = request.TryGetValue("thumbnails", out thumbnails) ? ReadSurfaces(thumbnails, 32, true) : new CanvasItem[0];
                var items = ReadSurfaces(request["items"], 256);
                bool relative = request.ContainsKey("clientRelative") && true.Equals(request["clientRelative"]);
                var frame = relative && request.TryGetValue("pan", out pan) && pan is Dictionary<string, object>
                    ? ReadPan((Dictionary<string, object>)pan) : null;
                var pixels = frame != null && frame.Areas != null && items.Any(item => item.Moving)
                    ? await WidgetPlane.Prepare(workspace.Host, frame.Areas) : null;
                if (closed || revision != layoutRevision)
                {
                    if (pixels != null) pixels.Dispose();
                    result = new { unavailable = new string[0] };
                }
                else result = workspace.SyncCanvas(items, previews, relative, frame, pixels);
            }
            else if (op == "finishHostMove")
            {
                bool fresh = StopwatchDeadline.Now - received < 150;
                bool moved = fresh && workspace.FinishHostMove();
                object ended;
                if (request.TryGetValue("ended", out ended) && true.Equals(ended))
                    moved |= workspace.EndHostDrag(fresh && request.ContainsKey("rect") ? ReadRect(request) : (Rectangle?)null);
                result = new { moved };
            }
            else if (op == "moveHost")
                result = new { moved = StopwatchDeadline.Now - received < 67 && await workspace.MoveHost(ReadRect(request)) };
            else if (op == "pair")
            {
                var items = request["items"] as System.Collections.IList;
                if (items == null || items.Count != 2)
                    throw new ArgumentException();
                var first = (Dictionary<string, object>)items[0];
                var second = (Dictionary<string, object>)items[1];
                result =
                    workspace.PresentPair(workspace.Find(first["objectId"] as string), ReadRect(first),
                                          workspace.Find(second["objectId"] as string), ReadRect(second));
            }
            else
            {
                var r = workspace.Find(request["objectId"] as string);
                switch (op)
                {
                case "preview":
                    if (!r.AllowPreview || !Win.IsWindowVisible(workspace.Host) ||
                        Win.IsIconic(workspace.Host) || !workspace.Identity(r) || !Win.Current(r.Handle) ||
                        Win.CaptureRestricted(r.Handle))
                        result = new { dataUrl = (string)null };
                    else if (Win.IsIconic(r.Handle))
                        result = new { dataUrl = (string)null, parked = r.State == "parked" };
                    else if (capturing)
                        result = new { dataUrl = (string)null, busy = true };
                    else
                    {
                        string data = null;
                        capturing = true;
                        try
                        {
                            using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(stopping.Token))
                            {
                                deadline.CancelAfter(1500);
                                int width = PreviewExtent(request, "width"), height = PreviewExtent(request, "height");
                                data = await Preview.Once(r.Handle, width, height, deadline.Token);
                            }
                        }
                        finally
                        {
                            capturing = false;
                        }
                        if (closed)
                            return;
                        if (!workspace.Permitted() || !r.AllowPreview || !workspace.Identity(r) ||
                            !Win.Current(r.Handle) || !Win.IsWindowVisible(r.Handle) || Win.IsIconic(r.Handle) ||
                            Win.CaptureRestricted(r.Handle))
                            data = null;
                        r.HadPreview = r.HadPreview || data != null;
                        result = new { dataUrl = data };
                    }
                    break;
                case "present":
                    result = new { state = workspace.Present(r, ReadRect(request)) };
                    break;
                case "park":
                    result = new { state = workspace.ReturnToCanvas(
                                       r, request.ContainsKey("hasPreview") &&
                                              Object.Equals(request["hasPreview"], true)) };
                    break;
                default:
                    throw new InvalidOperationException("unknown-operation");
                }
            }
            Send(new { id = id, ok = true, result = result });
        }
        catch (Exception ex)
        {
            if (!closed)
                SendError(id, ex);
        }
    }
    static void SendError(long id, Exception ex)
    {
        string code = ex is InvalidOperationException &&
                              System.Text.RegularExpressions.Regex.IsMatch(ex.Message, "^[a-z-]+$")
                          ? ex.Message
                          : "operation-unavailable";
        Send(new { id, ok = false, error = code });
    }
    static int Number(Dictionary<string, object> map, string key)
    {
        if (!(map[key] is int))
            throw new ArgumentException();
        return (int)map[key];
    }
    static int PreviewExtent(Dictionary<string, object> request, string key)
    {
        object value;
        if (!request.TryGetValue(key, out value)) return Preview.MaxEdge;
        if (!(value is int) || (int)value < 1 || (int)value > Preview.MaxEdge)
            throw new ArgumentOutOfRangeException(key);
        return (int)value;
    }
    static Rectangle ReadRect(Dictionary<string, object> request)
    {
        return RectValue((Dictionary<string, object>)request["rect"]);
    }
    static Rectangle RectValue(Dictionary<string, object> rect)
    {
        var target =
            new Rectangle(Number(rect, "x"), Number(rect, "y"), Number(rect, "width"), Number(rect, "height"));
        if (target.Width <= 0 || target.Height <= 0 || target.Width > 65536 || target.Height > 65536 ||
            Math.Abs((long)target.X) > 1000000 || Math.Abs((long)target.Y) > 1000000)
            throw new ArgumentException();
        return target;
    }
}
class Program
{
    public const int ProtocolVersion = 1;
    [STAThread]
    static int Main(string[] args)
    {
        // The legacy WISP provider can fail when the first WPF surface is
        // created inside a native move loop. Use WM_POINTER in this helper.
        AppContext.SetSwitch("Switch.System.Windows.Input.Stylus.EnablePointerSupport", true);
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length == 1 && args[0] == "--protocol-version")
        {
            Console.WriteLine(ProtocolVersion);
            return 0;
        }
        try
        {
            Win.SetProcessDpiAwarenessContext(new IntPtr(-4));
            var flags = new Dictionary<string, string>();
            bool recovery = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--recover")
                    recovery = true;
                else
                    flags.Add(args[i], args[++i]);
            }
            int hostPid = recovery ? 0 : Int32.Parse(flags["--host-pid"]);
            IntPtr host = recovery ? IntPtr.Zero : new IntPtr(Int64.Parse(flags["--host-window"]));
            int actualPid;
            if (!recovery && (host == IntPtr.Zero || Win.GetWindowThreadProcessId(host, out actualPid) == 0 ||
                              actualPid != hostPid))
                throw new InvalidOperationException("invalid-host-window");
            string session = recovery ? Guid.NewGuid().ToString("N") : flags["--session"];
            if (session.Length == 0 || session.Length > 256)
                throw new InvalidOperationException("invalid-session");
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var w = new Workspace(flags["--state"], session, hostPid, host))
            {
                if (recovery)
                    Server.Send(new { @event = "recovered", results = w.Recovered });
                else
                    Application.Run(new Server(w));
            }
            return 0;
        }
        catch (Exception ex)
        {
            string code = System.Text.RegularExpressions.Regex.IsMatch(ex.Message, "^[a-z-]+$")
                              ? ex.Message
                              : "helper-unavailable";
            Console.Error.WriteLine("native-startup {0} 0x{1:X8} {2}", ex.GetType().Name, ex.HResult,
                                    ex.TargetSite == null ? "" : ex.TargetSite.Name);
            Server.Send(new { @event = "error", error = code });
            return 1;
        }
    }
}
