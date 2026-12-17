using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

// A visible, interactive HWND is always kept in the normal show state, even
// when its client fills the canvas. A maximize command from the application's
// own title bar therefore acts as restore when its card is already maximized.
sealed class CanvasState
{
    bool waitingForCollapse, collapsed, handledMaximize;
    public long LocatedUntil;
    public bool AwaitingRestore { get { return waitingForCollapse || collapsed; } }

    public string Observe(bool interactive, bool inLayout, bool iconic, bool zoomed, bool maximized)
    {
        if (AwaitingRestore)
        {
            // A taskbar restore can arrive before the renderer has even
            // acknowledged the minimize request.
            if (!iconic)
            {
                RequestRestore();
                return "locate";
            }
            if (!inLayout)
            {
                waitingForCollapse = false;
                collapsed = true;
            }
            return null;
        }
        if (!interactive || !zoomed) handledMaximize = false;
        // Ignore a window's initial show state and the helper's own changes
        // while restoring, parking, or reconnecting a previously saved card.
        if (!interactive) return null;
        if (iconic)
        {
            waitingForCollapse = inLayout;
            collapsed = !inLayout;
            return "minimized";
        }
        if (!zoomed || handledMaximize) return null;
        handledMaximize = true;
        return maximized ? "restored" : "maximized";
    }

    public bool HoldMinimized()
    {
        // Stale layout frames in flight must not immediately open the window.
        // Once its slot has gone away, a new slot is an explicit canvas restore.
        if (waitingForCollapse) return true;
        collapsed = false;
        return false;
    }
    public void RequestRestore()
    {
        waitingForCollapse = collapsed = false;
    }
}

partial class Workspace
{
    // State belongs to one enrollment, never to a reusable HWND or a layout.
    readonly ConditionalWeakTable<Record, CanvasState> nativeStates = new ConditionalWeakTable<Record, CanvasState>();

    bool ObserveCanvasState(Record r, bool tray = false)
    {
        CanvasState state;
        bool interactive = tray || canvasShown.Contains(r.ObjectId);
        // A previously minimized window can briefly own the foreground when
        // restored into a projection. In that interval a taskbar click sends
        // minimize, not activate. It still means "take me to this card".
        bool iconic = tray || Win.IsIconic(r.Handle);
        if (r.IconParked && iconic && !tray) return false;
        bool projectedClick = !interactive && iconic && RecentTaskbarClick() &&
                              (lastFocus == r.Handle || taskbarOrigin == r.Handle) && CanvasWindow.Parked(r);
        // An application can minimize itself while its last frame is projected.
        // Do not confuse this with the first frame of a pending dock restore.
        if (iconic && r.RestoringSince == 0 && mirrors.ContainsKey(r.ObjectId)) interactive = true;
        if (!nativeStates.TryGetValue(r, out state))
        {
            if (!interactive && !projectedClick) return false;
            nativeStates.Add(r, state = new CanvasState());
        }
        if (StateChanged == null || (!projectedClick && !state.AwaitingRestore && (!interactive || Win.IsIconic(Host)))) return false;
        var command = projectedClick ? "locate" : state.Observe(interactive, iconic && canvasItems.Any(i => i.Id == r.ObjectId),
                                    iconic, interactive && Win.IsZoomed(r.Handle), r.BeforeMaximize.HasValue);
        if (command == null) return false;
        // USER32 may deliver the corresponding foreground change a tick later.
        if (command == "locate")
        {
            if (projectedClick) state.RequestRestore();
            BeginLocate(r);
            taskbarPress = -1;
            switchUntil = 0;
            if (Win.IsIconic(Host)) Win.ShowWindowAsync(Host, 9);
            state.LocatedUntil = StopwatchDeadline.Now + 450;
        }
        else state.LocatedUntil = 0;
        StateChanged(r.ObjectId, command);
        return true;
    }

    bool LocatedFromMinimize(Record r)
    {
        CanvasState state;
        if (r == null || !nativeStates.TryGetValue(r, out state) || state.LocatedUntil <= StopwatchDeadline.Now) return false;
        state.LocatedUntil = 0;
        return true;
    }

    bool WaitForCanvasRestore(Record r)
    {
        CanvasState state;
        return nativeStates.TryGetValue(r, out state) && state.HoldMinimized();
    }
    bool CanResumeForInput(Record r)
    {
        return canvasVisible && !Win.IsIconic(Host) && Win.IsWindowEnabled(Host) &&
               canvasItems.Any(item => item.Id == r.ObjectId && !item.Mirror && !item.Moving);
    }
    // The renderer may coalesce a minimize and a user-requested return into
    // one visible slot. A layout alone must never undo a minimize.
    async Task<bool> ResumeForInput(Record r)
    {
        CanvasState state;
        if (!nativeStates.TryGetValue(r, out state) || !state.AwaitingRestore || !CanResumeForInput(r))
            throw new System.InvalidOperationException("window-outside-workspace");
        state.RequestRestore();
        var foreground = Win.GetForegroundWindow();
        if (!ClientReady(r))
        {
            for (int i = 0; i < 30; i++)
            {
                await Task.Delay(16);
                if (!Permitted() || !Identity(r) || !CanResumeForInput(r) || state.AwaitingRestore) return false;
                var active = Win.GetForegroundWindow();
                if (active != foreground && active != Host && active != r.Handle) return false;
                if (!Win.IsIconic(r.Handle) && HasClient(r.Handle)) break;
            }
        }
        ApplyCanvas(true);
        return canvasShown.Contains(r.ObjectId);
    }
}
