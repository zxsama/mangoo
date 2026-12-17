using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

partial class Workspace
{
    // COM returns the actual shell folder of each Explorer window. A shared
    // explorer.exe PID or matching caption does not identify a folder.
    public static Dictionary<long,string> FolderWindows()
    {
        return ReadShellWindows(null);
    }
    // Display metadata must not probe network paths for existence or become a launch grant.
    internal static Dictionary<long,string> PickerFolders()
    {
        return ReadShellWindows(null, true);
    }
    // Before launch, include every registered shell view, including virtual
    // folders and views which have not yet loaded a filesystem document.
    static Dictionary<long,string> ReadShellWindows(HashSet<IntPtr> registrations, bool includeVirtual = false,
                                                    long onlyHandle = 0, HashSet<long> selected = null)
    {
        var found = new Dictionary<long,string>();
        var seen = new HashSet<long>();
        var shellType = Type.GetTypeFromProgID("Shell.Application");
        dynamic shell = Activator.CreateInstance(shellType);
        dynamic windows = null;
        try
        {
            windows = shell.Windows();
            int count = (int)windows.Count;
            for (int i = 0; i < count; i++)
            {
                dynamic entry = null, doc = null, itemFolder = null, item = null;
                try
                {
                    entry = windows.Item(i);
                    long handle = (long)entry.HWND;
                    if (onlyHandle != 0 && handle != onlyHandle || selected != null && !selected.Contains(handle)) continue;
                    if (registrations != null)
                    {
                        if (handle == 0) throw new InvalidOperationException("shell-entry-unavailable");
                        registrations.Add(new IntPtr(handle));
                        continue;
                    }
                    // Multiple shell views sharing a frame do not identify
                    // a single directory, even when only one is accessible.
                    if (!seen.Add(handle)) { found.Remove(handle); continue; }
                    if (selected != null)
                    {
                        // A file URL needs a single shell query. The desktop
                        // validates the directory and its identity before saving.
                        Uri location;
                        if (Uri.TryCreate((string)entry.LocationURL, UriKind.Absolute, out location) && location.IsFile &&
                            location.UserInfo.Length == 0 && Path.IsPathRooted(location.LocalPath))
                            found[handle] = location.LocalPath;
                        continue;
                    }
                    doc = entry.Document;
                    itemFolder = doc.Folder;
                    item = itemFolder.Self;
                    var path = (string)item.Path;
                    // Only live grouped tabs may supply virtual Shell folders
                    // (e.g. This PC). Never treat these as launch targets.
                    if (includeVirtual)
                    {
                        // Trust Shell's folder attributes here. Asking every
                        // remote share about existence can stall the picker.
                        if (!String.IsNullOrEmpty(path) && (bool)item.IsFolder &&
                            (path.StartsWith("::{", StringComparison.Ordinal) ||
                             ((bool)item.IsFileSystem && Path.IsPathRooted(path)))) found[handle] = path;
                    }
                    else if (Path.IsPathRooted(path) && Directory.Exists(path)) found[handle] = path;
                }
                catch (Exception)
                {
                    if (registrations != null) throw;
                    // Shell may replace a view during navigation. Retry later.
                }
                finally { foreach (object value in new object[] { item,itemFolder,doc,entry }) if(value != null && Marshal.IsComObject(value)) Marshal.ReleaseComObject(value); }
            }
            if ((registrations != null || onlyHandle != 0 || selected != null) && count != (int)windows.Count)
                throw new InvalidOperationException("shell-views-changed");
        }
        finally { if (windows != null) Marshal.ReleaseComObject(windows); Marshal.ReleaseComObject(shell); }
        return found;
    }
    static HashSet<IntPtr> ExistingWindows(bool folder)
    {
        var before = new HashSet<IntPtr>();
        var hiddenFrames = new List<IntPtr>();
        Win.EnumWindows((h, _) =>
        {
            before.Add(h);
            if (folder && Win.HiddenExplorerFrame(h)) hiddenFrames.Add(h);
            return true;
        }, IntPtr.Zero);
        if (hiddenFrames.Count == 0) return before;
        // Explorer can prepare an invisible, unregistered frame in advance.
        // A new folder can activate that HWND instead of allocating one. Keep
        // every existing shell view and visible window excluded. An incomplete
        // baseline must never make a previously registered window eligible.
        var registrations = new HashSet<IntPtr>();
        try { ReadShellWindows(registrations); }
        catch (Exception) { return before; }
        foreach (var h in hiddenFrames)
            if (!registrations.Contains(h) && Win.HiddenExplorerFrame(h)) before.Remove(h);
        return before;
    }
    sealed class LaunchSource
    {
        public string kind, path;
    }
    static readonly HashSet<string> Hosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "mmc","applicationframehost","rundll32","dllhost","svchost","msiexec","cmd","powershell","pwsh","conhost",
        "windowsterminal","wscript","cscript","msedge","chrome","firefox","brave","msedgewebview2","java","javaw",
        "python","pythonw","node","electron","dotnet"
    };
    static Dictionary<IntPtr,object> ReopenTargets(Candidate[] selected)
    {
        var targets = new Dictionary<IntPtr,object>();
        var processes = selected.Where(c => !Hosts.Contains(c.App) && !String.Equals(c.App, "explorer", StringComparison.OrdinalIgnoreCase))
            .GroupBy(c => c.Pid).ToDictionary(g => g.Key, g => g.ToArray());
        // Validate each selected process once, even if it owns many windows.
        // Arguments are used only for the bare-executable test and never saved.
        var pids = processes.Keys.ToArray();
        for (int i = 0; i < pids.Length; i += 64)
        {
            try
            {
                string condition = String.Join(" OR ", pids.Skip(i).Take(64).Select(pid => "ProcessId=" + pid));
                using (var query = new ManagementObjectSearcher("SELECT ProcessId,CommandLine FROM Win32_Process WHERE " + condition))
                using (var rows = query.Get())
                foreach (ManagementObject row in rows) using (row)
                {
                    var windows = processes[Convert.ToInt32(row["ProcessId"])];
                    var target = ResolveTarget(windows[0], false, row["CommandLine"] as string ?? "");
                    if (target != null)
                        foreach (var c in windows) if (c.Started == windows[0].Started) targets[c.Handle] = target;
                }
            }
            catch (Exception) { }
        }
        return targets;
    }
    static Dictionary<IntPtr,object> ReopenFolders(Candidate[] selected)
    {
        var targets = new Dictionary<IntPtr,object>();
        var handles = new HashSet<long>(selected.Where(c => String.Equals(c.App, "explorer", StringComparison.OrdinalIgnoreCase))
                                                .Select(c => c.Handle.ToInt64()));
        if (handles.Count > 0)
        {
            try
            {
                foreach (var folder in ReadShellWindows(null, selected: handles))
                    targets[new IntPtr(folder.Key)] = new LaunchSource { kind = "folder", path = folder.Value };
            }
            catch (Exception) { }
        }
        return targets;
    }
    public static object ReopenTarget(Candidate c) { return ResolveTarget(c, false); }
    static LaunchSource ResolveTarget(Candidate c, bool independent, string commandLine = null)
    {
        try
        {
            if (String.Equals(c.App,"explorer",StringComparison.OrdinalIgnoreCase))
            {
                string path;
                long handle = c.Handle.ToInt64();
                return ReadShellWindows(null, false, handle).TryGetValue(handle, out path)
                    ? new LaunchSource { kind="folder", path=path } : null;
            }
            if (Hosts.Contains(c.App) && !(independent && NewWindowArguments(c.App) != null)) return null;
            using (var p = Process.GetProcessById(c.Pid))
            {
                if (p.StartTime.ToUniversalTime().Ticks != c.Started) return null;
                var path = p.MainModule.FileName;
                if (!File.Exists(path) || !String.Equals(Path.GetExtension(path),".exe",StringComparison.OrdinalIgnoreCase)) return null;
                var target = new LaunchSource { kind="application", path=path };
                if (independent && NewWindowArguments(c.App) != null) return target;
                // Persist an automatic bare-exe target only if this instance
                // itself started without document paths, profile switches or
                // other launch arguments. Never store the process arguments.
                if (commandLine == null)
                {
                    using (var query = new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE ProcessId=" + c.Pid))
                    using (var rows = query.Get())
                        foreach (ManagementObject row in rows) using (row) commandLine = row["CommandLine"] as string;
                }
                var command = (commandLine ?? "").Trim().Trim('"');
                if (!String.Equals(command,path,StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(command,Path.GetFileName(path),StringComparison.OrdinalIgnoreCase)) return null;
                return target;
            }
        }
        catch (Exception) { return null; }
    }
    static string NewWindowArguments(string application)
    {
        switch (application.ToLowerInvariant())
        {
            case "msedge": case "chrome": case "brave": case "vivaldi": return "--new-window about:blank";
            case "firefox": return "-new-window about:blank";
            case "code": case "code - insiders": case "cursor": return "--new-window";
            case "notepad": case "mspaint": return "";
            default: return null;
        }
    }
    readonly HashSet<string> copying = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    async Task<LaunchSource> ResolveWindowTarget(Record r)
    {
        var source = new Candidate { App=r.App, Pid=r.Pid, Started=r.Started, Handle=r.Handle };
        // Shell can replace its view collection while a sibling opens or
        // closes. Retry the original HWND only, never a same-named folder.
        bool folder = String.Equals(r.App, "explorer", StringComparison.OrdinalIgnoreCase);
        for (int attempt = 0; ; attempt++)
        {
            var target = await Task.Run(() => ResolveTarget(source, true));
            RequireLive(r);
            if (target != null || !folder || attempt == 3) return target;
            await Task.Delay(60 << attempt);
            RequireLive(r);
        }
    }
    public async Task<object> WindowTarget(Record r)
    {
        RequireLive(r);
        if (r.Canvas == null) return null;
        if (r.GroupedView != null) return new LaunchSource { kind="folder", path=r.GroupedView.Folder };
        return await ResolveWindowTarget(r);
    }
    public async Task<object> Duplicate(Record r)
    {
        RequireLive(r);
        if (r.Canvas == null || journal.Windows.Count >= 256 || !copying.Add(r.App))
            throw new InvalidOperationException("window-busy");
        try
        {
            if (r.GroupedView != null)
                return OpenGroupFolder(null, r.GroupedView.Folder);
            var target = await ResolveWindowTarget(r);
            if (target == null) return null;
            return await Launch(target.kind, target.path, r);
        }
        finally { copying.Remove(r.App); }
    }
    static string ShortcutPath(string path)
    {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic shortcut = null;
        try { shortcut = shell.CreateShortcut(path); return (string)shortcut.TargetPath; }
        finally { if (shortcut != null) Marshal.ReleaseComObject(shortcut); Marshal.ReleaseComObject(shell); }
    }
    static bool SameImage(Candidate c, string executable)
    {
        try
        {
            if (!String.Equals(c.App, Path.GetFileNameWithoutExtension(executable), StringComparison.OrdinalIgnoreCase)) return false;
            using (var p = Process.GetProcessById(c.Pid))
                return p.StartTime.ToUniversalTime().Ticks == c.Started &&
                       String.Equals(p.MainModule.FileName, executable, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception) { return false; }
    }
    List<Candidate> LaunchWindows(HashSet<IntPtr> before, bool folder, string resolved, bool forwarded)
    {
        var candidates = new List<Candidate>();
        var existing = new List<Candidate>();
        var hidden = new List<Candidate>();
        Win.EnumWindows((h, _) => {
            bool prior = before.Contains(h);
            bool visible = Win.IsWindowVisible(h);
            if (prior ? !forwarded : !visible || !Win.CanActivate(h)) return true;
            if (!prior && !folder && !Win.IsIconic(h) && !Win.DocumentOrDialog(h)) return true;
            var window = prior ? Win.ForwardedMainWindow(h, HostPid) : Win.Eligible(h, HostPid, folder);
            if (window != null && (folder ? String.Equals(window.App, "explorer", StringComparison.OrdinalIgnoreCase)
                                          : SameImage(window, resolved)))
                (!visible ? hidden : prior ? existing : candidates).Add(window);
            return true;
        }, IntPtr.Zero);
        if (folder && candidates.Count != 0)
        {
            var paths = FolderWindows();
            candidates.RemoveAll(c => {
                string path;
                return !paths.TryGetValue(c.Handle.ToInt64(), out path) ||
                    !String.Equals(resolved, path, StringComparison.OrdinalIgnoreCase);
            });
        }
        // A startup palette must not displace the application's document.
        if (!folder && candidates.Count > 1)
        {
            var main = candidates.Where(c => Win.GetWindow(c.Handle, 4) == IntPtr.Zero && Win.MainFrame(c.Handle)).ToList();
            if (main.Count == 1) return main;
        }
        // A single-instance launcher can exit successfully after waking the
        // existing process. Only one unambiguous main window can be reused.
        if (candidates.Count == 0 && existing.Count == 0 && hidden.Count == 1) return hidden;
        return candidates.Count == 0 && existing.Count == 1 ? existing : candidates;
    }

    public async Task<object> Launch(string kind, string target, Record copy = null, bool groupWindow = false)
    {
        if (!Permitted() || !Path.IsPathRooted(target)) throw new InvalidOperationException("lease-expired");
        // Shell links, remote folders and starting an executable can all block.
        // Only the journal and final attachment run on the window thread.
        var deadline = new StopwatchDeadline(15000);
        var arguments = copy != null ? NewWindowArguments(copy.App) :
            groupWindow && kind == "application" ? NewWindowArguments(Path.GetFileNameWithoutExtension(target)) : null;
        var source = await Task.Run(() => {
            string resolved = kind == "shortcut" ? ShortcutPath(target) : target;
            bool folder = kind == "folder" || (kind == "shortcut" && Directory.Exists(resolved));
            bool grouped = folder && Directory.Exists(resolved) && Win.Candidates(HostPid, true).Any(c => c.GroupedExplorer);
            var before = grouped ? null : ExistingWindows(folder);
            if (!Permitted() || deadline.Expired || (copy != null && !Identity(copy))) throw new InvalidOperationException("launch-timeout");
            Process started = null;
            if (!grouped)
            {
                var start = new ProcessStartInfo(target) { UseShellExecute = true };
                if (kind == "folder") start.Verb = "opennewwindow";
                else if (arguments != null) start.Arguments = arguments;
                started = Process.Start(start);
            }
            return new { resolved, folder, grouped, before, started };
        });
        using (var started = source.started)
        {
            if (!Permitted()) throw new InvalidOperationException("lease-expired");
            if (deadline.Expired) return null;
            if (source.grouped) return OpenGroupFolder(null, source.resolved);
            int pid = started == null ? 0 : started.Id;
            Func<Candidate, bool> reserved = c => source.folder
                ? String.Equals(c.App, "explorer", StringComparison.OrdinalIgnoreCase)
                : c.Pid == pid || SameImage(c, source.resolved);
            launching.Add(reserved);
            bool newWindow = !String.IsNullOrEmpty(arguments);
            try { return await FindLaunchedWindow(source.before, source.folder, source.resolved, started, deadline, newWindow, copy == null && !newWindow); }
            finally { launching.Remove(reserved); }
        }
    }
    async Task<object> FindLaunchedWindow(HashSet<IntPtr> before, bool folder, string resolved, Process started,
                                          StopwatchDeadline deadline, bool newWindow, bool reuse)
    {
        int pid = started == null ? 0 : started.Id;
        var discovery = new StopwatchDeadline(12000);
        Candidate stable = null;
        bool requestedShow = false;
        do
        {
            await Task.Delay(stable == null ? 145 : 120);
            if (!Permitted()) throw new InvalidOperationException("lease-expired");
            bool forwarded = reuse && !folder && started != null && started.HasExited && started.ExitCode == 0;
            var candidates = await Task.Run(() => LaunchWindows(before, folder, resolved, forwarded));
            if (!Permitted()) throw new InvalidOperationException("lease-expired");
            if (deadline.Expired) return null;
            if (!folder)
            {
                if (pid != 0 && candidates.Any(c => c.Pid == pid))
                    candidates.RemoveAll(c => c.Pid != pid);
                // An explicit new-window command can be forwarded to a running
                // profile. Require one new, stable HWND of the exact executable.
                else if (!newWindow && !forwarded) candidates.RemoveAll(c => !journal.Windows.Any(r => r.Pid == c.Pid && Identity(r)));
            }
            // A splash screen may disappear, or coexist briefly with the main window.
            var choice = candidates.Count == 1 ? candidates[0] : null;
            if (choice != null && stable != null && choice.Handle == stable.Handle &&
                choice.Pid == stable.Pid && choice.Started == stable.Started && !Win.IsHungAppWindow(choice.Handle))
            {
                var linked = journal.Windows.Find(r => r.Handle == choice.Handle && Identity(r));
                if (!Win.IsWindowVisible(choice.Handle))
                {
                    // Never surface an unknown background window. A forwarded
                    // launch can wake the same document previously on this canvas.
                    string key = InstanceKey(choice.Started, choice.Pid, choice.Handle.ToInt64());
                    bool known = linked != null ? linked.Canvas != null && linked.CloseRequestedAt == 0
                                                : releasedCanvasOnly.Contains(key) || previousCanvasOnly.Contains(key) || previewGrants.Contains(key);
                    if (!requestedShow && forwarded && known && !Win.Busy(choice.Handle) && Win.DesktopReady())
                    {
                        Win.ShowWindowAsync(choice.Handle, 4);
                        requestedShow = true;
                    }
                    continue;
                }
                if (linked != null)
                    return reuse && linked.Canvas != null ? CanvasLink(linked, choice, false) : null;
                if (Win.Busy(choice.Handle, false)) continue;
                var placement = Win.Position(choice.Handle);
                var link = Claim(choice, placement, placement.Normal.Rectangle, false, canvas: true);
                if (Win.GetForegroundWindow() == choice.Handle) ActivateCanvasHost();
                return link;
            }
            stable = choice;
        } while (!discovery.Expired && !deadline.Expired);
        return null;
    }
}
