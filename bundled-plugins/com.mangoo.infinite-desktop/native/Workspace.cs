using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

class Record
{
    public string ObjectId, State, Intent, Monitor, Title, App;
    public long Hwnd, Started, Sequence;
    public int Pid;
    public Placement Original, Confirmed;
    public Box OriginalFrame, LastFrame, Target, OriginalWorkArea;
    public bool Changed, AllowPreview, HadPreview, Incomplete, DragBaseline, CanvasOnly;
    public CanvasOriginal Canvas;
    [ScriptIgnore] public bool Automatic, Presented, HiddenToTray, RecoveredPlacement, Enrolling, FullscreenMarked;
    [ScriptIgnore] public Task<Dictionary<IntPtr, object>> PendingTargets;
    [ScriptIgnore] public long HiddenSince, CloseRequestedAt, RestoringSince;
    [ScriptIgnore] public GroupedExplorerView GroupedView;
    [ScriptIgnore] public string CanvasIcon;
    [ScriptIgnore] public System.Drawing.Rectangle? BeforeMaximize;
    [ScriptIgnore] public Size ProjectedClientRequest;
    [ScriptIgnore] public Rectangle AppliedClip, AppliedRegion, RoundedSource, QueuedMove;
    [ScriptIgnore] public bool FrameGuarded, RequiresFrameClip, ClientCaption, AllowSystemFrame, SlowPlacement, ParkByPosition, IconParked;
    public ContentSize OriginalContentSize;
    [ScriptIgnore]
    public IntPtr Handle
    {
        get {
            return new IntPtr(Hwnd);
        }
    }
    [ScriptIgnore]
    public string Tag
    {
        get {
            return "Mangoo.InfiniteDesktop.Window." + ObjectId;
        }
    }
}
class Journal
{
    public string Owner, Session;
    public List<Record> Windows = new List<Record>();
}
class ReleaseResult
{
    public string objectId, state;
}

partial class Workspace : IDisposable
{
    public static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
    readonly string folder, marker, owner, session;
    readonly Mutex gate;
    bool ownsGate, marked, releasingAll;
    Journal journal;
    readonly List<ReleaseResult> finished = new List<ReleaseResult>();
    readonly List<object> releasePositions = new List<object>();
    readonly HashSet<string> previewGrants = new HashSet<string>(StringComparer.Ordinal);
    readonly HashSet<string> releasedPreviewGrants = new HashSet<string>(StringComparer.Ordinal);
    readonly HashSet<string> releasedCanvasOnly = new HashSet<string>(StringComparer.Ordinal);
    readonly HashSet<string> previousCanvasOnly = new HashSet<string>(StringComparer.Ordinal);
    readonly HashSet<string> automaticInstances = new HashSet<string>(StringComparer.Ordinal);
    public readonly int HostPid;
    public readonly IntPtr Host;
    public readonly List<ReleaseResult> Recovered = new List<ReleaseResult>();
    public Action<string, string> StateChanged;
    public Func<bool> Permitted;

