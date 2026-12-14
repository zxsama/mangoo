using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;

partial class Workspace
{
    sealed class Arrival
    {
        public int Pid;
        public bool Grouped, Handled;
        public long Seen, Stable;
        public Size Size;
    }

    Dictionary<IntPtr, Arrival> arrivals;
    readonly List<Func<Candidate, bool>> launching = new List<Func<Candidate, bool>>();

    public void AutoCollect(bool enabled)
    {
        if (enabled == (arrivals != null)) return;
        arrivals = enabled ? new Dictionary<IntPtr, Arrival>() : null;
        if (enabled) ObserveArrivals(null);
    }

    // Snapshot visible top-level identities before arming. The regular observation
    // tick also sees Groupy detaching an existing HWND without a create event.
    public void ObserveArrivals(Action<object, string, bool> notify)
    {
        if (arrivals == null) return;
        bool active = notify != null && Win.IsWindowVisible(Host) && !Win.IsIconic(Host) &&
                      Win.Current(Host) && !Win.ShellCloaked(Host);
        long now = StopwatchDeadline.Now;
        var visible = new HashSet<IntPtr>();
        Win.EnumWindows((h, _) => {
            int pid;
            if (!Win.IsExternalFrame(h, HostPid, out pid)) return true;
            visible.Add(h);
            var strip = Win.GetProp(h, "GP_LINK");
            bool grouped = strip != IntPtr.Zero && Win.GetProp(strip, "GP_TAB") != IntPtr.Zero;
            Arrival previous;
            if (!arrivals.TryGetValue(h, out previous) || previous.Pid != pid || previous.Grouped != grouped)
                arrivals[h] = new Arrival { Pid = pid, Grouped = grouped, Handled = !active || grouped, Seen = now };
            else if (!active) previous.Handled = true;
            return true;
        }, IntPtr.Zero);
        foreach (var h in arrivals.Keys.Where(h => !visible.Contains(h)).ToArray()) arrivals.Remove(h);
        if (!active || !Win.IsWindowEnabled(Host) || Win.GetAsyncKeyState(1) < 0 ||
            Win.GetAsyncKeyState(2) < 0 || Win.GetAsyncKeyState(4) < 0) return;

        var foreground = Win.GetForegroundWindow();
        foreach (var entry in arrivals.Where(x => !x.Value.Handled).OrderByDescending(x => x.Key == foreground).ToArray())
        {
            var h = entry.Key;
            var pending = entry.Value;
            if (IsLinked(h) || now - pending.Seen > 20000) { pending.Handled = true; continue; }
            Box box;
            if (!Win.DocumentOrDialog(h) || !Win.GetWindowRect(h, out box) || box.Rectangle.Width < 96 ||
                box.Rectangle.Height < 64) continue;
            if (pending.Size != box.Rectangle.Size)
            {
                pending.Size = box.Rectangle.Size;
                pending.Stable = now;
                continue;
            }
            if (now - pending.Stable < 180 || Win.IsHungAppWindow(h) || Win.Busy(h, false)) continue;
            if (!Permitted() || journal.Windows.Count >= 256) return;
            try
            {
                var c = Win.Eligible(h, HostPid, true);
                if (c == null) continue;
                if (c.Pid != pending.Pid || c.GroupedExplorer || Win.CaptureRestricted(h))
                {
                    pending.Handled = true;
                    continue;
                }
                if (launching.Any(reserved => reserved(c))) continue;
                var owner = FocusedCanvas(Win.GetWindow(h, 4));
                bool focus = Win.GetForegroundWindow() == h;
                pending.Handled = true;
                var choice = Claim(c, null, Rectangle.Empty, false, canvas: true, automatic: true);
                notify(choice, owner == null ? null : owner.ObjectId, focus);
                // Journal writes and a possible first layer change stay bounded per tick.
                return;
            }
            catch (Exception)
            {
                pending.Handled = true;
            }
        }
    }
}