    public Workspace(string folder, string session, int hostPid, IntPtr host)
    {
        this.folder = Path.GetFullPath(folder);
        this.session = session;
        HostPid = hostPid;
        Host = host;
        plane.Owner = mapPlane.Owner = clientEdges.Owner = Host;
        Directory.CreateDirectory(this.folder);
        string login = Win.LoginSid();
        using (var hash = SHA256.Create())
        {
            owner =
                BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(this.folder.ToUpperInvariant())))
                    .Replace("-", "");
        }
        string shared = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                     "Mangoo", "InfiniteDesktop", login);
        Directory.CreateDirectory(shared);
        marker = Path.Combine(shared, "owner.json");
        gate = new Mutex(false, @"Local\Mangoo.InfiniteDesktop." + login);
        try
        {
            try
            {
                ownsGate = gate.WaitOne(0);
            }
            catch (AbandonedMutexException)
            {
                ownsGate = true;
            }
            if (!ownsGate)
                throw new InvalidOperationException("workspace-in-use");
            if (File.Exists(marker))
            {
                var previous = Json.Deserialize<Dictionary<string, string>>(File.ReadAllText(marker));
                if (previous["owner"] != owner)
                    throw new InvalidOperationException("another-profile-recovery-pending");
                journal = Json.Deserialize<Journal>(
                    File.ReadAllText(Path.Combine(this.folder, "window-session.json")));
                if (journal.Owner != owner || journal.Session != previous["session"])
                    throw new InvalidOperationException("journal-mismatch");
                marked = true;
                Recovered.AddRange(CloseAll());
                finished.Clear();
                releasePositions.Clear();
            }
            journal = new Journal { Owner = owner, Session = session };
            // Only the previous local session can supply preview consent. Never
            // accept a grant from the layout or from a renderer-provided key.
            try
            {
                string previous = Path.Combine(this.folder, "last-window-release.json");
                object grants;
                if (File.Exists(previous))
                {
                    var receipt = Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(previous));
                    if (receipt.TryGetValue("previewGrants", out grants) && grants is System.Collections.IList)
                        previewGrants.UnionWith(((System.Collections.IList)grants).OfType<string>());
                    if (receipt.TryGetValue("canvasOnly", out grants) && grants is System.Collections.IList)
                        previousCanvasOnly.UnionWith(((System.Collections.IList)grants).OfType<string>());
                    if (receipt.TryGetValue("automatic", out grants) && grants is System.Collections.IList)
                        automaticInstances.UnionWith(((System.Collections.IList)grants).OfType<string>());
                }
            }
            catch (Exception) { previewGrants.Clear(); previousCanvasOnly.Clear(); automaticInstances.Clear(); }
        }
        catch
        {
            Dispose();
            throw;
        }
    }
    static void Write(string path, object data)
    {
        string tmp = path + ".tmp";
        byte[] bytes = new UTF8Encoding(false).GetBytes(Json.Serialize(data));
        // A Windows reader may briefly deny replacement of the previous journal.
        // Keep the old file intact and bound the wait well below a lease heartbeat.
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                using (var stream = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }
                if (File.Exists(path))
                    File.Replace(tmp, path, null);
                else
                    File.Move(tmp, path);
                return;
            }
            catch (IOException error)
            {
                int code = error.HResult & 0xffff;
                // ReplaceFile may report ERROR_UNABLE_TO_REMOVE_REPLACED
                // instead of a sharing violation. Both paths still exist in
                // this case, so retrying does not discard the prior journal.
                if ((code != 32 && code != 33 && code != 1175) || attempt >= 5) throw;
                Thread.Sleep(10 << attempt);
            }
        }
    }
    void Save()
    {
        Write(Path.Combine(folder, "window-session.json"), journal);
        if (!marked)
        {
            Write(marker, new { owner = owner, session = session });
            marked = true;
        }
    }
    public bool Identity(Record r)
    {
        int pid;
        if (!Win.IsWindow(r.Handle) || Win.GetWindowThreadProcessId(r.Handle, out pid) == 0 || pid != r.Pid ||
            Win.GetProp(r.Handle, r.Tag) != new IntPtr(1))
            return false;
        return Win.SameProcess(pid, r.Started);
    }
    static Box BoxOf(Rectangle r)
    {
        return new Box { Left = r.Left, Top = r.Top, Right = r.Right, Bottom = r.Bottom };
    }
    static bool Near(Rectangle a, Rectangle b)
    {
        return Math.Abs((long)a.Left - b.Left) <= 2 && Math.Abs((long)a.Top - b.Top) <= 2 &&
               Math.Abs((long)a.Right - b.Right) <= 2 && Math.Abs((long)a.Bottom - b.Bottom) <= 2;
    }
    static bool Same(Placement a, Placement b)
    {
        return a.Show == b.Show && Near(a.Normal.Rectangle, b.Normal.Rectangle);
    }
    bool Matches(Record r)
    {
        return Same(Win.Position(r.Handle), r.Confirmed) &&
               (Win.IsIconic(r.Handle) || Near(Win.Frame(r.Handle), r.LastFrame.Rectangle));
    }
    void RequireLive(Record r)
    {
        if (Permitted == null || !Permitted())
            throw new InvalidOperationException("lease-expired");
        if (!Identity(r))
            throw new InvalidOperationException("window-disconnected");
        if (!Win.DesktopReady() || !Win.Current(r.Handle))
            throw new InvalidOperationException("window-desktop-unavailable");
    }
    public Record Find(string id)
    {
        var r = journal.Windows.FirstOrDefault(w => w.ObjectId == id);
        if (r == null)
            throw new InvalidOperationException("window-disconnected");
        return r;
    }
    public void RequestClose(Record r)
    {
        RequireLive(r);
        if (r.Canvas == null || !Win.IsWindowEnabled(r.Handle) || Win.IsHungAppWindow(r.Handle))
            throw new InvalidOperationException("window-busy");
        // The application owns confirmation, cancellation and tray behaviour.
        CanvasWindow.ReturnSource(r);
        if (!Win.PostMessage(r.Handle, 0x0010, IntPtr.Zero, IntPtr.Zero))
            throw new InvalidOperationException("window-close-unavailable");
        r.CloseRequestedAt = StopwatchDeadline.Now;
    }
    string InstanceKey(long started, int pid, long hwnd)
    {
        // Local, owner-specific match. Commands continue to require this
        // session's object ID, tag and live identity.
        var identity = String.Format(System.Globalization.CultureInfo.InvariantCulture,
            "{0}|{1}|{2}|{3}", owner, started, pid, hwnd);
        using (var hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(identity))).Replace("-", "").ToLowerInvariant();
    }
    public bool IsLinked(IntPtr hwnd)
    {
        return journal.Windows.Any(w => w.Handle == hwnd && Identity(w));
    }
    public void KeepSavedInstances(HashSet<string> layoutKeys)
    {
        // A player can stay in the tray across multiple visits. The layout
        // may retain a known instance, but never renew a preview grant.
        foreach (var key in layoutKeys)
            if (previousCanvasOnly.Contains(key) || previewGrants.Contains(key)) releasedCanvasOnly.Add(key);
    }
    static Record CreateRecord(Candidate current, Candidate choice, Placement? baseline, Rectangle initialFrame,
                               bool allowPreview, bool canvas, bool automatic)
    {
        Placement placement = Win.Position(current.Handle);
        Box frame = BoxOf(Win.Frame(current.Handle));
        var r = new Record { ObjectId = Guid.NewGuid().ToString("N"),
                         Hwnd = current.Handle.ToInt64(),
                         Pid = current.Pid,
                         Title = current.Title, App = current.App,
                         Started = current.Started,
                         OriginalContentSize = choice.DragContentSize ?? Win.OriginalContentSize(current.Handle),
                         State = "linked",
                         Original = baseline ?? placement,
                         Confirmed = placement,
                         AllowPreview = allowPreview,
                         Automatic = automatic,
                         CanvasOnly = canvas && !allowPreview,
                         DragBaseline = baseline.HasValue,
                         Changed = baseline.HasValue,
                         OriginalFrame = baseline.HasValue ? BoxOf(initialFrame) : frame,
                         LastFrame = frame,
                         Monitor = (baseline.HasValue ? Screen.FromRectangle(initialFrame)
                                                      : Screen.FromHandle(current.Handle))
                                       .DeviceName };
        r.OriginalWorkArea = BoxOf(Screen.FromRectangle(r.OriginalFrame.Rectangle).WorkingArea);
        if (canvas)
        {
            r.Canvas = CanvasWindow.Snapshot(r.Handle);
            r.State = "canvas";
        }
        return r;
    }
    sealed class Enrollment
    {
        public Candidate Choice, Current;
        public Record Window;
        public object Caption;
        public Task Measurement;
        public int Index;
        public bool Measuring, Failed;
    }
    async Task MeasureRestored(Enrollment entry)
    {
        try
        {
            var r = entry.Window;
            RequireLive(r);
            RequestNormal(r.Handle);
            var limit = new StopwatchDeadline(480);
            var previous = Rectangle.Empty;
            do
            {
                await Task.Delay(12).ConfigureAwait(false);
                if (!Permitted()) return;
            } while (!limit.Expired && !Measured(r, ref previous));
            if (Identity(r)) entry.Caption = Win.Caption(r.Handle);
        }
        catch (Exception) { entry.Failed = true; }
    }
    public Task EnrollmentWork { get; private set; }
    // Foreign GUI threads can spend a full paint cycle on a style or region
    // change. Preserve order within each input queue and bound concurrency.
    static void ForEachClient<T>(IEnumerable<T> items, Func<T, Record> record, Action<T> action, Action<T> finish = null)
    {
        var queues = items.GroupBy(item => {
            int pid;
            return Win.GetWindowThreadProcessId(record(item).Handle, out pid);
        }).OrderByDescending(group => group.Count()).ToArray();
        Action<IEnumerable<T>> run = queue => {
            foreach (var item in queue) action(item);
            // Post restores after the last synchronous style change on this thread.
            if (finish != null) foreach (var item in queue) finish(item);
        };
        if (queues.Length <= 1)
        {
            foreach (var queue in queues) run(queue);
            return;
        }
        var work = System.Collections.Concurrent.Partitioner.Create(queues, true);
        Parallel.ForEach(work, new ParallelOptions { MaxDegreeOfParallelism = 10 }, run);
    }
    public async Task<object[]> CollectCanvas(IList<Candidate> choices, PickerLifetime lifetime, bool allowPreview, bool reconnect)
    {
        var links = new object[choices.Count];
        var pending = new List<Enrollment>();
        var handles = new HashSet<IntPtr>();
        if (!Permitted() || !Win.DesktopReady()) throw new InvalidOperationException("lease-expired");
        // Keep the input dispatcher available during the per-window eligibility
        // checks. The journal and the identity tags below are one uninterrupted step.
        long slice = StopwatchDeadline.Now;
        for (int i = 0; i < choices.Count; ++i)
        {
            if (StopwatchDeadline.Now - slice >= 12)
            {
                await Task.Yield();
                if (!Permitted()) return new object[0];
                slice = StopwatchDeadline.Now;
            }
            var c = choices[i];
            if (!handles.Add(c.Handle) || !lifetime.Continuous(c)) continue;
            try
            {
                if (c.GroupedExplorer || IsLinked(c.Handle))
                {
                    links[i] = reconnect ? Rejoin(c) : Claim(c, null, Rectangle.Empty, allowPreview, canvas: true, reopen: true);
                    continue;
                }
                if (reconnect && Win.Busy(c.Handle, allowNotices: true)) continue;
                var current = Win.Eligible(c.Handle, HostPid);
                if (current == null || current.Pid != c.Pid || current.Started != c.Started ||
                    Win.IsHungAppWindow(c.Handle) || Win.GroupyStrip(c.Handle) != IntPtr.Zero) continue;
                string key = reconnect ? InstanceKey(c.Started, c.Pid, c.Handle.ToInt64()) : null;
                var r = CreateRecord(current, c, null, Rectangle.Empty, reconnect ? previewGrants.Contains(key) : allowPreview,
                                     true, reconnect && automaticInstances.Contains(key));
                pending.Add(new Enrollment { Index = i, Window = r, Choice = c, Current = current });
            }
            catch (InvalidOperationException) { }
        }
        if (!Permitted() || !Win.DesktopReady()) return new object[0];
        pending.RemoveAll(entry => IsLinked(entry.Window.Handle));
        if (pending.Count == 0) return links.Where(link => link != null).ToArray();

        // No HWND has changed yet. Flush the entire recovery set before the
        // first tag, region, opacity or show-state change.
        int start = journal.Windows.Count;
        journal.Windows.AddRange(pending.Select(e => e.Window));
        try { Save(); }
        catch
        {
            journal.Windows.RemoveRange(start, pending.Count);
            throw;
        }
        var accepted = new List<Enrollment>();
        foreach (var entry in pending)
        {
            var r = entry.Window;
            int pid;
            if (!Permitted() || !lifetime.Continuous(entry.Choice) ||
                Win.GetWindowThreadProcessId(r.Handle, out pid) == 0 || pid != r.Pid || !Win.SameProcess(pid, r.Started) ||
                !Win.SetProp(r.Handle, r.Tag, new IntPtr(1)))
            {
                journal.Windows.Remove(r);
                continue;
            }
            r.Enrolling = true;
            accepted.Add(entry);
        }

        // Allocate shared sources before USER32 starts updating many client
        // styles. Creating them in the first frame can wait on every repaint.
        if (accepted.Count > 8)
        {
            var area = PlaneBounds(HostOrigin());
            plane.PrepareOverview(area);
            mapPlane.PrepareOverview(area);
        }
        // Shell and application metadata are optional. Bound them independently
        // of the time taken to restore any number of minimized windows.
        var deadline = Task.Delay(500);
        var selected = accepted.Select(e => e.Current).ToArray();
        var targets = reconnect ? null : Task.Run(() => ReopenTargets(selected));
        var folders = reconnect ? null : Task.Run(() => ReopenFolders(selected));
        var images = new System.Collections.Concurrent.ConcurrentDictionary<System.Windows.Media.Imaging.BitmapSource, string>();
        try
        {
            EnrollmentWork = Task.Run(async () => {
                ForEachClient(accepted, e => e.Window, entry => {
                    try
                    {
                        RequireLive(entry.Window);
                        // Frozen class icons are shared by picker rows. Encode them
                        // on the client workers before changing any window styles.
                        var image = entry.Choice.PickerIcon;
                        entry.Window.CanvasIcon = image == null ? TargetIcon.Window(entry.Window.Handle) :
                            images.GetOrAdd(image, bitmap => TargetIcon.Window(entry.Window.Handle, bitmap));
                        entry.Measuring = BeginCanvas(entry.Window, !entry.Choice.InSavedLayout);
                        if (!entry.Measuring) entry.Caption = Win.Caption(entry.Window.Handle);
                    }
                    catch (Exception) { entry.Failed = true; }
                }, entry => {
                    if (entry.Measuring) entry.Measurement = MeasureRestored(entry);
                });
                await Task.WhenAll(accepted.Where(e => e.Measurement != null).Select(e => e.Measurement));
            });
            await EnrollmentWork;
            if (targets != null) await Task.WhenAny(targets, deadline);
            if (folders != null) await Task.WhenAny(folders, deadline);
        }
        finally
        {
            EnrollmentWork = null;
            foreach (var e in accepted) e.Window.Enrolling = false;
        }
        if (!Permitted()) return new object[0];
        foreach (var e in accepted)
        {
            if (!Permitted()) break;
            var r = e.Window;
            try
            {
                if (e.Failed || !lifetime.Continuous(e.Choice) || !Identity(r)) throw new InvalidOperationException("window-disconnected");
                object target = null;
                var lookup = String.Equals(r.App, "explorer", StringComparison.OrdinalIgnoreCase) ? folders : targets;
                if (lookup != null && lookup.Status == TaskStatus.RanToCompletion)
                    lookup.Result.TryGetValue(r.Handle, out target);
                else r.PendingTargets = lookup;
                links[e.Index] = CanvasLink(r, e.Current, false, target: target, loadIcon: false, caption: e.Caption);
            }
            catch (InvalidOperationException) { if (journal.Windows.Contains(r)) Release(r); }
        }
        return links.Where(link => link != null).ToArray();
    }
    public async Task<object[]> CollectedTargets(IEnumerable<string> ids)
    {
        var requested = new HashSet<string>(ids.Take(256));
        var pending = journal.Windows.Where(r => requested.Contains(r.ObjectId) && r.PendingTargets != null)
                                     .ToDictionary(r => r, r => r.PendingTargets);
        if (pending.Count == 0) return new object[0];
        foreach (var r in pending.Keys) r.PendingTargets = null;
        await Task.WhenAny(Task.WhenAll(pending.Values.Distinct()), Task.Delay(8000));
        var results = new List<object>();
        foreach (var entry in pending)
        {
            object target;
            var r = entry.Key;
            if (entry.Value.Status != TaskStatus.RanToCompletion || !entry.Value.Result.TryGetValue(r.Handle, out target) ||
                !journal.Windows.Contains(r) || !Permitted() || r.Canvas == null || !Identity(r)) continue;
            results.Add(new { objectId = r.ObjectId, reopenTarget = target });
        }
        return results.ToArray();
    }
    public object Rejoin(Candidate c, Placement? baseline = null, Rectangle initialFrame = default(Rectangle))
    {
        if (IsLinked(c.Handle) || Win.Busy(c.Handle, allowNotices: c.InSavedLayout)) throw new InvalidOperationException("window-unavailable");
        string key = InstanceKey(c.Started, c.Pid, c.Handle.ToInt64());
        return Claim(c, baseline, initialFrame, previewGrants.Contains(key), canvas: true, reopen: baseline.HasValue,
                     automatic: !baseline.HasValue && automaticInstances.Contains(key));
    }
    public object Claim(Candidate choice, Placement? baseline, Rectangle initialFrame, bool allowPreview, bool canvas = false,
                        bool reopen = false, bool automatic = false)
    {
        if (!Permitted() || !Win.DesktopReady())
            throw new InvalidOperationException("lease-expired");
        if (canvas && choice.GroupedExplorer) return OpenGroupTab(choice);
        if (canvas && Win.GroupyStrip(choice.Handle) != IntPtr.Zero)
            throw new InvalidOperationException("window-disconnected");
        var r = journal.Windows.FirstOrDefault(w => w.Handle == choice.Handle && Identity(w));
        if (r != null && r.GroupedView != null) return GroupFolderLink(r);
        // Every enrolled canvas window needs local DWM composition, even when
        // its layout predates the last receipt. Only AllowPreview can export pixels.
        bool canvasOnly = (canvas || (r != null && r.Canvas != null)) && !allowPreview;
        bool isNew = r == null;
        if (r != null) RequireLive(r);
        var current = r != null && r.Canvas != null ? choice : Win.Eligible(choice.Handle, HostPid);
        if (current == null || current.Pid != choice.Pid || current.Started != choice.Started)
            throw new InvalidOperationException("window-disconnected");
        if (canvas && Win.IsHungAppWindow(current.Handle))
            throw new InvalidOperationException("window-unavailable");
        if (r == null)
        {
            r = CreateRecord(current, choice, baseline, initialFrame, allowPreview, canvas, automatic);
            journal.Windows.Add(r);
            try { Save(); }
            catch
            {
                // The window has not been tagged or changed. Do not keep a phantom
                // record that the next observation would classify as unconfirmed.
                journal.Windows.Remove(r);
                throw;
            }
            if (!Win.SetProp(r.Handle, r.Tag, new IntPtr(1)))
            {
                journal.Windows.Remove(r);
                Save();
                throw new InvalidOperationException("window-access-denied");
            }
        }
        else
        {
            r.AllowPreview = allowPreview;
            r.CanvasOnly = canvasOnly;
            if (!allowPreview)
                r.HadPreview = false;
            Save();
        }
        if (canvas)
        {
            try
            {
                if (isNew)
                {
                    RequireLive(r);
                    SettleCanvas(r, !choice.InSavedLayout);
                }
                else EnrollCanvas(r.Handle, !choice.InSavedLayout);
            }
            catch
            {
                // A tagged window is journalled before its region is touched.
                // Undo a partially completed enrolment if the picker cannot return it.
                if (isNew) Release(r);
                throw;
            }
        }
        return CanvasLink(r, current, reopen, canvas);
    }
    object CanvasLink(Record r, Candidate current, bool reopen, bool canvas = true, object target = null,
                      bool loadIcon = true, object caption = null)
    {
        if (canvas && loadIcon && r.CanvasIcon == null) r.CanvasIcon = TargetIcon.Window(r.Handle);
        return new { objectId = r.ObjectId, title = current.Title, instanceKey = InstanceKey(r.Started, r.Pid, r.Hwnd),
                     app = current.App,     sourceId = "window:" + r.Hwnd + ":0",
                     state = r.State,       canPreview = r.AllowPreview, contentSize = r.OriginalContentSize,
                     caption = canvas ? caption ?? Win.Caption(r.Handle) : null,
                     iconPng = canvas ? r.CanvasIcon : null,
                     reopenTarget = reopen ? ReopenTarget(current) : target, targetPending = r.PendingTargets != null };
    }
    void Intent(Record r, string op, Rectangle rect)
    {
        r.Intent = op;
        r.Target = BoxOf(rect);
        ++r.Sequence;
        r.Incomplete = true;
        Save();
    }
    static bool Wait(Func<bool> check)
    {
        for (int i = 0; i < 20; i++)
        {
            if (check())
                return true;
            Thread.Sleep(10);
        }
        return check();
    }
    void Confirm(Record r, string state, bool changed)
    {
        if (!Identity(r))
            throw new InvalidOperationException("window-disconnected");
        r.Confirmed = Win.Position(r.Handle);
        r.LastFrame = BoxOf(Win.Frame(r.Handle));
        r.Changed = changed;
        r.State = state;
        r.Incomplete = false;
        Save();
    }
    void CheckControl(Record r)
    {
        RequireLive(r);
        if (Win.Eligible(r.Handle, HostPid) == null)
            throw new InvalidOperationException("window-no-longer-eligible");
        if (r.Incomplete || (r.Changed && !Matches(r)))
        {
            Finish(r, r.Incomplete ? "unconfirmed" : "left-in-windows");
            throw new InvalidOperationException("window-taken-over");
        }
        if (Win.Busy(r.Handle))
            throw new InvalidOperationException("window-busy");
        if (!r.DragBaseline && !r.Changed && !Win.IsIconic(r.Handle))
        {
            r.Original = Win.Position(r.Handle);
            r.OriginalFrame = BoxOf(Win.Frame(r.Handle));
            r.Monitor = Screen.FromHandle(r.Handle).DeviceName;
            r.OriginalWorkArea = BoxOf(Screen.FromHandle(r.Handle).WorkingArea);
        }
    }
    public string Present(Record r, Rectangle target)
    {
        if (!Win.Allowed(Host, target).Contains(target) || target.Width < 100 || target.Height < 64)
            throw new InvalidOperationException("window-outside-workspace");
        foreach (var other in journal.Windows.Where(w => w != r && Presenting(w)).ToArray())
            Park(other, other.HadPreview);
        string state = PositionForWork(r, target, true);
        if (!Clickable(r, target) && Win.GetForegroundWindow() == Host && !Win.Topmost(Host) &&
            !Win.IsHungAppWindow(Host) && !Win.IsHungAppWindow(r.Handle))
        {
            // Keep Windows' foreground decision, and expose the confirmed window
            // immediately above our host so the user's next click reaches it.
            Win.SetWindowPos(r.Handle, Host, 0, 0, 0, 0, 0x0413);
            Win.SetWindowPos(Host, r.Handle, 0, 0, 0, 0, 0x0413);
        }
        if (!Wait(() => Clickable(r, target)))
        {
            Park(r, r.HadPreview);
            throw new InvalidOperationException("window-not-clickable");
        }
        return state;
    }
    static bool Presenting(Record r)
    {
        return r.State == "working" || r.State == "click-to-focus" || r.State == "paired";
    }
    public object PresentPair(Record first, Rectangle left, Record second, Rectangle right)
    {
        if (first == second || left.IntersectsWith(right) || !Win.Allowed(Host, left).Contains(left) ||
            !Win.Allowed(Host, right).Contains(right) || left.Width < 100 || right.Width < 100 ||
            left.Height < 64 || right.Height < 64 ||
            Screen.FromRectangle(left).DeviceName != Screen.FromRectangle(right).DeviceName)
            throw new InvalidOperationException("pair-outside-workspace");
        CheckControl(first);
        CheckControl(second);
        foreach (var other in journal.Windows.Where(w => w != first && w != second && Presenting(w)).ToArray())
            Park(other, other.HadPreview);
        PositionForWork(first, left, false);
        try
        {
            string state = PositionForWork(second, right, true);
            if (!Matches(first) || !Matches(second))
                throw new InvalidOperationException("pair-position-unconfirmed");
            // Raising a background window with SWP_NOACTIVATE can leave the
            // host above it. Place its sibling immediately behind the active
            // member, then verify both surfaces can actually receive a click.
            RequireLive(first);
            if (Win.GetForegroundWindow() == Host && !Win.Topmost(Host) && !Win.IsHungAppWindow(Host) &&
                !Win.IsHungAppWindow(first.Handle) && !Win.IsHungAppWindow(second.Handle) &&
                (!Clickable(first, left) || !Clickable(second, right)))
            {
                Win.SetWindowPos(first.Handle, Host, 0, 0, 0, 0, 0x0013);
                Win.SetWindowPos(second.Handle, first.Handle, 0, 0, 0, 0, 0x0013);
                Win.SetWindowPos(Host, second.Handle, 0, 0, 0, 0, 0x0013);
            }
            if (!Win.SetWindowPos(first.Handle, second.Handle, 0, 0, 0, 0, 0x4013) ||
                !Wait(() => Clickable(first, left) && Clickable(second, right)))
            {
                throw new InvalidOperationException("pair-not-clickable");
            }
            second.State = "paired";
            Save();
            return new { state = state };
        }
        catch
        {
            if (Identity(first) && !first.Incomplete)
                Park(first, first.HadPreview);
            if (Identity(second) && second.Changed && !second.Incomplete)
                Park(second, second.HadPreview);
            throw;
        }
    }
    static bool Clickable(Record window, Rectangle rect)
    {
        return AtCenter(rect) == window.Handle;
    }
    static IntPtr AtCenter(Rectangle rect)
    {
        var center = new Pt { X = rect.Left + rect.Width / 2, Y = rect.Top + rect.Height / 2 };
        return Win.GetAncestor(Win.WindowFromPoint(center), 2);
    }
    void ReadWorkFrame(Record r, bool restoring, out Rectangle raw, out Rectangle frame)
    {
        var deadline = new StopwatchDeadline(900);
        Rectangle previousRaw = Rectangle.Empty, previousFrame = Rectangle.Empty;
        do
        {
            RequireLive(r);
            if (Win.Busy(r.Handle)) throw new InvalidOperationException("window-busy");
            Box bounds;
            if (!Win.GetWindowRect(r.Handle, out bounds)) throw new InvalidOperationException("placement-unavailable");
            raw = bounds.Rectangle;
            frame = Win.Frame(r.Handle);
            // USER32 clears the iconic flag before either coordinate source is
            // necessarily current. A taskbar rectangle is not a frame margin.
            bool coherent = raw.Width > 0 && raw.Height > 0 && frame.Width > 0 && frame.Height > 0 &&
                            Math.Abs((long)raw.Left - frame.Left) <= 64 && Math.Abs((long)raw.Top - frame.Top) <= 64 &&
                            Math.Abs((long)raw.Right - frame.Right) <= 64 && Math.Abs((long)raw.Bottom - frame.Bottom) <= 64;
            if (coherent && !Win.IsIconic(r.Handle) && !Win.IsZoomed(r.Handle) &&
                (!restoring || (previousRaw == raw && previousFrame == frame &&
                                Screen.AllScreens.Any(s => s.Bounds.IntersectsWith(bounds.Rectangle)))))
                return;
            previousRaw = raw;
            previousFrame = frame;
            Thread.Sleep(10);
        } while (!deadline.Expired);
        throw new InvalidOperationException("window-position-unconfirmed");
    }
    string PositionForWork(Record r, Rectangle target, bool activate)
    {
        CheckControl(r);
        if (Win.IsIconic(r.Handle) && r.State != "parked")
            throw new InvalidOperationException("restore-window-in-windows");
        Intent(r, "present", target);
        RequireLive(r);
        bool restoring = Win.IsIconic(r.Handle) || Win.IsZoomed(r.Handle);
        Rectangle normal = Win.Position(r.Handle).Normal.Rectangle;
        if (restoring)
        {
            Win.ShowWindowAsync(r.Handle, 9);
            if (!Wait(() => Identity(r) && !Win.IsIconic(r.Handle) && !Win.IsZoomed(r.Handle)))
                throw new InvalidOperationException("window-position-unconfirmed");
        }
        RequireLive(r);
        if (Win.Busy(r.Handle))
            throw new InvalidOperationException("window-busy");
        Rectangle? applied = null;
        try
        {
            for (int pass = 0; pass < 2; pass++)
            {
                Rectangle raw, frame;
                ReadWorkFrame(r, restoring, out raw, out frame);
                if (applied.HasValue ? raw != applied.Value : Win.Position(r.Handle).Normal.Rectangle != normal)
                    throw new InvalidOperationException("window-taken-over");
                var bounds = Rectangle.FromLTRB(target.Left + (raw.Left - frame.Left), target.Top + (raw.Top - frame.Top),
                                                target.Right + (raw.Right - frame.Right), target.Bottom + (raw.Bottom - frame.Bottom));
                if (bounds.Width <= 0 || bounds.Height <= 0 || !target.Contains(bounds.Left + bounds.Width / 2, bounds.Top + bounds.Height / 2))
                    throw new InvalidOperationException("window-position-unconfirmed");
                RequireLive(r);
                if (!Win.SetWindowPos(r.Handle, IntPtr.Zero, bounds.X, bounds.Y, bounds.Width, bounds.Height, 0x4010))
                    throw new InvalidOperationException("window-position-unconfirmed");
                applied = bounds;
                if (Wait(() => Identity(r) && Near(Win.Frame(r.Handle), target))) break;
            }
            if (!Identity(r) || !Near(Win.Frame(r.Handle), target))
                throw new InvalidOperationException("application-size-unavailable");
        }
        catch
        {
            // Only undo a move if USER32 still has exactly our requested
            // rectangle. A resize, move or active user operation wins.
            Box actual;
            if (applied.HasValue && Identity(r) && !Win.Busy(r.Handle) && !Win.IsIconic(r.Handle) &&
                !Win.IsZoomed(r.Handle) && Win.GetWindowRect(r.Handle, out actual) && actual.Rectangle == applied.Value)
            {
                Confirm(r, "working", true);
                Finish(r, Restore(r));
            }
            throw;
        }
        RequireLive(r);
        if (activate)
            Win.SetForegroundWindow(r.Handle);
        string state = !activate                                                   ? "paired"
                       : Win.GetAncestor(Win.GetForegroundWindow(), 3) == r.Handle ? "working"
                                                                                   : "click-to-focus";
        Confirm(r, state, true);
        return state;
    }
    public string Park(Record r, bool hasPreview)
    {
        RequireLive(r);
        if (r.Incomplete || (r.Changed && !Matches(r)) || (r.Changed && Win.Busy(r.Handle)))
            return Finish(r, r.Incomplete ? "unconfirmed" : "left-in-windows").state;
        if (r.State == "parked")
            return r.State;
        CheckControl(r);
        if (hasPreview && r.HadPreview && !Win.IsIconic(r.Handle))
        {
            Intent(r, "park", Rectangle.Empty);
            RequireLive(r);
            Win.ShowWindowAsync(r.Handle, 7);
            if (!Wait(() => Identity(r) && Win.IsIconic(r.Handle)))
                throw new InvalidOperationException("window-position-unconfirmed");
            Confirm(r, "parked", true);
        }
        else if (r.Changed)
        {
            string status = Restore(r);
            if (status != "restored")
                return Finish(r, status).state;
            Confirm(r, "linked", false);
        }
        return r.State;
    }
    public string ReturnToCanvas(Record r, bool hasPreview)
    {
        if (r.State == "paired")
        {
            if (DetachBusyPair())
                return finished.Last(w => w.objectId == r.ObjectId).state;
            foreach (var partner in journal.Windows.Where(w => w != r && w.State == "paired").ToArray())
            {
                string state = Park(partner, partner.HadPreview);
                if (StateChanged != null)
                    StateChanged(partner.ObjectId, state);
            }
        }
        return Park(r, hasPreview);
    }
    bool DetachBusyPair()
    {
        var pair = journal.Windows.Where(w => w.State == "paired").ToArray();
        var foreground = Win.GetAncestor(Win.GetForegroundWindow(), 3);
        bool focusUncertain = pairUnsettledSince != 0 && foreground != Host && !pair.Any(w => w.Handle == foreground);
        if (!focusUncertain && !pair.Any(w => !Identity(w) || Win.Busy(w.Handle) || !Matches(w)))
            return false;
        foreach (var member in pair)
            Finish(member, Win.IsWindow(member.Handle) ? "left-in-windows" : "closed");
        return true;
    }
    string Restore(Record r)
    {
        if (!Identity(r))
            return Win.IsWindow(r.Handle) ? "unconfirmed" : "closed";
        if (r.Incomplete || !r.Changed)
        {
            bool same = Win.Position(r.Handle).Show == r.Original.Show &&
                        Near(Win.Frame(r.Handle), r.OriginalFrame.Rectangle);
            if (same) return "restored";
            return r.Incomplete ? "unconfirmed" : "left-in-windows";
        }
        if (!Win.DesktopReady() || !Win.Current(r.Handle) || Win.Busy(r.Handle) || !Matches(r))
            return "left-in-windows";
        Intent(r, "restore", r.OriginalFrame.Rectangle);
        var p = r.Original;
        p.Flags |= 4;
        if (p.Show == 1)
            p.Show = 4;
        if (Win.IsIconic(r.Handle))
        {
            // Finish restoring the icon before applying the original placement.
            // Otherwise the previous working bounds can win the taskbar animation.
            Win.ShowWindowAsync(r.Handle, 4);
            if (!Wait(() => Identity(r) && !Win.IsIconic(r.Handle)))
                return "unconfirmed";
        }
        if (!Identity(r) || Win.Busy(r.Handle) || !Win.SetWindowPlacement(r.Handle, ref p))
            return "unconfirmed";
        var originalScreen = Screen.AllScreens.FirstOrDefault(s => s.DeviceName == r.Monitor);
        bool sameGeometry =
            originalScreen != null && originalScreen.WorkingArea == r.OriginalWorkArea.Rectangle;
        int consecutive = 0;
        bool restored =
            Wait(() =>
                 {
                     if (!Identity(r))
                         return false;
                     Rectangle actual = Win.Frame(r.Handle);
                     bool matches =
                         Win.Position(r.Handle).Show == r.Original.Show &&
                         (sameGeometry ? Near(actual, r.OriginalFrame.Rectangle)
                                       : Screen.AllScreens.Any(s => s.WorkingArea.IntersectsWith(actual)));
                     consecutive = matches ? consecutive + 1 : 0;
                     return consecutive >= 3;
                 });
        return restored ? "restored" : "unconfirmed";
    }
    ReleaseResult Finish(Record r, string state)
    {
        ClearFullscreen(r);
        var result = new ReleaseResult { objectId = r.ObjectId, state = state };
        releasePositions.Add(new { objectId = r.ObjectId, operation = r.Intent, sequence = r.Sequence,
                                   originalFrame = r.OriginalFrame,
                                   observedFrame = Identity(r)
                                   ? (Box ?) BoxOf(Win.Frame(r.Handle)): null, originalShow = r.Original.Show,
                                      observedShow = Identity(r) ? (int ?) Win.Position(r.Handle).Show: null });
        if (Identity(r))
        {
            if (arrivals != null && state != "closed")
                arrivals[r.Handle] = new Arrival { Pid = r.Pid, Handled = true, Grouped = r.GroupedView != null };
            Win.RemoveProp(r.Handle, r.Tag);
        }
        var key = r.GroupedView == null ? InstanceKey(r.Started, r.Pid, r.Hwnd) : r.GroupedView.Key;
        DropMiniature(r.ObjectId);
        if (spareMap != null) spareMap.Drop(r.ObjectId);
        DropMirror(r.ObjectId);
        if (sparePlane != null) sparePlane.Drop(r.ObjectId);
        DropCaption(r.ObjectId);
        if (r.GroupedView != null) r.GroupedView.Dispose();
        canvasFrames.Remove(r.ObjectId);
        canvasShown.Remove(r.ObjectId);
        if (r.Automatic && state == "restored") automaticInstances.Add(key);
        else automaticInstances.Remove(key);
        previousCanvasOnly.Remove(key);
        if (r.CanvasOnly && state == "restored") releasedCanvasOnly.Add(key);
        else releasedCanvasOnly.Remove(key);
        if (r.AllowPreview && state == "restored")
        {
            previewGrants.Add(key);
            releasedPreviewGrants.Add(key);
        }
        else
        {
            previewGrants.Remove(key);
            releasedPreviewGrants.Remove(key);
        }
        journal.Windows.Remove(r);
        finished.Add(result);
        if (!releasingAll) Save();
        // "restored" as a canvas command means leaving maximized mode.
        if (StateChanged != null)
            StateChanged(r.ObjectId, state == "restored" ? "released" : state);
        return result;
    }
    public ReleaseResult Release(Record r, bool minimize = false, bool preserveDrop = false)
    {
        if (r.GroupedView != null) return Finish(r, "restored");
        if (r.Canvas != null)
            return Finish(r, RestoreCanvas(r, minimize, preserveDrop));
        if (r.State == "paired" && DetachBusyPair())
            return finished.Last(w => w.objectId == r.ObjectId);
        return Finish(r, Restore(r));
    }
    public ReleaseResult Release(string objectId)
    {
        // A modal or a closed window can settle between the renderer request
        // and pipe dispatch. Reuse that session's receipt without moving it again.
        return finished.FirstOrDefault(w => w.objectId == objectId) ?? Release(Find(objectId));
    }
    public List<ReleaseResult> CloseAll(bool minimize = false)
    {
        // OLE can own capture in a different thread from both participants.
        // Keep the live surfaces under the pointer as we give control back.
        bool preserveDrop = false;
        if (canvasVisible && canvasShown.Count > 0 && (Win.GetAsyncKeyState(1) < 0 || Win.GetAsyncKeyState(2) < 0))
        {
            var at = Cursor.Position;
            var target = Win.GetAncestor(Win.WindowFromPoint(new Pt { X = at.X, Y = at.Y }), 2);
            preserveDrop = journal.Windows.Any(r => r.Handle == target && canvasShown.Contains(r.ObjectId));
        }
        WatchCanvasClicks(false);
        // One durable checkpoint suffices on shutdown. Completed releases
        // have already removed their identity tags and cannot be moved again.
        releasingAll = true;
        try
        {
            var clients = journal.Windows.Where(r => r.Canvas != null && r.GroupedView == null).ToArray();
            if (clients.Length > 1)
            {
                foreach (var client in clients) DropCanvasViews(client.ObjectId);
                var outcomes = new System.Collections.Concurrent.ConcurrentDictionary<Record,string>();
                ForEachClient(clients, r => r, r => {
                    try { outcomes[r] = RestoreClient(r, minimize, preserveDrop); }
                    catch (Exception) { /* A failed client keeps its journal entry for recovery. */ }
                });
                foreach (var client in clients)
                {
                    string state;
                    if (outcomes.TryGetValue(client, out state)) Finish(client, state);
                }
            }
            foreach (var r in journal.Windows.ToArray())
            {
                if (!journal.Windows.Contains(r)) continue;
                try { Release(r, minimize, preserveDrop); }
                catch (Exception)
                {
                    if (journal.Windows.Contains(r))
                        finished.Add(new ReleaseResult { objectId = r.ObjectId, state = "unconfirmed" });
                }
            }
        }
        finally { releasingAll = false; }
        if (marked)
        {
            Save();
            Write(Path.Combine(folder, "last-window-release.json"),
                  new { session = journal.Session, results = finished.ToArray(),
                        positions = releasePositions.ToArray(), previewGrants = releasedPreviewGrants.Take(4096).ToArray(),
                        canvasOnly = releasedCanvasOnly.Take(4096).ToArray(),
                        automatic = releasedCanvasOnly.Where(automaticInstances.Contains).Take(4096).ToArray(),
                        utc = DateTime.UtcNow.ToString("o") });
            if (journal.Windows.Count == 0)
            {
                File.Delete(marker);
                marked = false;
            }
        }
        return finished.ToList();
    }
    long pairUnsettledSince;
    public void Observe()
    {
        ObserveCanvas(polling: true);
        var members = journal.Windows.Where(w => w.State == "paired").ToArray();
        if (members.Length > 0)
        {
            var root = Win.GetAncestor(Win.GetForegroundWindow(), 3);
            bool active = root == Host || members.Any(w => w.Handle == root);
            bool disconnected = members.Length != 2 || members.Any(w => !Identity(w));
            bool settled = false;
            if (!disconnected)
            {
                // Shell drag images, progress UI and focus transfers are independent
                // HWNDs. Keep observing without moving either participant during
                // captured input. Revoke/EOF still runs the immediate release checks.
                if ((active && members.All(Matches)) || members.Any(w => Win.Busy(w.Handle)))
                    pairUnsettledSince = 0;
                else if (pairUnsettledSince == 0)
                    pairUnsettledSince = StopwatchDeadline.Now;
                else
                    settled = StopwatchDeadline.Now - pairUnsettledSince >= 1000;
            }
            if (disconnected || settled)
            {
                Console.Error.WriteLine("pair-release identityLost={0} foregroundInGroup={1} geometryMatched={2}",
                                        disconnected, active, !disconnected && members.All(Matches));
                foreach (var member in members)
                    Finish(member, !Win.IsWindow(member.Handle) ? "closed" : "left-in-windows");
                pairUnsettledSince = 0;
            }
        }
        else pairUnsettledSince = 0;
        foreach (var r in journal.Windows.ToArray())
        {
            if (r.Canvas != null) continue;
            if (r.State == "paired") continue;
            if (!Identity(r))
            {
                Finish(r, Win.IsWindow(r.Handle) ? "unconfirmed" : "closed");
                continue;
            }
            if (r.Incomplete)
            {
                Finish(r, "unconfirmed");
                continue;
            }
            if (r.Changed && !Matches(r))
            {
                Finish(r, "left-in-windows");
                continue;
            }
            if (r.State != "working" && r.State != "click-to-focus")
                continue;
            var fg = Win.GetForegroundWindow();
            if (Win.GetAncestor(fg, 3) == r.Handle)
            {
                if (r.State != "working")
                {
                    r.State = "working";
                    StateChanged(r.ObjectId, r.State);
                }
            }
            else if (fg != IntPtr.Zero && fg != Host && r.State == "working")
                Finish(r, "left-in-windows");
        }
    }
    public void Dispose()
    {
        SetFullscreen(false);
        if (taskbar != null) Marshal.ReleaseComObject(taskbar);
        foreach (var caption in CaptionWindows) caption.Close();
        EndPan();
        plane.Dispose();
        clientEdges.Dispose();
        if (sparePlane != null) sparePlane.Dispose();
        mapPlane.Dispose();
        if (spareMap != null) spareMap.Dispose();
        if (journal != null)
            foreach (var r in journal.Windows) if (r.GroupedView != null) r.GroupedView.Dispose();
        captions.Clear();
        WatchCanvasClicks(false);
        if (captionSampler != null) captionSampler.Dispose();
        if (ownsGate)
        {
            gate.ReleaseMutex();
            ownsGate = false;
        }
        gate.Dispose();
    }
}
